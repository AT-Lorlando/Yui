"""
Serveur Pocket TTS (Kyutai) — voix de Yui, sur processeur
=========================================================
Même contrat HTTP que tts_engine.py (XTTS, gardé en secours) :

  POST /tts {text, speaker?, speaker_wav?, speed?, stream?}
      → audio/wav complet (défaut : orchestrateur, mode appel de l'app)
      → stream=true : audio/pcm (int16 mono, en-tête X-Sample-Rate) envoyé au
        fil de la génération ; la fin du flux est la fermeture de la connexion
  GET /speakers → noms de voix        GET /health → 200

Voix (page Voix du Studio, via l'orchestrateur) :

  GET    /voices                 → {current, default, cloned}
  GET    /voices/<nom>/sample    → audio/wav, phrase d'essai dans cette voix
  PUT    /voices/current {voice} → voix de Yui pour tous les clients
  POST   /voices/<nom>           → crée la voix depuis l'enregistrement (corps brut)
  DELETE /voices/<nom>           → supprime une voix créée

Une seule génération à la fois, dans l'ordre d'arrivée (le modèle n'est pas
réentrant) ; la création d'une voix tourne à côté, dans un sous-processus, et
n'empêche pas Yui de parler. Un client qui raccroche arrête la génération : une
réponse coupée ne retarde pas la suivante. Tourne dans voice/.venv-pocket.
"""
from __future__ import annotations

import io
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import warnings
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Iterable, Iterator
from urllib.parse import urlsplit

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
MAX_UPLOAD = 25 * 1024 * 1024                         # 30 s, même en WAV stéréo 48 kHz
SAMPLE = ("Bonjour, c'est ma nouvelle voix. La porte est verrouillée, "
          "et ton premier rendez-vous est à 9 h 30.")
NAME_RE = re.compile(r"[A-Za-z0-9_-]{1,40}")


# ── Briques pures ─────────────────────────────────────────────────────────────

def cloned_voices(directory: str) -> list[str]:
    if not os.path.isdir(directory):
        return []
    return sorted(f[: -len(".safetensors")] for f in os.listdir(directory) if f.endswith(".safetensors"))


def valid_name(name: str) -> bool:
    return bool(NAME_RE.fullmatch(name or "")) and name != "current"


def pick_voice(speaker: str | None, speaker_wav: str | None, default: str,
               catalogue: Iterable[str], directory: str) -> str:
    """Voix à charger : fichier de voix donné > voix créée > catalogue > défaut.
    Les noms de voix XTTS encore présents dans les réglages donnent le défaut ;
    un extrait audio brut aussi (il faudrait le modèle de clonage)."""
    if speaker_wav and speaker_wav.endswith(".safetensors") and os.path.isfile(speaker_wav):
        return speaker_wav
    for name in (speaker, default):
        if name and re.fullmatch(r"[\w-]+", name):
            path = os.path.join(directory, f"{name}.safetensors")
            if os.path.isfile(path):
                return path
            if name in catalogue:
                return name
    return default


class VoiceStore:
    """Voix créées (<dossier>/<nom>.safetensors) et voix choisie (current.json).
    La voix choisie remplace le défaut pour tous les clients : serveur vocal,
    orchestrateur, mode appel de l'app."""

    def __init__(self, directory: str, default: str, catalogue: Iterable[str]):
        self.directory, self.default, self.catalogue = directory, default, tuple(catalogue)
        self._current_file = os.path.join(directory, "current.json")

    def path(self, name: str) -> str:
        return os.path.join(self.directory, f"{name}.safetensors")

    def cloned(self) -> list[str]:
        return [n for n in cloned_voices(self.directory) if valid_name(n)]

    def exists(self, name: str) -> bool:
        return valid_name(name) and (name in self.catalogue or os.path.isfile(self.path(name)))

    def current(self) -> str:
        try:
            with open(self._current_file) as f:
                name = json.load(f).get("voice")
        except (OSError, ValueError, AttributeError):
            name = None
        return name if isinstance(name, str) and self.exists(name) else self.default

    def set_current(self, name: str) -> None:
        if not self.exists(name):
            raise KeyError(name)
        os.makedirs(self.directory, exist_ok=True)
        tmp = self._current_file + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"voice": name}, f)
        os.replace(tmp, self._current_file)

    def delete(self, name: str) -> None:
        if not valid_name(name) or not os.path.isfile(self.path(name)):
            raise KeyError(name)
        was_current = self.current() == name
        os.remove(self.path(name))
        sample = os.path.join(self.directory, f"{name}.wav")
        if os.path.isfile(sample):
            os.remove(sample)
        if was_current and os.path.isfile(self._current_file):
            os.remove(self._current_file)

    def resolve(self, speaker: str | None = None, speaker_wav: str | None = None) -> str:
        return pick_voice(speaker, speaker_wav, self.current(), self.catalogue, self.directory)


