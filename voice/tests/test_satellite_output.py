"""Sortie satellite : en mode satellite, toute la voix sort par le Pi, rien ailleurs."""
import io
import os
import sys
import threading
import time

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
os.environ.setdefault("TTS_PORT", "18971")
os.environ.setdefault("SPEAK_PORT", "18972")
os.environ.setdefault("TTS_SPEAKER", "__aucune_enceinte__")

import numpy as np  # noqa: E402
import pytest  # noqa: E402
import soundfile as sf  # noqa: E402

import tts  # noqa: E402


class FakeSat:
    """Lecteur du Pi factice : note les ordres, rend des états scriptés."""

    def __init__(self):
        self.ok, self.unknown = True, False
        self.states: list[bool] = []
        self.plays: list[str] = []
        self.stops = 0

    def play(self, url):
        self.plays.append(url)
        return self.ok

    def stop(self):
        self.stops += 1

    def playing(self):
        if self.unknown:
            return None
        return self.states.pop(0) if self.states else False


class FakeSpeech:
    rate = 24000

    def __init__(self, text):
        self.text = text

    def chunks(self, stop=None):
        yield np.full(2400, 500, dtype=np.int16)

    def wav(self, stop=None):
        return b""

    def cancel(self):
        pass


class NoCast:
    def __getattr__(self, name):
        raise AssertionError(f"le Cast ne doit pas être utilisé ({name})")


@pytest.fixture
def sat(monkeypatch):
    s = FakeSat()
    monkeypatch.setattr(tts, "SATELLITE_MODE", True)
    monkeypatch.setattr(tts, "_satellite", s)
    monkeypatch.setattr(tts, "_cast", NoCast())
    return s


def closed_stream(pushed_s):
    st, _ = tts.open_stream(24000)           # flux courant, comme en vrai
    st.pushed_s = pushed_s
    st.close()
    return st


def test_start_uses_satellite(sat):
    assert tts.start_stream_cast("http://u/stream.wav") is True
    sat.ok = False
    assert tts.start_stream_cast("http://v/stream.wav") is False
    assert sat.plays == ["http://u/stream.wav", "http://v/stream.wav"]


def test_wait_end_until_pi_idle(sat):
    sat.states = [True, True, True, False]
    t0 = time.time()
    tts.wait_stream_end(closed_stream(0.2), threading.Event())
    assert time.time() - t0 < 2
    assert sat.states == [] and sat.stops == 1


def test_wait_end_stop_event_stops_pi(sat):
    sat.states = [True] * 100
    st, _ = tts.open_stream(24000)
    st.pushed_s = 5.0
    stop = threading.Event()
    threading.Timer(0.2, stop.set).start()
    t0 = time.time()
    tts.wait_stream_end(st, stop)
    assert time.time() - t0 < 0.5
    assert sat.stops >= 1


def test_wait_end_pi_unknown_uses_duration(sat):
    sat.unknown = True
    t0 = time.time()
    tts.wait_stream_end(closed_stream(0.3), threading.Event())
    assert abs((time.time() - t0) - 1.3) < 0.3


def test_play_audio_blocking_mp3_on_satellite(sat):
    t = np.arange(int(44100 * 0.5)) / 44100
    buf = io.BytesIO()
    sf.write(buf, 0.3 * np.sin(2 * np.pi * 440 * t), 44100, format="MP3")
    tts.play_audio_blocking(buf.getvalue(), "audio/mpeg", threading.Event())
    assert len(sat.plays) == 1 and "/stream.wav" in sat.plays[0]
    st = tts._current_stream
    assert st.closed and abs(st.pushed_s - 0.5) < 0.06


def test_satellite_down_is_silent_and_quick(sat, monkeypatch):
    sat.ok = False
    replays = []
    monkeypatch.setattr(tts, "play_audio_blocking", lambda *a: replays.append(a))
    t0 = time.time()
    ok = tts.play_speeches(iter([FakeSpeech("Un."), FakeSpeech("Deux."), FakeSpeech("Trois.")]),
                           threading.Event())
    assert time.time() - t0 < 3
    assert ok is False and replays == [] and len(sat.plays) == 1


def test_speak_device_goes_to_satellite(sat, monkeypatch):
    played = []
    monkeypatch.setattr(tts, "Speech", FakeSpeech)
    monkeypatch.setattr(tts, "_speak_on", lambda *a: pytest.fail("enceinte secondaire utilisée"))
    monkeypatch.setattr(tts, "play_speeches", lambda speeches, stop, *a, **k: played.append(list(speeches)))
    tts.speak("Bonjour.", device="Chambre")
    assert len(played) == 1 and played[0][0].text == "Bonjour."


def test_no_cast_discovery_in_satellite_mode(sat, monkeypatch):
    monkeypatch.setattr(tts, "_discover_cast", lambda name: pytest.fail("découverte Cast lancée"))
    tts._init_output()


# ── POST /play (sonneries de minuteur relayées par l'orchestrateur) ──────────

import json  # noqa: E402
import urllib.error  # noqa: E402
import urllib.request  # noqa: E402
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402

RINGTONE = b"RIFF" + b"\x01" * 3000


def _post(path, body):
    req = urllib.request.Request(f"http://127.0.0.1:{tts.SPEAK_PORT}{path}",
                                 data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


@pytest.fixture
def ringtone_url():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(RINGTONE)))
            self.end_headers()
            self.wfile.write(RINGTONE)

        def log_message(self, *_):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}/ringtones/bip.wav"
    srv.shutdown()


def test_play_endpoint(monkeypatch, ringtone_url):
    got, done = [], threading.Event()
    monkeypatch.setattr(tts, "play_audio_blocking",
                        lambda audio, mime, stop: (got.append((audio, mime)), done.set()))
    assert _post("/play", {"url": ringtone_url}) == 202
    assert done.wait(3)
    assert got == [(RINGTONE, "audio/wav")]


def test_play_endpoint_rejects_missing_url():
    assert _post("/play", {}) == 400
    assert _post("/play", {"url": "file:///etc/passwd"}) == 400


def test_play_endpoint_rejects_foreign_host():
    assert _post("/play", {"url": "http://203.0.113.5/ringtones/x.wav"}) == 400
    assert _post("/play", {"url": "http://169.254.169.254/latest/meta-data"}) == 400


@pytest.fixture
def endless_url():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.end_headers()
            try:
                while True:
                    self.wfile.write(b"\0" * 65536)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def log_message(self, *_):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}/ringtones/sans-fin.wav"
    srv.shutdown()


def test_play_url_stops_past_the_size_limit(monkeypatch, endless_url):
    played = []
    monkeypatch.setattr(tts, "PLAY_MAX_BYTES", 200_000)
    monkeypatch.setattr(tts, "play_audio_blocking", lambda *a: played.append(a))
    t = threading.Thread(target=tts._play_url, args=(endless_url,), daemon=True)
    t.start()
    t.join(3)
    assert not t.is_alive() and played == []


def test_wait_end_does_not_stop_a_newer_stream(sat):
    """Une lecture finie (carillon) ne coupe pas celle qui l'a remplacée (réponse)."""
    sat.states = [True] * 200                  # le Pi lit… la nouvelle
    old = closed_stream(0.2)
    waiter = threading.Thread(target=tts.wait_stream_end, args=(old, threading.Event()))
    waiter.start()
    time.sleep(0.2)
    tts.open_stream(24000)                     # une nouvelle lecture démarre
    waiter.join(1)
    assert not waiter.is_alive()
    assert sat.stops == 0
