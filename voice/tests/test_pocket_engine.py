"""Serveur Pocket TTS sans le modèle : contrat HTTP, choix de la voix, abandon."""
import io, json, os, sys, threading, time, urllib.error, urllib.request, wave
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import numpy as np
import pytest

import pocket_engine as pe


class FakeSynth:
    rate = 24000

    def __init__(self):
        self.calls, self.stopped, self.error = [], threading.Event(), None
        self.chunks, self.delay = 3, 0.0

    def voices(self):
        return ["estelle"]

    def stream(self, text, speaker=None, speaker_wav=None, stop=None):
        self.calls.append((text, speaker, speaker_wav))
        if self.error:
            raise self.error
        for i in range(self.chunks):
            if stop is not None and stop.is_set():
                self.stopped.set()
                return
            time.sleep(self.delay)
            yield np.full(1920, 1000 + i, dtype=np.int16)


@pytest.fixture
def engine():
    synth = FakeSynth()
    srv = pe.make_server(synth, "127.0.0.1", 0)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield synth, f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def post(url, body):
    req = urllib.request.Request(url + "/tts", data=json.dumps(body).encode(), method="POST")
    return urllib.request.urlopen(req, timeout=5)


def test_full_wav(engine):
    synth, url = engine
    r = post(url, {"text": "Il est 9 h 30.", "speaker": "Ana Florence"})
    assert r.headers["Content-Type"] == "audio/wav"
    w = wave.open(io.BytesIO(r.read()))
    assert (w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()) == (24000, 1, 2, 5760)
    assert synth.calls[0][0] == "Il est neuf heures trente."


def test_stream_pcm(engine):
    _, url = engine
    r = post(url, {"text": "Bonjour", "stream": True})
    assert r.headers["Content-Type"] == "audio/pcm" and r.headers["X-Sample-Rate"] == "24000"
    pcm = np.frombuffer(r.read(), dtype="<i2")
    assert len(pcm) == 5760 and pcm[0] == 1000 and pcm[-1] == 1002


def test_first_chunk_is_sent_before_the_end(engine):
    synth, url = engine
    synth.chunks, synth.delay = 10, 0.1
    t = time.time()
    r = post(url, {"text": "Bonjour", "stream": True})
    assert len(r.read(3840)) == 3840
    assert time.time() - t < 0.5


def test_client_gone_stops_generation(engine):
    synth, url = engine
    synth.chunks, synth.delay = 400, 0.01
    r = post(url, {"text": "Bonjour", "stream": True})
    r.read(3840)
    r.close()
    assert synth.stopped.wait(3)
    assert post(url, {"text": "Encore"}).status == 200      # le serveur est de nouveau libre


def test_errors(engine):
    synth, url = engine
    for body, code in (({"text": "👍"}, 422), ({"text": ""}, 422)):
        with pytest.raises(urllib.error.HTTPError) as e:
            post(url, body)
        assert e.value.code == code
    req = urllib.request.Request(url + "/tts", data=b"nope", method="POST")
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(req, timeout=5)
    assert e.value.code == 400
    synth.error = RuntimeError("boom")
    for stream in (False, True):
        with pytest.raises(urllib.error.HTTPError) as e:
            post(url, {"text": "Bonjour", "stream": stream})
        assert e.value.code == 500


def test_health_and_speakers(engine):
    _, url = engine
    assert urllib.request.urlopen(url + "/health", timeout=5).status == 200
    assert json.loads(urllib.request.urlopen(url + "/speakers", timeout=5).read()) == ["estelle"]


def test_pick_voice(tmp_path):
    (tmp_path / "ma_voix.safetensors").write_bytes(b"x")
    catalogue = ("estelle", "alba")
    pick = lambda s=None, w=None: pe.pick_voice(s, w, "estelle", catalogue, str(tmp_path))
    assert pick() == "estelle"
    assert pick("alba") == "alba"
    assert pick("ma_voix") == str(tmp_path / "ma_voix.safetensors")
    assert pick("Ana Florence") == "estelle"                # nom de voix XTTS → défaut
    assert pick("../ma_voix") == "estelle"                   # jamais hors du dossier
    assert pick("alba", "/x/ref.wav") == "/x/ref.wav"       # un fichier prime


def test_atempo_changes_duration():
    tone = (np.sin(np.arange(48000) * 0.05) * 8000).astype(np.int16)
    chunks = [tone[i : i + 1920] for i in range(0, len(tone), 1920)]
    n = sum(len(c) for c in pe.change_speed(iter(chunks), 24000, 1.25))
    assert abs(n - 48000 / 1.25) < 2400
    assert sum(len(c) for c in pe.change_speed(iter(chunks), 24000, 1.0)) == 48000


def test_leading_silence_is_trimmed():
    quiet, loud = np.full(1920, 50, np.int16), np.full(1920, 5000, np.int16)
    onset = np.concatenate([quiet[:960], loud[:960]])
    out = np.concatenate(list(pe.trim_lead(iter([quiet, quiet, onset, loud]), 24000)))
    assert len(out) == 960 + 960 + 1920                     # 40 ms gardées avant l'attaque, jamais la voix rognée
    late = np.concatenate([quiet[:100], loud[:1820]])       # attaque en début de morceau : marge prise avant
    out = np.concatenate(list(pe.trim_lead(iter([quiet, late]), 24000)))
    assert len(out) == 960 + 1820 and abs(out[960]) == 5000
    assert sum(len(c) for c in pe.trim_lead(iter([quiet, quiet]), 24000)) == 0
