"""
TTS module — client du moteur de voix (Pocket TTS, ou XTTS en secours).

Provides:
  Speech(text)                 → phrase synthétisée, lisible au fil de l'eau
  play_speeches(…)             → lit des phrases à la suite dans un seul flux
  speak(text)                  → simple cast (used by /speak scheduler endpoint)
  play_audio_blocking(…)       → cast + block + stop_event support (used by pipeline)
  play_chime()                 → non-blocking trigger confirmation sound

Also starts two HTTP servers at import time:
  :{TTS_PORT}   — serves the latest TTS audio to the Chromecast
  :{SPEAK_PORT} — POST /speak endpoint for the Node.js scheduler
"""
import io
import json
import logging
import os
import random
import struct
import queue
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import numpy as np
import pychromecast
import requests
import soundfile as sf

import echo
import speech_state
from satellite_client import Satellite
from speak_target import speak_target

from config import (
    LOCAL_IP,
    SATELLITE_URL,
    SPEAK_PORT,
    TTS_PORT,
    TTS_SPEAKER,
    VOICE_OUTPUT,
    XTTS_SERVER_URL,
    XTTS_SPEAKER,
    XTTS_SPEAKER_WAV,
    XTTS_SPEED,
)

log = logging.getLogger("voice")

# ── TTS generation ─────────────────────────────────────────────────────────

# Réglages TTS live (page /debug) — injectés par server.py ; None = env only.
_tuning = None


def set_tuning(tuning) -> None:
    global _tuning
    _tuning = tuning


def _tts_params() -> tuple[float, str, str]:
    """(speed, speaker, speaker_wav) — le tuning live prime sur l'env."""
    speed, speaker, wav = XTTS_SPEED, XTTS_SPEAKER, XTTS_SPEAKER_WAV
    t = _tuning
    if t is not None:
        if getattr(t, "tts_speed", 0.0):
            speed = t.tts_speed
        ts = getattr(t, "tts_speaker", "")
        if ts == "clone":
            wav = XTTS_SPEAKER_WAV
        elif ts:
            speaker, wav = ts, ""
    return speed, speaker, wav


def _tts_payload(text: str) -> dict:
    speed, speaker, speaker_wav = _tts_params()
    payload: dict = {"text": text, "language": "fr", "speed": speed, "stream": True}
    if speaker_wav:
        payload["speaker_wav"] = speaker_wav
    else:
        payload["speaker"] = speaker
    return payload


