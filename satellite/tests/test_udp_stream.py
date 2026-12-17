import array
import io
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import udp_stream as us  # noqa: E402


class FakeSock:
    def __init__(self):
        self.sent = []

    def sendto(self, data, target):
        self.sent.append((bytes(data), target))


def stereo(left, right):
    a = array.array("h")
    for l, r in zip(left, right):
        a.extend((l, r))
    return a.tobytes()


def test_pick_channel_keeps_only_the_mic_channel():
    data = stereo([1, 2, 3], [100, 200, 300])
    assert array.array("h", us.pick_channel(data, channels=2, channel=0)).tolist() == [1, 2, 3]


def test_stream_sends_one_datagram_per_frame_in_real_time_size():
    left = list(range(1, 3 * 320 + 1))
    data = stereo(left, [0] * len(left)) + b"\1\2\3"      # 3 trames + un reste
    sock = FakeSock()
    us.stream(io.BytesIO(data), sock, ("10.0.0.101", 5002), frame_samples=320,
              channels=2, channel=0)
    assert len(sock.sent) == 3
    assert all(len(d) == 320 * 2 and t == ("10.0.0.101", 5002) for d, t in sock.sent)
    got = array.array("h", b"".join(d for d, _ in sock.sent)).tolist()
    assert got == left                                       # ni doublon ni perte


def test_arecord_reads_the_card_raw_at_16k_stereo():
    cmd = us.arecord_cmd("hw:1,0", 16000, 2)
    assert cmd[0] == "arecord"
    for a, b in (("-D", "hw:1,0"), ("-f", "S16_LE"), ("-r", "16000"), ("-c", "2"), ("-t", "raw")):
        assert cmd[cmd.index(a) + 1] == b


def test_keepalive_plays_silence_on_the_shared_output():
    """Sans lecture en cours, la capture de la XVF3800 part ~8× trop vite."""
    cmd = us.keepalive_cmd("yui_out", 16000, 2)
    assert cmd[0] == "aplay" and cmd[-1] == "/dev/zero"
    for a, b in (("-D", "yui_out"), ("-f", "S16_LE"), ("-r", "16000"), ("-c", "2"), ("-t", "raw")):
        assert cmd[cmd.index(a) + 1] == b
