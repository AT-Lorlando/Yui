"""Lecteur du Pi : lit une URL de flux WAV vers une commande (aplay en vrai)."""
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import player as pl  # noqa: E402

SHORT = b"RIFF" + bytes(range(256)) * 40
GAP_PART = b"\2" * 10000


class _Source(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.end_headers()
        if self.path.startswith("/short"):
            self.wfile.write(SHORT)
            return
        if self.path.startswith("/gap"):        # pause plus longue que la connexion
            self.wfile.write(GAP_PART)
            self.wfile.flush()
            time.sleep(1.5)
            self.wfile.write(GAP_PART)
            return
        if self.path.startswith("/stall"):      # le serveur ne dit plus rien
            self.wfile.write(b"\1" * 1000)
            self.wfile.flush()
            time.sleep(10)
            return
        try:  # /endless : 16 Ko toutes les 50 ms, sans fin
            while True:
                self.wfile.write(b"\0" * 16384)
                self.wfile.flush()
                time.sleep(0.05)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_):
        pass


@pytest.fixture
def source():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Source)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def copy_cmd(path):
    return [sys.executable, "-c",
            "import sys,shutil; shutil.copyfileobj(sys.stdin.buffer, open(sys.argv[1],'wb'))",
            str(path)]


def wait_idle(player, limit):
    t0 = time.time()
    while player.playing and time.time() - t0 < limit:
        time.sleep(0.02)
    return time.time() - t0


def test_play_pipes_stream_into_command(source, tmp_path):
    out = tmp_path / "out.raw"
    p = pl.Player(copy_cmd(out))
    p.play(f"{source}/short")
    assert p.playing
    assert wait_idle(p, 3) < 3
    assert not p.playing
    assert out.read_bytes() == SHORT


def test_stop_kills_playback(source, tmp_path):
    p = pl.Player(copy_cmd(tmp_path / "out.raw"))
    p.play(f"{source}/endless")
    time.sleep(0.3)
    assert p.playing
    p.stop()
    assert wait_idle(p, 1) < 1
    assert not p.playing


def test_play_replaces_current(source, tmp_path):
    first, second = tmp_path / "a.raw", tmp_path / "b.raw"
    p = pl.Player(copy_cmd(first))
    p.play(f"{source}/endless")
    time.sleep(0.3)
    old = p._proc
    p.cmd = copy_cmd(second)
    p.play(f"{source}/short")
    assert old.poll() is not None          # l'ancien aplay est terminé
    assert wait_idle(p, 3) < 3
    assert second.read_bytes() == SHORT


def test_bad_url_ends_playing(tmp_path):
    p = pl.Player(copy_cmd(tmp_path / "out.raw"))
    p.play("http://127.0.0.1:1/x")
    assert wait_idle(p, 2) < 2
    assert not p.playing


def _req(base, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=3) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_http_routes(source, tmp_path):
    p = pl.Player(copy_cmd(tmp_path / "out.raw"))
    srv = pl.make_server(p, "127.0.0.1", 0)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        assert _req(base, "POST", "/play", {})[0] == 400
        assert _req(base, "POST", "/play", {"url": "file:///etc/passwd"})[0] == 400
        assert _req(base, "POST", "/play", {"url": f"{source}/short"}) == (200, {"ok": True})
        status, body = _req(base, "GET", "/status")
        assert status == 200 and isinstance(body["playing"], bool)
        assert _req(base, "POST", "/stop", {})[0] == 200
        assert _req(base, "POST", "/stop", {})[0] == 200   # au repos aussi
    finally:
        srv.shutdown()


def test_stream_survives_a_gap_longer_than_connect_timeout(source, tmp_path):
    out = tmp_path / "out.raw"
    p = pl.Player(copy_cmd(out), connect_timeout=0.5)
    p.play(f"{source}/gap")
    assert wait_idle(p, 5) < 5
    assert out.read_bytes() == GAP_PART * 2       # rien de perdu après la pause


def test_stop_during_stall_is_fast(source, tmp_path):
    p = pl.Player(copy_cmd(tmp_path / "out.raw"))
    p.play(f"{source}/stall")
    time.sleep(0.4)
    t0 = time.time()
    p.stop()
    assert time.time() - t0 < 0.5
    assert not p.playing


def test_player_plays_on_the_shared_output():
    """La carte est tenue par la sortie partagée (dmix) : jouer en direct échoue."""
    cmd = pl.aplay_cmd(pl.DEFAULT_DEVICE, "200000")
    assert cmd[cmd.index("-D") + 1] == "yui_out"
    assert "--buffer-time=200000" in cmd and cmd[-1] == "-"