class FifoLock:
    """Verrou servi dans l'ordre d'arrivée : les phrases d'une réponse sortent
    dans l'ordre où elles ont été demandées."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._next = 0
        self._serving = 0

    def __enter__(self) -> None:
        with self._cond:
            ticket = self._next
            self._next += 1
            while ticket != self._serving:
                self._cond.wait()

    def __exit__(self, *exc) -> None:
        with self._cond:
            self._serving += 1
            self._cond.notify_all()


def run_clone(audio_path: str, name: str, directory: str) -> dict:
    """Crée la voix dans un sous-processus : le modèle de clonage (plus gros,
    à accès restreint) ne reste pas en mémoire, et une panne n'arrête pas Yui."""
    cmd = [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "clone_voice.py"),
           "--json", audio_path, name]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=600,
                             env={**os.environ, "POCKET_VOICES_DIR": directory})
    except subprocess.TimeoutExpired:
        return {"ok": False, "code": "timeout", "message": "La création de la voix a dépassé 10 minutes."}
    for line in reversed(out.stdout.splitlines()):
        try:
            result = json.loads(line)
        except ValueError:
            continue
        if isinstance(result, dict) and "ok" in result:
            return result
    log.error("Voice cloning crashed", extra={"fields": {"returncode": out.returncode, "stderr": out.stderr[-500:]}})
    return {"ok": False, "code": "crash", "message": "La création de la voix a échoué : voir les journaux de yui-tts."}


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

    def warm_up(self, voice: str) -> None:
        for _ in self.stream("Bonjour.", voice):        # voix chargée, 1re phrase rapide
            pass

    def _state(self, voice: str):
        key = (voice, os.path.getmtime(voice) if os.path.isfile(voice) else 0.0)
        if key not in self._states:
            self._states[key] = self.model.get_state_for_audio_prompt(voice)
        return self._states[key]

    def stream(self, text: str, voice: str, stop: threading.Event | None = None) -> Iterator[np.ndarray]:
        """`voice` : nom du catalogue ou chemin d'un fichier de voix."""
        try:
            state = self._state(voice)
        except Exception as e:                          # noqa: BLE001 — Yui doit parler quand même
            log.warning(f"Voice unavailable, using estelle: {type(e).__name__}")
            state = self._state("estelle")
        for chunk in self.model.generate_audio_stream(state, text, stop=stop):
            yield (chunk.clamp(-1, 1) * 32767).short().numpy()