class Speech:
    """Une phrase en cours de synthèse, lisible au fil de l'eau.

    Mise en file à la construction (`_synth_loop`). `chunks()` rend le PCM à
    mesure qu'il arrive ; `wav()` attend la fin (repli one-shot). Un moteur qui
    ne sait pas streamer (XTTS) rend un WAV entier : un seul morceau. Une phrase
    en échec est vide — elle est journalisée et sautée. `cancel()` raccroche, ce
    qui arrête la génération côté moteur."""

    def __init__(self, text: str):
        self.rate = 24000
        self._parts: list[np.ndarray] = []
        self._done = False
        self._cancelled = False
        self._cond = threading.Condition()
        _synth_queue.put((self, text))

    def _add(self, pcm: np.ndarray) -> None:
        with self._cond:
            self._parts.append(pcm)
            self._cond.notify_all()

    def _run(self, text: str) -> None:
        resp = None
        try:
            if self._cancelled:
                return
            resp = requests.post(XTTS_SERVER_URL, json=_tts_payload(text), timeout=30, stream=True)
            if resp.status_code == 422:     # rien à prononcer (emoji seul)
                return
            resp.raise_for_status()
            if not resp.headers.get("Content-Type", "").startswith("audio/pcm"):
                pcm, self.rate = wav_to_pcm(resp.content)
                self._add(pcm)
                return
            self.rate = int(resp.headers.get("X-Sample-Rate", "24000"))
            rest = b""
            for data in resp.iter_content(chunk_size=3840):
                if self._cancelled:
                    return
                data = rest + data
                rest = data[len(data) // 2 * 2 :]
                self._add(np.frombuffer(data[: len(data) // 2 * 2], dtype="<i2").astype(np.int16))
        except Exception as e:
            if not self._cancelled:
                log.error(f"TTS error (chars={len(text)}): {e}")
        finally:
            if resp is not None:
                resp.close()
            with self._cond:
                self._done = True
                self._cond.notify_all()

    def chunks(self, stop: threading.Event | None = None):
        i = 0
        while True:
            with self._cond:
                while i >= len(self._parts) and not self._done:
                    if stop is not None and stop.is_set():
                        return
                    self._cond.wait(0.05)
                if i >= len(self._parts):
                    return
                pcm = self._parts[i]
            i += 1
            yield pcm

    def wav(self, stop: threading.Event | None = None) -> bytes:
        parts = list(self.chunks(stop))
        buf = io.BytesIO()
        sf.write(buf, np.concatenate(parts) if parts else np.zeros(0, np.int16),
                 self.rate, format="WAV", subtype="PCM_16")
        return buf.getvalue()

    def cancel(self) -> None:
        self._cancelled = True


# Le moteur ne génère qu'une phrase à la fois : une seule file, dans l'ordre —
# la 2e phrase ne passe jamais devant la 1re, et une phrase annulée avant son
# tour ne coûte rien.
_synth_queue: "queue.Queue[tuple[Speech, str]]" = queue.Queue()


def _synth_loop() -> None:
    while True:
        speech, text = _synth_queue.get()
        speech._run(text)


threading.Thread(target=_synth_loop, daemon=True, name="tts-synth").start()


# ── Flux gapless ─────────────────────────────────────────────────────────────
# Une seule session cast par réponse : les phrases TTS sont décodées en PCM et
# poussées dans un flux WAV servi en continu (taille RIFF « infinie », HTTP/1.0
# délimité par la fermeture). Fini le play_media + block_until_active PAR
# phrase (~1 s de trou entre chaque).

# Silence inséré entre deux phrases (respiration naturelle).
TTS_GAP_MS = int(os.getenv("TTS_GAP_MS", "150"))


class PcmStream:
    """File de PCM int16 mono consommée par le handler HTTP."""

    def __init__(self, rate: int):
        self.rate = rate
        self.q: "queue.Queue[bytes | None]" = queue.Queue()
        self.pushed_s = 0.0
        self.closed = False

    def push(self, pcm: np.ndarray) -> None:
        if self.closed or len(pcm) == 0:
            return
        self.q.put(pcm.astype("<i2").tobytes())
        self.pushed_s += len(pcm) / self.rate
        # Garde anti-écho : elle sait ce que Yui joue, tranche par tranche.
        echo.gate.feed_far(pcm)

    def push_gap(self, ms: int = TTS_GAP_MS) -> None:
        if ms > 0:
            self.push(np.zeros(self.rate * ms // 1000, dtype=np.int16))

    def close(self) -> None:
        self.closed = True
        self.q.put(None)


def wav_to_pcm(wav_bytes: bytes) -> tuple[np.ndarray, int]:
    """WAV → (PCM int16 mono, rate)."""
    data, rate = sf.read(io.BytesIO(wav_bytes), dtype="int16", always_2d=True)
    return data.mean(axis=1).astype(np.int16), int(rate)


def stream_wav_header(rate: int) -> bytes:
    """En-tête WAV à tailles « infinies » (0xFFFFFFFF) pour un flux sans fin
    connue — les lecteurs (Chromecast inclus) lisent jusqu'à la fermeture."""
    return (
        b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVE"
        + b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
        + b"data" + struct.pack("<I", 0xFFFFFFFF)
    )


_stream_lock = threading.Lock()
_current_stream: PcmStream | None = None


def open_stream(rate: int) -> tuple[PcmStream, str]:
    """Enregistre un nouveau flux et renvoie (stream, url à caster)."""
    global _current_stream
    echo.gate.on_stream_start(rate)
    stream = PcmStream(rate)
    with _stream_lock:
        old = _current_stream
        _current_stream = stream
    if old and not old.closed:
        old.close()
    url = f"http://{LOCAL_IP}:{TTS_PORT}/stream.wav?t={int(time.time() * 1000)}"
    return stream, url


# ── TTS HTTP server (Chromecast fetches audio from here) ─────────────────────

_tts_audio: bytes = b""
_tts_mime: str = "audio/wav"
_tts_lock = threading.Lock()


class _TtsHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/stream.wav"):
            return self._serve_stream()
        with _tts_lock:
            audio, mime = _tts_audio, _tts_mime
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)

    def _serve_stream(self):
        with _stream_lock:
            stream = _current_stream
        if stream is None:
            self.send_response(404)
            self.end_headers()
            return
        self.protocol_version = "HTTP/1.0"  # fin de flux = fermeture
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.end_headers()
        try:
            self.wfile.write(stream_wav_header(stream.rate))
            self.wfile.flush()
            while True:
                try:
                    chunk = stream.q.get(timeout=30)
                except queue.Empty:
                    break
                if chunk is None:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # le lecteur a raccroché (stop)

    def log_message(self, *_):
        pass


_http_server = ThreadingHTTPServer(("0.0.0.0", TTS_PORT), _TtsHandler)
threading.Thread(target=_http_server.serve_forever, daemon=True).start()
log.info(f"TTS HTTP server on :{TTS_PORT}")


# ── Chromecast discovery ──────────────────────────────────────────────────────

_cast: pychromecast.Chromecast | None = None


def _discover_cast(name: str) -> None:
    global _cast
    log.info(f"Discovering '{name}' via Bonjour…")
    try:
        chromecasts, browser = pychromecast.get_chromecasts(timeout=10)
        pychromecast.discovery.stop_discovery(browser)
        device = next(
            (cc for cc in chromecasts if cc.name.lower() == name.lower()), None
        )
        if not device:
            log.warning(f"'{name}' not found on the network.")
            return
        host, port = device.cast_info.host, device.cast_info.port
        log.info(f"Found '{name}' at {host}:{port} — connecting…")
        _cast = pychromecast.get_chromecast_from_host((host, port, None, None, name))
        _cast.wait()
        log.info(f"Connected to '{_cast.name}'")
    except Exception as e:
        log.error(f"Cast discovery failed: {e}")


# Sortie satellite : TOUTE la voix passe par le Pi du salon, rien par les
# Google (pas de découverte, pas de repli). Pi injoignable = Yui muette.
SATELLITE_MODE = VOICE_OUTPUT == "satellite"
_satellite: Satellite | None = Satellite(SATELLITE_URL) if SATELLITE_MODE and SATELLITE_URL else None


def _init_output() -> None:
    if not SATELLITE_MODE:
        _discover_cast(TTS_SPEAKER)
    elif _satellite is None:
        log.error("VOICE_OUTPUT=satellite sans SATELLITE_URL — Yui restera muette.")
    else:
        log.info(f"Voice output: satellite {SATELLITE_URL}")


_init_output()

# Enceintes secondaires (ex. « Chambre »), découvertes à la demande.
_extra_casts: dict[str, pychromecast.Chromecast] = {}
_extra_lock = threading.Lock()


def _cast_for(name: str):
    """Chromecast nommé `name`, découvert paresseusement et mis en cache.
    None si introuvable (jamais de repli sur le Salon)."""
    key = name.lower()
    with _extra_lock:
        cc = _extra_casts.get(key)
    if cc is not None:
        return cc
    try:
        chromecasts, browser = pychromecast.get_chromecasts(timeout=10)
        pychromecast.discovery.stop_discovery(browser)
        device = next((c for c in chromecasts if c.name.lower() == key), None)
        if not device:
            log.warning(f"'{name}' not found on the network.")
            return None
        host, port = device.cast_info.host, device.cast_info.port
        cc = pychromecast.get_chromecast_from_host((host, port, None, None, name))
        cc.wait(timeout=10)
        if not cc.socket_client.is_connected:
            log.warning(f"'{name}' not ready (timeout) — treated as not found.")
            try:
                cc.disconnect()
            except Exception:
                pass
            return None
        with _extra_lock:
            _extra_casts[key] = cc
        log.info(f"Connected to '{cc.name}'")
        return cc
    except Exception as e:
        log.error(f"Cast discovery failed for '{name}': {e}")
        return None


# ── WAV duration helper ───────────────────────────────────────────────────────

def _wav_duration(wav_bytes: bytes) -> float:
    """Parse WAV header to compute audio duration in seconds."""
    try:
        idx = wav_bytes.find(b"data", 12)
        if idx == -1:
            return 3.0
        data_size = struct.unpack_from("<I", wav_bytes, idx + 4)[0]
        channels = struct.unpack_from("<H", wav_bytes, 22)[0]
        sample_rate = struct.unpack_from("<I", wav_bytes, 24)[0]
        bits_per_sample = struct.unpack_from("<H", wav_bytes, 34)[0]
        bps = bits_per_sample // 8
        if bps == 0 or channels == 0 or sample_rate == 0:
            return 3.0
        return (data_size // (bps * channels)) / sample_rate
    except Exception:
        return 3.0


# ── Blocking playback with stop_event support ─────────────────────────────────

def play_audio_blocking(
    audio: bytes, mime: str, stop_event: threading.Event
) -> None:
    """
    Serve audio from the TTS HTTP server and tell the Chromecast to play it.
    Blocks until playback finishes or stop_event is set (in which case playback
    is stopped early).

    Satellite : le son (WAV, MP3…) est décodé ici puis lu par le Pi comme un
    flux `/stream.wav` — le Pi ne lit que du WAV.
    """
    if SATELLITE_MODE:
        return _play_on_satellite(audio, stop_event)
    if not _cast:
        log.debug("No cast device — skipping playback.")
        return

    audio_id = int(time.time() * 1000)
    ext = "wav" if "wav" in mime else "mp3"

    with _tts_lock:
        global _tts_audio, _tts_mime
        _tts_audio, _tts_mime = audio, mime

    url = f"http://{LOCAL_IP}:{TTS_PORT}/tts.{ext}?t={audio_id}"
    try:
        mc = _cast.media_controller
        mc.play_media(url, mime)
        mc.block_until_active(timeout=10)

        duration = _wav_duration(audio) if "wav" in mime else max(1.0, len(audio) / 16_000)
        log.debug(f"Playback: ~{duration:.1f}s ({len(audio)} bytes, {mime})")

        # Phase 1 — sleep for most of the duration, checking stop_event every 50ms
        deadline1 = time.time() + max(0.1, duration - 0.5)
        while time.time() < deadline1:
            if stop_event.is_set():
                try:
                    mc.stop()
                except Exception:
                    pass
                return
            time.sleep(0.05)

        # Phase 2 — poll player_state for the tail
        deadline2 = time.time() + 1.0
        while time.time() < deadline2:
            if stop_event.is_set():
                try:
                    mc.stop()
                except Exception:
                    pass
                return
            if getattr(mc.status, "player_state", None) not in ("PLAYING", "BUFFERING"):
                break
            time.sleep(0.1)

        time.sleep(0.2)  # short tail buffer for clean transition
    except Exception as e:
        log.error(f"Playback error: {e}")


def _play_on_satellite(audio: bytes, stop_event: threading.Event) -> None:
    try:
        data, rate = sf.read(io.BytesIO(audio), dtype="int16", always_2d=True)
    except Exception as e:
        log.warning(f"Son illisible pour le satellite : {e}")
        return
    stream, url = open_stream(int(rate))
    stream.push(data.mean(axis=1).astype(np.int16))
    stream.close()
    if not start_stream_cast(url):
        log.warning("Satellite : lecture impossible — rien n'est joué.")
        return
    wait_stream_end(stream, stop_event)


def start_stream_cast(url: str, cast=None) -> bool:
    """Lance la lecture du flux gapless sur l'enceinte (`cast`, défaut Salon),
    ou sur le Pi en mode satellite. False si échec (en cast, l'appelant retombe
    sur la lecture phrase par phrase ; en satellite, rien)."""
    if SATELLITE_MODE:
        return bool(_satellite and _satellite.play(url))
    cast = cast or _cast
    if not cast:
        return False
    try:
        mc = cast.media_controller
        mc.play_media(url, "audio/wav", stream_type="LIVE")
        mc.block_until_active(timeout=10)
        return True
    except Exception as e:
        log.error(f"Stream cast failed: {e}")
        return False


def wait_stream_end(
    stream: PcmStream, stop_event: threading.Event, cast=None
) -> None:
    """Bloque jusqu'à la fin de lecture du flux (durée poussée écoulée) ou
    stop_event. Coupe le player dans tous les cas (flux LIVE)."""
    if SATELLITE_MODE:
        return _wait_satellite_end(stream, stop_event)
    cast = cast or _cast
    if not cast:
        return
    mc = cast.media_controller
    started = time.time()
    while True:
        if stop_event.is_set():
            break
        played = time.time() - started
        if stream.closed and played >= stream.pushed_s + 1.0:
            state = getattr(mc.status, "player_state", None)
            if state not in ("PLAYING", "BUFFERING"):
                break
            if played >= stream.pushed_s + 6.0:
                break  # garde-fou si le player ne rend jamais IDLE
        time.sleep(0.1)
    try:
        mc.stop()
    except Exception:
        pass


def _wait_satellite_end(stream: PcmStream, stop_event: threading.Event) -> None:
    """Fin de lecture sur le Pi : flux fermé puis Pi au repos ; s'il ne répond
    pas, la durée poussée fait foi. Garde-fou : durée + 6 s. Si un flux plus
    récent a pris la place, on rend la main sans arrêter le Pi."""
    if _satellite is None:
        return
    started = time.time()
    try:
        while not stop_event.is_set():
            if _current_stream is not stream:
                return                      # remplacée : la nouvelle lecture décide
            played = time.time() - started
            if stream.closed and played >= 0.3:
                state = _satellite.playing()
                if state is False:
                    break
                if state is None and played >= stream.pushed_s + 1.0:
                    break
                if played >= stream.pushed_s + 6.0:
                    break
            time.sleep(0.1)
    finally:
        if _current_stream is stream:       # ne jamais couper une lecture plus récente
            _satellite.stop()


def play_speeches(speeches, stop: threading.Event, cast=None, fallback: bool = True,
                  on_first=None) -> bool:
    """Lit des `Speech` à la suite dans UN flux, dès les premiers morceaux.

    L'enceinte est lancée dans son propre thread : elle attend des données pour
    démarrer, donc on continue de pousser le son pendant qu'elle se connecte.
    Échec de lancement → `fallback` : chaque phrase est rejouée une par une.
    Rend False si l'enceinte n'a pas pu lire le flux.
    Satellite : jamais de repli (« rien ailleurs »)."""
    fallback = fallback and not SATELLITE_MODE
    stream: PcmStream | None = None
    starter: threading.Thread | None = None
    started: list[bool] = []
    taken: list[Speech] = []
    failed = False

    def replay(sentences: list[Speech]) -> None:
        for sp in sentences:
            if fallback and not stop.is_set():
                play_audio_blocking(sp.wav(stop), "audio/wav", stop)

    for speech in speeches:
        taken.append(speech)
        if stop.is_set():
            break
        if failed:
            replay([speech])
            continue
        first = True
        for pcm in speech.chunks(stop):
            if stop.is_set():
                break
            if stream is None:
                if on_first:
                    on_first()
                stream, url = open_stream(speech.rate)
                stream.push(pcm)
                starter = threading.Thread(
                    target=lambda: started.append(start_stream_cast(url, cast)), daemon=True)
                starter.start()
            else:
                if first:
                    stream.push_gap()
                stream.push(pcm)
            first = False
        if started == [False]:
            failed = True
            stream.close()
            replay(taken)

    if stop.is_set():
        for sp in taken:
            sp.cancel()
    if stream is None or failed:
        return not failed
    stream.close()
    starter.join(timeout=12)
    if started != [True]:
        replay(taken)
        return False
    wait_stream_end(stream, stop, cast)
    return True


# ── Simple speak (used by the /speak scheduler endpoint) ─────────────────────

def split_sentences(text: str) -> list[str]:
    """Découpe en phrases pour le TTS (mêmes frontières que le stream LLM)."""
    from text_utils import find_sentence_end

    out: list[str] = []
    buf = text.strip()
    while buf:
        end = find_sentence_end(buf)
        if end == -1:
            out.append(buf)
            break
        out.append(buf[: end + 1].strip())
        buf = buf[end + 1 :].lstrip()
    return [s for s in out if s]


def _speak_on(text: str, name: str) -> None:
    """Annonce sur une autre enceinte : flux gapless, sans speech_state
    (pas de barge-in hors Salon). Introuvable → aucune parole."""
    cast = _cast_for(name)
    if cast is None:
        log.warning(f"Speaker '{name}' unavailable — not speaking.")
        return
    try:
        log.info(f"Speaking on '{name}': chars={len(text)}")
        speeches = [Speech(x) for x in split_sentences(text)]
        # Événement jamais posé : lecture jusqu'au bout.
        if not play_speeches(speeches, threading.Event(), cast, fallback=False):
            log.warning(f"Stream cast on '{name}' failed — not speaking.")
            with _extra_lock:                       # oubliée, pour être redécouverte
                _extra_casts.pop(name.lower(), None)
    except Exception as e:
        log.error(f"TTS/Cast error on '{name}': {e}")
        with _extra_lock:
            _extra_casts.pop(name.lower(), None)


def speak(text: str, device: str | None = None) -> None:
    """Annonce du scheduler/proactivité — même chemin que les réponses :
    lecture gapless, interruptible (speech_state.stop), et l'état de parole
    est partagé pour que le pipeline micro passe en mode barge-in.

    Si Yui parle déjà (réponse en cours), on attend qu'elle finisse (30 s max)
    plutôt que de parler par-dessus.

    `device` : autre enceinte (ex. « Chambre ») — voir `_speak_on`. Ignoré
    en mode satellite : tout passe par le Pi."""
    if device and SATELLITE_MODE:
        log.info(f"device '{device}' ignoré : sortie satellite")
    elif device:
        return _speak_on(text, device)
    if not _cast and not SATELLITE_MODE:
        log.debug("No cast device — skipping TTS.")
        return
    if speech_state.speaking.is_set():
        deadline = time.time() + 30
        while speech_state.speaking.is_set() and time.time() < deadline:
            time.sleep(0.2)
    speech_state.stop.clear()
    speech_state.speaking.set()
    try:
        log.info(f"Speaking: chars={len(text)}")
        play_speeches([Speech(x) for x in split_sentences(text)], speech_state.stop)
    except Exception as e:
        log.error(f"TTS/Cast error: {e}")
    finally:
        speech_state.speaking.clear()


# ── Trigger chime ─────────────────────────────────────────────────────────────

_CHIMES_DIR = os.path.join(os.path.dirname(__file__), "../../assets/chimes")


def _load_chimes() -> list[bytes]:
    """Load all WAV files from assets/chimes/. Returns empty list if none found."""
    chimes = []
    if not os.path.isdir(_CHIMES_DIR):
        return chimes
    for fname in sorted(os.listdir(_CHIMES_DIR)):
        if not fname.endswith(".wav"):
            continue
        try:
            with open(os.path.join(_CHIMES_DIR, fname), "rb") as f:
                chimes.append(f.read())
        except Exception as e:
            log.warning(f"Could not load chime {fname}: {e}")
    return chimes


def _generate_fallback_chime() -> bytes:
    """Two-tone beep fallback when no TTS chimes are available."""
    sr = 22050
    dur = 0.15
    n = int(sr * dur)
    fade = int(sr * 0.02)
    t = np.linspace(0, dur, n, endpoint=False)

    def tone(freq: float) -> np.ndarray:
        w = (np.sin(2 * np.pi * freq * t) * 0.5).astype(np.float32)
        w[:fade] *= np.linspace(0, 1, fade, dtype=np.float32)
        w[-fade:] *= np.linspace(1, 0, fade, dtype=np.float32)
        return w

    silence = np.zeros(int(sr * 0.04), dtype=np.float32)
    audio = np.concatenate([tone(880.0), silence, tone(1760.0)])
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


_CHIME_WAVS: list[bytes] = _load_chimes()
if _CHIME_WAVS:
    log.info(f"Chimes loaded: {len(_CHIME_WAVS)} phrase(s) from {_CHIMES_DIR}")
else:
    try:
        _CHIME_WAVS = [_generate_fallback_chime()]
        log.info("No chimes found — using fallback beep (run scripts/generate_chimes.py)")
    except Exception as _e:
        log.warning(f"Could not generate fallback chime: {_e}")


def play_chime() -> None:
    """Play a random confirmation phrase (or fallback beep) on the cast device."""
    if not _CHIME_WAVS:
        return
    wav = random.choice(_CHIME_WAVS)
    _ev = threading.Event()  # never set → plays to completion
    threading.Thread(
        target=play_audio_blocking, args=(wav, "audio/wav", _ev), daemon=True
    ).start()


# ── /speak + /transcribe HTTP endpoints (orchestrateur Node.js) ──────────────
#
# /speak : lit un texte sur l'enceinte (scheduler, proactivité).
# /transcribe : PCM int16 16 kHz mono brut (dictée et mode appel de l'app,
# relayé par l'orchestrateur) → {"text": …} avec le MÊME Whisper et le même
# vocabulaire du foyer que le micro du Pi. Le transcripteur est posé par
# server.py (`set_transcriber`) une fois le modèle chargé ; avant, 503.

TRANSCRIBE_MAX_S = 30
_transcriber = None            # Callable[[np.ndarray], str] | None
_transcriber_lock = threading.Lock()


def set_transcriber(fn) -> None:
    global _transcriber
    _transcriber = fn


PLAY_MAX_BYTES = 20 * 1024 * 1024
PLAY_MAX_SECONDS = 30
# /play ne télécharge que depuis cette machine (sonneries servies par
# l'orchestrateur) : l'endpoint n'a pas d'auth, il ne doit pas servir de relais.
_PLAY_HOSTS = {LOCAL_IP, "localhost", "127.0.0.1"}


def _play_url_allowed(url: str) -> bool:
    try:
        u = urlsplit(url)
    except ValueError:
        return False
    return u.scheme in ("http", "https") and u.hostname in _PLAY_HOSTS


def _play_url(url: str) -> None:
    """Télécharge un son (sonnerie de minuteur…) et le joue sur la sortie
    principale — le Pi en mode satellite, l'enceinte Cast sinon. Taille et
    durée de téléchargement bornées, pas de redirection."""
    deadline = time.time() + PLAY_MAX_SECONDS
    data = bytearray()
    try:
        with requests.get(url, timeout=10, stream=True, allow_redirects=False) as r:
            r.raise_for_status()
            mime = (r.headers.get("Content-Type") or "audio/mpeg").split(";")[0].strip()
            for chunk in r.iter_content(65536):
                data += chunk
                if len(data) > PLAY_MAX_BYTES or time.time() > deadline:
                    log.warning(f"/play : son trop lourd ou trop lent ({url}), ignoré")
                    return
    except requests.RequestException as e:
        log.warning(f"/play : téléchargement impossible ({url}) : {e}")
        return
    log.info(f"Playing {url} ({mime})")
    play_audio_blocking(bytes(data), mime, threading.Event())


class _SpeakHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        path = self.path.split("?")[0]
        if path == "/transcribe":
            return self._transcribe()
        if path == "/play":
            return self._play()
        try:
            length = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(length))
            text = body.get("text", "").strip()
            device = speak_target(body, TTS_SPEAKER)
        except Exception:
            self.send_response(400)
            self.end_headers()
            return

        self.send_response(200)
        self.end_headers()

        if text:
            threading.Thread(target=speak, args=(text, device), daemon=True).start()

    def _play(self) -> None:
        try:
            length = int(self.headers.get("Content-Length", 0))
            url = json.loads(self.rfile.read(length) or b"{}").get("url")
        except (ValueError, AttributeError):
            url = None
        if not isinstance(url, str) or not _play_url_allowed(url):
            return self._reply_json(400, {"error": "url http(s) de cette machine attendue"})
        self._reply_json(202, {"ok": True})
        threading.Thread(target=_play_url, args=(url,), daemon=True).start()

    def _reply_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _drain(self, length: int) -> None:
        """Lit (borné) un corps refusé : fermer sans le lire coupe la connexion
        du client, qui voit « broken pipe » au lieu du code d'erreur."""
        left = min(length, 4 * TRANSCRIBE_MAX_S * 16000 * 2)
        while left > 0:
            data = self.rfile.read(min(left, 65536))
            if not data:
                return
            left -= len(data)

    def _transcribe(self) -> None:
        if _transcriber is None:
            length = self.headers.get("Content-Length", "0")
            self._drain(int(length) if length.isdigit() else 0)
            return self._reply_json(503, {"error": "transcriber not ready"})
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return self._reply_json(400, {"error": "bad Content-Length"})
        if length <= 0 or length % 2:
            return self._reply_json(400, {"error": "body must be int16 PCM, 16 kHz mono"})
        if length > TRANSCRIBE_MAX_S * 16000 * 2:
            self._drain(length)
            return self._reply_json(413, {"error": f"audio longer than {TRANSCRIBE_MAX_S}s"})
        raw = self.rfile.read(length)
        audio = np.frombuffer(raw, dtype=np.int16)
        t0 = time.time()
        try:
            with _transcriber_lock:
                text = _transcriber(audio)
        except Exception as e:                      # noqa: BLE001
            log.warning(f"/transcribe failed: {e}")
            return self._reply_json(500, {"error": str(e)})
        log.info(f"[timing] /transcribe {time.time() - t0:.2f}s ({len(audio)/16000:.1f}s d'audio)")
        self._reply_json(200, {"text": (text or "").strip(), "seconds": round(len(audio) / 16000, 2)})

    def log_message(self, *_):
        pass


_speak_server = ThreadingHTTPServer(("0.0.0.0", SPEAK_PORT), _SpeakHandler)
threading.Thread(target=_speak_server.serve_forever, daemon=True).start()
log.info(f"Speak HTTP endpoint on :{SPEAK_PORT}")
