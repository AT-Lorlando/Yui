"""Lecteur du satellite (Pi du salon) : joue la voix de Yui sur le ReSpeaker.

Le serveur vocal lui envoie l'URL de son flux WAV (`/stream.wav`, le même que
celui que lisait la Home Max) ; le lecteur la lit et la passe à `aplay`.
Une seule lecture à la fois : une nouvelle demande coupe la précédente.

  POST /play {"url": "http://…"}  → 200 {"ok": true}  (400 si url absente)
  POST /stop                      → 200
  GET  /status                    → 200 {"playing": bool}

Bibliothèque standard uniquement (Pi Zero 2 W, 416 Mo de RAM).
Env : PLAYER_PORT (8771), PLAYER_DEVICE (yui_out, la sortie partagée de
asound.conf — la carte est tenue en permanence par le silence du micro),
PLAYER_BUFFER_US (200000).
"""
import http.client
import json
import logging
import os
import socket
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

log = logging.getLogger("player")

CHUNK = 4096


class Player:
    """`connect_timeout` : connexion au serveur ; `read_timeout` : silence
    toléré dans le flux — le serveur vocal attend jusqu'à 30 s le morceau
    suivant (moteur TTS lent), le Cast le tolérait aussi."""

    def __init__(self, cmd: list[str], connect_timeout: float = 5.0,
                 read_timeout: float = 35.0):
        self.cmd = cmd
        self.connect_timeout = connect_timeout
        self.read_timeout = read_timeout
        self._lock = threading.Lock()
        self._gen = 0                 # numéro de la lecture en cours
        self._playing = False
        self._proc: subprocess.Popen | None = None
        self._conn: http.client.HTTPConnection | None = None

    @property
    def playing(self) -> bool:
        return self._playing

    def play(self, url: str) -> None:
        with self._lock:
            self._halt()
            self._gen += 1
            gen = self._gen
            proc = subprocess.Popen(
                self.cmd, stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self._proc = proc
            self._playing = True
        threading.Thread(target=self._run, args=(gen, url, proc), daemon=True).start()

    def stop(self) -> None:
        with self._lock:
            self._halt()
            self._gen += 1
            self._playing = False

    def _halt(self) -> None:
        """Coupe la lecture en cours (appelé sous verrou). `shutdown` débloque
        tout de suite une lecture en attente — fermer la réponse attendrait
        qu'elle rende la main (jusqu'à `read_timeout`)."""
        conn, proc = self._conn, self._proc
        self._conn = self._proc = None
        if proc is not None and proc.poll() is None:
            proc.kill()
            proc.wait()
        if conn is not None and conn.sock is not None:
            try:
                conn.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _open(self, url: str) -> tuple[http.client.HTTPConnection, http.client.HTTPResponse]:
        u = urlsplit(url)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        conn = cls(u.hostname, u.port, timeout=self.connect_timeout)
        conn.connect()
        conn.sock.settimeout(self.read_timeout)
        conn.request("GET", (u.path or "/") + (f"?{u.query}" if u.query else ""))
        resp = conn.getresponse()
        if resp.status != 200:
            conn.close()
            raise OSError(f"HTTP {resp.status}")
        return conn, resp

    def _run(self, gen: int, url: str, proc: subprocess.Popen) -> None:
        conn = None
        try:
            conn, resp = self._open(url)
            with self._lock:
                if gen != self._gen:
                    conn.close()
                    return
                self._conn = conn
            while True:
                chunk = resp.read(CHUNK)
                if not chunk:
                    break
                proc.stdin.write(chunk)
            proc.stdin.close()
            proc.wait()
        except Exception as e:                      # URL morte, coupure, stop
            if gen == self._gen:
                log.warning(f"lecture interrompue : {e}")
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        finally:
            if conn is not None:
                conn.close()
            with self._lock:
                if gen == self._gen:
                    self._playing = False
                    self._conn = self._proc = None


def make_server(player: Player, host: str, port: int) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def _reply(self, status: int, payload: dict) -> None:
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _body(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            try:
                data = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                return {}
            return data if isinstance(data, dict) else {}

        def do_GET(self):
            if self.path.split("?")[0] == "/status":
                return self._reply(200, {"playing": player.playing})
            self._reply(404, {"error": "not found"})

        def do_POST(self):
            path = self.path.split("?")[0]
            body = self._body()
            if path == "/play":
                url = body.get("url")
                if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                    return self._reply(400, {"error": "url http(s) attendue"})
                log.info(f"play {url}")
                player.play(url)
                return self._reply(200, {"ok": True})
            if path == "/stop":
                player.stop()
                return self._reply(200, {"ok": True})
            self._reply(404, {"error": "not found"})

        def log_message(self, *_):
            pass

    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    return srv


DEFAULT_DEVICE = "yui_out"


def aplay_cmd(device: str, buffer_us: str) -> list[str]:
    return ["aplay", "-q", "-D", device, f"--buffer-time={buffer_us}", "-"]


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    port = int(os.getenv("PLAYER_PORT", "8771"))
    device = os.getenv("PLAYER_DEVICE", DEFAULT_DEVICE)
    buffer_us = os.getenv("PLAYER_BUFFER_US", "200000")
    cmd = aplay_cmd(device, buffer_us)
    log.info(f"Lecteur prêt sur :{port} → {' '.join(cmd)}")
    make_server(Player(cmd), "0.0.0.0", port).serve_forever()