# ── HTTP ──────────────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    timeout = 10                                        # un client muet ne bloque pas la file
    synth = store = cloner = None                       # posés par make_server
    model_lock: FifoLock
    clone_lock: threading.Lock

    # ── Routage ──
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/health":
            return self._reply("text/plain", b"ok")
        if path == "/speakers":
            return self._json(200, self.store.cloned() + list(self.store.catalogue))
        if path == "/voices":
            return self._json(200, {"current": self.store.current(), "default": self.store.default,
                                    "cloned": self.store.cloned()})
        m = re.fullmatch(r"/voices/([^/]+)/sample", path)
        if m:
            return self._sample(m.group(1))
        self.send_error(404)

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/tts":
            return self._tts()
        m = re.fullmatch(r"/voices/([^/]+)", path)
        if m:
            return self._clone(m.group(1))
        self.send_error(404)

    def do_PUT(self):
        if urlsplit(self.path).path != "/voices/current":
            return self.send_error(404)
        try:
            name = str(self._body_json().get("voice") or "")
        except (ValueError, AttributeError):
            return self._json(400, {"error": "Corps JSON attendu : {voice}", "code": "bad_request"})
        try:
            self.store.set_current(name)
        except KeyError:
            return self._json(404, {"error": "Voix inconnue", "code": "unknown"})
        log.info("Voice changed")
        self._json(200, {"current": name})

    def do_DELETE(self):
        m = re.fullmatch(r"/voices/([^/]+)", urlsplit(self.path).path)
        if not m:
            return self.send_error(404)
        try:
            self.store.delete(m.group(1))
        except KeyError:
            return self._json(404, {"error": "Voix inconnue", "code": "unknown"})
        log.info("Voice deleted")
        self.send_response(204)
        self.end_headers()

    # ── Synthèse ──
    def _tts(self):
        try:
            body = self._body_json()
            text = to_spoken(str(body.get("text") or ""))
            speed = float(body.get("speed") or 1.0)
        except (ValueError, AttributeError):
            return self.send_error(400)
        if not text:
            return self.send_error(422, "nothing to say")
        voice = self.store.resolve(body.get("speaker"), body.get("speaker_wav"))

        with self.model_lock:
            stop, t0, sent = threading.Event(), time.time(), False
            rate = self.synth.rate
            chunks = change_speed(trim_lead(self.synth.stream(text, voice, stop), rate), rate, speed)
            try:
                if not body.get("stream"):
                    self._reply("audio/wav", wav_bytes(_join(chunks), rate))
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
            except Exception as e:                      # noqa: BLE001
                log.exception("Pocket TTS generation failed")
                if not sent:
                    self.send_error(500, type(e).__name__)
            finally:
                stop.set()                              # vide le générateur avant la requête suivante
                for _ in chunks:
                    pass
                self.close_connection = True

    def _sample(self, name: str):
        if not self.store.exists(name):
            return self._json(404, {"error": "Voix inconnue", "code": "unknown"})
        voice = name if name in self.store.catalogue else self.store.path(name)
        with self.model_lock:
            try:
                rate = self.synth.rate
                audio = wav_bytes(_join(trim_lead(self.synth.stream(to_spoken(SAMPLE), voice), rate)), rate)
            except Exception as e:                      # noqa: BLE001
                log.exception("Voice sample failed")
                return self._json(500, {"error": f"Synthèse impossible ({type(e).__name__})", "code": "crash"})
        self._reply("audio/wav", audio, cache=False)

    # ── Création d'une voix ──
    def _clone(self, name: str):
        if not valid_name(name):
            return self._json(400, {"error": "Nom de voix : 1 à 40 lettres sans accent, chiffres, - ou _",
                                    "code": "bad_name"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return self._json(400, {"error": "Enregistrement vide", "code": "empty"})
        if length > MAX_UPLOAD:
            self.close_connection = True
            return self._json(413, {"error": "Enregistrement trop lourd (25 Mo au plus)", "code": "too_large"})
        data = self.rfile.read(length)
        if not self.clone_lock.acquire(blocking=False):
            return self._json(409, {"error": "Une autre voix est en cours de création.", "code": "busy"})
        fd, tmp = tempfile.mkstemp(prefix="yui-voice-", suffix=".audio")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            t0 = time.time()
            result = self.cloner(tmp, name)
            log.info("Voice cloning finished", extra={"fields": {
                "ok": bool(result.get("ok")), "code": result.get("code"), "seconds": round(time.time() - t0, 1)}})
        finally:
            self.clone_lock.release()
            os.remove(tmp)
        if result.get("ok"):
            return self._json(201, {"voice": name, "seconds": result.get("seconds")})
        code = str(result.get("code") or "crash")
        status = {"bad_name": 400, "too_short": 422, "unreadable": 422, "no_access": 403}.get(code, 500)
        self._json(status, {"error": str(result.get("message") or "Création impossible"), "code": code})

    # ── Outils ──
    def _body_json(self) -> dict:
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if not isinstance(body, dict):
            raise ValueError("object expected")
        return body

    def _json(self, status: int, payload) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _reply(self, mime: str, payload: bytes, cache: bool = True) -> None:
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(payload)))
        if not cache:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt, *args):
        log.debug("http: " + fmt % args)


def _join(chunks: Iterator[np.ndarray]) -> np.ndarray:
    parts = list(chunks)
    return np.concatenate(parts) if parts else np.zeros(0, np.int16)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64                             # une longue réponse = beaucoup de phrases en attente


def make_server(synth, host: str, port: int, store: VoiceStore | None = None,
                cloner: Callable[[str, str], dict] | None = None) -> Server:
    store = store or VoiceStore(VOICES_DIR, DEFAULT_VOICE, synth.catalogue)
    cloner = cloner or (lambda path, name: run_clone(path, name, store.directory))
    return Server((host, port), type("PocketHandler", (Handler,), {
        "synth": synth, "store": store, "cloner": staticmethod(cloner),
        "model_lock": FifoLock(), "clone_lock": threading.Lock()}))


def main() -> None:
    from jsonlog import setup_logging
    setup_logging("tts")                                # JSON stdout (convention logs homelab)
    for noisy in ("pocket_tts", "httpx", "huggingface_hub"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    warnings.filterwarnings("ignore", category=UserWarning, module="torch")   # int8 « deprecated », version figée
    t0 = time.time()
    log.info("Loading Pocket TTS")
    synth = PocketSynth()
    server = make_server(synth, BIND, PORT)
    synth.warm_up(server.RequestHandlerClass.store.resolve())
    log.info("Pocket TTS ready", extra={"fields": {
        "seconds": round(time.time() - t0, 1), "threads": THREADS, "port": PORT}})
    server.serve_forever()


if __name__ == "__main__":
    main()
