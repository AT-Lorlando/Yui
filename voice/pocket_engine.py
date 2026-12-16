"""
Serveur Pocket TTS (Kyutai) — voix de Yui, sur processeur
=========================================================
Même contrat HTTP que tts_engine.py (XTTS, gardé en secours) :

  POST /tts {text, speaker?, speaker_wav?, speed?, stream?}
      → audio/wav complet (défaut : orchestrateur, mode appel de l'app)
      → stream=true : audio/pcm (int16 mono, en-tête X-Sample-Rate) envoyé au
        fil de la génération ; la fin du flux est la fermeture de la connexion
  GET /speakers → noms de voix        GET /health → 200

Une seule génération à la fois, dans l'ordre d'arrivée (le modèle n'est pas
réentrant). Un client qui raccroche arrête la génération : une réponse coupée
ne retarde pas la suivante. Tourne dans voice/.venv-pocket (setup-venv.sh).
"""
from __future__ import annotations

import io
import json
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import warnings
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Iterable, Iterator

import numpy as np

from speech_text import to_spoken

log = logging.getLogger("yui-tts")

PORT = int(os.getenv("XTTS_PORT", "18770"))          # même port que XTTS : rien à changer côté clients
BIND = os.getenv("TTS_BIND", "127.0.0.1")
LANGUAGE = os.getenv("POCKET_LANG", "french")
DEFAULT_VOICE = os.getenv("POCKET_VOICE", "estelle")  # voix du catalogue, ou nom d'une voix clonée
THREADS = int(os.getenv("POCKET_THREADS", "2"))
VOICES_DIR = os.getenv(
    "POCKET_VOICES_DIR",
    os.path.join(os.getenv("YUI_DATA_DIR") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data"),
                 "shared", "voices"),
)


# ── Briques pures ─────────────────────────────────────────────────────────────

def cloned_voices(directory: str) -> list[str]:
    if not os.path.isdir(directory):
        return []
    return sorted(f[: -len(".safetensors")] for f in os.listdir(directory) if f.endswith(".safetensors"))


def pick_voice(speaker: str | None, speaker_wav: str | None, default: str,
               catalogue: Iterable[str], directory: str) -> str:
    """Voix à charger : fichier donné > voix clonée > catalogue > défaut. Les
    noms de voix XTTS encore présents dans les réglages donnent le défaut."""
    if speaker_wav:
        return speaker_wav
    for name in (speaker, default):
        if name and re.fullmatch(r"[\w-]+", name):
            path = os.path.join(directory, f"{name}.safetensors")
            if os.path.isfile(path):
                return path
            if name in catalogue:
                return name
    return default


def wav_bytes(pcm: np.ndarray, rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.astype("<i2").tobytes())
    return buf.getvalue()


def trim_lead(chunks: Iterator[np.ndarray], rate: int, level: int = 600,
              keep_s: float = 0.04) -> Iterator[np.ndarray]:
    """Retire le silence que le modèle met en tête (~230 ms), au fil de l'eau."""
    keep, held = int(rate * keep_s), np.zeros(0, np.int16)
    for chunk in chunks:
        held = np.concatenate([held, chunk])
        voiced = np.flatnonzero(np.abs(held.astype(np.int32)) > level)
        if len(voiced):
            yield held[max(0, voiced[0] - keep):]
            yield from chunks
            return
        held = held[-keep:]


