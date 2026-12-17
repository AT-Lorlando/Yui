"""Client du lecteur du satellite (satellite/player.py sur le Pi)."""
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from satellite_client import Satellite  # noqa: E402


class FakePlayer:
    def __init__(self):
        self.requests: list[tuple[str, str, dict]] = []
        self.states = [True, False]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def _reply(self, payload):
                body = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                fake.requests.append(("GET", self.path, {}))
                self._reply({"playing": fake.states.pop(0) if fake.states else False})

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                fake.requests.append(("POST", self.path, json.loads(self.rfile.read(n) or b"{}")))
                self._reply({"ok": True})

            def log_message(self, *_):
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/"


@pytest.fixture
def fake():
    f = FakePlayer()
    yield f
    f.srv.shutdown()


def test_play_posts_url(fake):
    assert Satellite(fake.url).play("http://x/stream.wav") is True
    assert fake.requests == [("POST", "/play", {"url": "http://x/stream.wav"})]


def test_play_false_when_down():
    t0 = time.time()
    assert Satellite("http://127.0.0.1:1").play("http://x/stream.wav") is False
    assert time.time() - t0 < 2.5


def test_playing_reads_status(fake):
    sat = Satellite(fake.url)
    assert sat.playing() is True
    assert sat.playing() is False
    fake.srv.shutdown()
    fake.srv.server_close()
    assert sat.playing() is None


def test_stop_never_raises(fake):
    Satellite(fake.url).stop()
    assert fake.requests[-1][:2] == ("POST", "/stop")
    Satellite("http://127.0.0.1:1").stop()   # injoignable : aucune exception


def test_output_settings_defaults(monkeypatch):
    import importlib
    import config
    try:
        monkeypatch.delenv("VOICE_OUTPUT", raising=False)
        monkeypatch.delenv("SATELLITE_URL", raising=False)
        importlib.reload(config)
        assert (config.VOICE_OUTPUT, config.SATELLITE_URL) == ("cast", "")
        monkeypatch.setenv("VOICE_OUTPUT", " Satellite ")
        monkeypatch.setenv("SATELLITE_URL", "http://10.0.30.183:8771/")
        importlib.reload(config)
        assert (config.VOICE_OUTPUT, config.SATELLITE_URL) == ("satellite", "http://10.0.30.183:8771")
        monkeypatch.setenv("VOICE_OUTPUT", "")
        importlib.reload(config)
        assert config.VOICE_OUTPUT == "cast"
    finally:
        monkeypatch.undo()
        importlib.reload(config)
