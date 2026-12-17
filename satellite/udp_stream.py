"""Micro du salon -> serveur Yui (UDP :5002, PCM s16le 16 kHz mono).

arecord lit la ReSpeaker XVF3800 en brut, au rythme de la carte ; on ne garde
que le canal 0 (sortie traitée pour la reconnaissance — le canal 1 est muet)
et on l'envoie par trames de 20 ms.

La capture USB de la XVF3800 ne tient le temps réel que si sa sortie lit en
même temps : au repos, elle livre ~8× trop d'échantillons et le serveur reçoit
un son haché où le mot de réveil ne passe plus. On garde donc un flux de
silence ouvert sur la sortie partagée `yui_out` (dmix, cf asound.conf), par-
dessus lequel le lecteur de Yui joue.
"""
import array
import os
import socket
import subprocess
import time

DEVICE = os.getenv("MIC_DEVICE", "hw:1,0")
RATE = 16000
CHANNELS = 2
CHANNEL = int(os.getenv("MIC_CHANNEL", "0"))
FRAME_SAMPLES = 320                       # 20 ms @ 16 kHz
KEEPALIVE_DEVICE = os.getenv("MIC_KEEPALIVE_DEVICE", "yui_out")
TARGET = (os.getenv("MIC_TARGET_HOST", "10.0.0.101"), int(os.getenv("MIC_TARGET_PORT", "5002")))


def arecord_cmd(device: str, rate: int, channels: int) -> list[str]:
    return ["arecord", "-q", "-D", device, "-f", "S16_LE", "-r", str(rate),
            "-c", str(channels), "-t", "raw"]


def keepalive_cmd(device: str, rate: int, channels: int) -> list[str]:
    return ["aplay", "-q", "-D", device, "-f", "S16_LE", "-r", str(rate),
            "-c", str(channels), "-t", "raw", "/dev/zero"]


def pick_channel(data: bytes, channels: int, channel: int) -> bytes:
    return array.array("h", data)[channel::channels].tobytes()


def stream(src, sock, target, frame_samples: int, channels: int, channel: int) -> None:
    """Envoie une trame par datagramme jusqu'à la fin de `src`."""
    size = frame_samples * channels * 2
    while True:
        data = src.read(size)
        if len(data) < size:
            return
        sock.sendto(pick_channel(data, channels, channel), target)


def main() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    while True:
        print(f"Micro {DEVICE} canal {CHANNEL} -> udp://{TARGET[0]}:{TARGET[1]} (16 kHz)", flush=True)
        keep = subprocess.Popen(keepalive_cmd(KEEPALIVE_DEVICE, RATE, CHANNELS))
        time.sleep(0.5)                   # la sortie tourne avant d'ouvrir le micro
        proc = subprocess.Popen(arecord_cmd(DEVICE, RATE, CHANNELS), stdout=subprocess.PIPE)
        try:
            stream(proc.stdout, sock, TARGET, FRAME_SAMPLES, CHANNELS, CHANNEL)
        finally:
            for p in (proc, keep):
                p.kill()
                p.wait()
        print("Capture arrêtée, reprise dans 2 s", flush=True)
        time.sleep(2)


if __name__ == "__main__":
    main()