def change_speed(chunks: Iterator[np.ndarray], rate: int, speed: float) -> Iterator[np.ndarray]:
    """Accélère/ralentit sans changer la hauteur (ffmpeg atempo), au fil de l'eau."""
    if abs(speed - 1.0) < 0.01 or not shutil.which("ffmpeg"):
        yield from chunks
        return
    fmt = ["-f", "s16le", "-ar", str(rate), "-ac", "1"]
    proc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-probesize", "32", *fmt, "-i", "pipe:0",
         "-af", f"atempo={min(2.0, max(0.5, speed)):.2f}", *fmt, "-flush_packets", "1", "pipe:1"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    )
    errors: list[BaseException] = []

    def feed() -> None:
        try:
            for c in chunks:
                proc.stdin.write(c.astype("<i2").tobytes())
                proc.stdin.flush()
        except (BrokenPipeError, ValueError):
            pass                                        # lecteur parti
        except BaseException as e:                      # noqa: BLE001 — relancée au lecteur
            errors.append(e)
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    feeder = threading.Thread(target=feed, daemon=True)
    feeder.start()
    try:
        while data := proc.stdout.read(3840):
            yield np.frombuffer(data[: len(data) // 2 * 2], dtype="<i2")
        if errors:
            raise errors[0]
    finally:
        proc.kill()
        proc.stdout.close()
        proc.wait()
        feeder.join(timeout=5)


# ── Modèle ────────────────────────────────────────────────────────────────────

class PocketSynth:
    def __init__(self) -> None:
        import torch
        from pocket_tts import TTSModel
        from pocket_tts.utils.utils import _ORIGINS_OF_PREDEFINED_VOICES

        self.catalogue = tuple(_ORIGINS_OF_PREDEFINED_VOICES)
        self.model = TTSModel.load_model(language=LANGUAGE, quantize=True)
        torch.set_num_threads(THREADS)                  # pocket_tts le remet à 1 à l'import
        self.rate = int(self.model.sample_rate)
        self._states: dict[tuple[str, float], object] = {}
        for _ in self.stream("Bonjour."):               # chauffe : voix chargée, 1re phrase rapide
            pass

    def voices(self) -> list[str]:
        return cloned_voices(VOICES_DIR) + list(self.catalogue)

    def _state(self, voice: str):
        key = (voice, os.path.getmtime(voice) if os.path.isfile(voice) else 0.0)
        if key not in self._states:
            self._states[key] = self.model.get_state_for_audio_prompt(voice)
        return self._states[key]

    def stream(self, text: str, speaker: str | None = None, speaker_wav: str | None = None,
               stop: threading.Event | None = None) -> Iterator[np.ndarray]:
        voice = pick_voice(speaker, speaker_wav, DEFAULT_VOICE, self.catalogue, VOICES_DIR)
        try:
            state = self._state(voice)
        except Exception as e:                          # noqa: BLE001 — Yui doit parler quand même
            log.warning(f"Voice unavailable, using the default one: {type(e).__name__}")
            state = self._state("estelle")
        for chunk in self.model.generate_audio_stream(state, text, stop=stop):
            yield (chunk.clamp(-1, 1) * 32767).short().numpy()


# ── HTTP ──────────────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    timeout = 10                                        # un client muet ne bloque pas la file
    synth = None                                        # posé par make_server

    def do_POST(self):
        if self.path != "/tts":
            return self.send_error(404)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            text = to_spoken(str(body.get("text") or ""))
            speed = float(body.get("speed") or 1.0)
        except (ValueError, AttributeError):
            return self.send_error(400)
        if not text:
            return self.send_error(422, "nothing to say")

        stop, t0, sent = threading.Event(), time.time(), False
        rate = self.synth.rate
        voice = self.synth.stream(text, body.get("speaker"), body.get("speaker_wav"), stop)
        chunks = change_speed(trim_lead(voice, rate), rate, speed)
        try:
            if not body.get("stream"):
                parts = list(chunks)
                audio = wav_bytes(np.concatenate(parts) if parts else np.zeros(0, np.int16), rate)
                self._reply("audio/wav", audio)
            else:
                for chunk in chunks:
                    if not sent:
                        sent = True
                        self.send_response(200)
                        self.send_header("Content-Type", "audio/pcm")
                        self.send_header("X-Sample-Rate", str(rate))
                        self.end_headers()
                        log.info(f"[timing] first audio {1000 * (time.time() - t0):.0f}ms chars={len(text)}")
                    self.wfile.write(chunk.astype("<i2").tobytes())
            log.info(f"[timing] done {1000 * (time.time() - t0):.0f}ms chars={len(text)}")
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            log.info("Client gone, generation stopped")
        except Exception as e:                          # noqa: BLE001
            log.exception("Pocket TTS generation failed")
            if not sent:
                self.send_error(500, type(e).__name__)
        finally:
            stop.set()                                  # vide le générateur avant la requête suivante
            for _ in chunks:
                pass
            self.close_connection = True

    def do_GET(self):
        if self.path == "/health":
            return self._reply("text/plain", b"ok")
        if self.path == "/speakers":
            return self._reply("application/json", json.dumps(self.synth.voices()).encode())
        self.send_error(404)

    def _reply(self, mime: str, payload: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt, *args):
        log.debug("http: " + fmt % args)


class Server(HTTPServer):
    request_queue_size = 64                             # une longue réponse = beaucoup de phrases en attente


def make_server(synth, host: str, port: int) -> HTTPServer:
    return Server((host, port), type("PocketHandler", (Handler,), {"synth": synth}))


def main() -> None:
    from jsonlog import setup_logging
    setup_logging("tts")                                # JSON stdout (convention logs homelab)
    for noisy in ("pocket_tts", "httpx", "huggingface_hub"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    warnings.filterwarnings("ignore", category=UserWarning, module="torch")   # int8 « deprecated », version figée
    t0 = time.time()
    log.info("Loading Pocket TTS")
    synth = PocketSynth()
    log.info("Pocket TTS ready", extra={"fields": {
        "seconds": round(time.time() - t0, 1), "voice": DEFAULT_VOICE, "threads": THREADS, "port": PORT}})
    make_server(synth, BIND, PORT).serve_forever()


if __name__ == "__main__":
    main()
