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

    catalogue = ("estelle", "alba")

    def stream(self, text, voice, stop=None):
        self.calls.append((text, voice))
        if self.error:
            raise self.error
        for i in range(self.chunks):
            if stop is not None and stop.is_set():
                self.stopped.set()
                return
            time.sleep(self.delay)
            yield np.full(1920, 1000 + i, dtype=np.int16)


class FakeCloner:
    """Remplace le sous-processus de clonage : écrit le fichier de voix, ou échoue."""

    def __init__(self, store):
        self.store, self.result, self.calls, self.delay = store, None, [], 0.0

    def __call__(self, audio_path, name):
        self.calls.append((open(audio_path, "rb").read(), name))
        time.sleep(self.delay)
        if self.result:
            return self.result
        open(os.path.join(self.store.directory, f"{name}.safetensors"), "wb").write(b"x")
        return {"ok": True, "voice": name, "seconds": 21.5}


@pytest.fixture
def engine(tmp_path):
    synth = FakeSynth()
    store = pe.VoiceStore(str(tmp_path), "estelle", synth.catalogue)
    cloner = FakeCloner(store)
    srv = pe.make_server(synth, "127.0.0.1", 0, store=store, cloner=cloner)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    synth.store, synth.cloner = store, cloner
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
    assert synth.calls[0] == ("Il est neuf heures trente.", "estelle")   # nom XTTS → voix choisie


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


def test_health(engine):
    _, url = engine
    assert urllib.request.urlopen(url + "/health", timeout=5).status == 200


def call(url, method="GET", body=None, raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(url, data=data, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            payload = r.read()
            return r.status, (json.loads(payload) if r.headers["Content-Type"] == "application/json" else payload)
    except urllib.error.HTTPError as e:
        payload = e.read()
        return e.code, (json.loads(payload) if payload.startswith(b"{") else payload)


def test_voices_list_choose_and_delete(engine):
    synth, url = engine
    assert call(url + "/voices") == (200, {"current": "estelle", "default": "estelle", "cloned": []})

    st, body = call(url + "/voices/ma_voix", "POST", raw=b"webm-bytes")
    assert (st, body) == (201, {"voice": "ma_voix", "seconds": 21.5})
    assert synth.cloner.calls == [(b"webm-bytes", "ma_voix")]
    assert call(url + "/voices")[1]["cloned"] == ["ma_voix"]

    assert call(url + "/voices/current", "PUT", {"voice": "ma_voix"}) == (200, {"current": "ma_voix"})
    post(url, {"text": "Bonjour", "speaker": "Lilya Stainthorpe"})
    assert synth.calls[-1][1].endswith("ma_voix.safetensors")      # toutes les voix suivent le choix
    assert call(url + "/voices/current", "PUT", {"voice": "inconnue"})[0] == 404
    assert call(url + "/voices/current", "PUT", {"voice": "alba"}) == (200, {"current": "alba"})
    assert call(url + "/voices/current", "PUT", {"voice": "ma_voix"})[0] == 200

    assert call(url + "/voices/ma_voix", "DELETE")[0] == 204
    assert call(url + "/voices") == (200, {"current": "estelle", "default": "estelle", "cloned": []})
    assert call(url + "/voices/ma_voix", "DELETE")[0] == 404
    assert call(url + "/voices/estelle", "DELETE")[0] == 404           # le catalogue ne se supprime pas


def test_choice_survives_a_restart(tmp_path):
    store = pe.VoiceStore(str(tmp_path), "estelle", ("estelle",))
    (tmp_path / "ma_voix.safetensors").write_bytes(b"x")
    store.set_current("ma_voix")
    again = pe.VoiceStore(str(tmp_path), "estelle", ("estelle",))
    assert again.current() == "ma_voix"
    (tmp_path / "ma_voix.safetensors").unlink()                       # fichier retiré à la main
    assert again.current() == "estelle"


def test_sample_in_each_voice(engine):
    synth, url = engine
    st, wav = call(url + "/voices/estelle/sample")
    assert st == 200 and wav[:4] == b"RIFF"
    assert synth.calls[-1] == (pe.to_spoken(pe.SAMPLE), "estelle")
    assert call(url + "/voices/inconnue/sample")[0] == 404


def test_clone_errors(engine):
    synth, url = engine
    assert call(url + "/voices/../x", "POST", raw=b"a")[0] in (400, 404)
    assert call(url + "/voices/" + "a" * 41, "POST", raw=b"a")[0] == 400
    assert call(url + "/voices/ok", "POST", raw=b"")[0] == 400
    for code, status in (("too_short", 422), ("unreadable", 422), ("no_access", 403), ("crash", 500)):
        synth.cloner.result = {"ok": False, "code": code, "message": "m"}
        assert call(url + "/voices/ok", "POST", raw=b"a") == (status, {"error": "m", "code": code})
    assert call(url + "/voices")[1]["cloned"] == []


def test_one_clone_at_a_time_and_speech_goes_on(engine):
    synth, url = engine
    synth.cloner.delay = 1.0
    first = threading.Thread(target=call, args=(url + "/voices/a", "POST"), kwargs={"raw": b"a"})
    first.start()
    time.sleep(0.2)
    assert call(url + "/voices/b", "POST", raw=b"b")[0] == 409
    t = time.time()
    assert post(url, {"text": "Bonjour"}).status == 200                # Yui parle pendant la création
    assert time.time() - t < 0.5
    first.join()


def test_sentences_keep_their_order():
    lock, order = pe.FifoLock(), []

    def take(i):
        with lock:
            order.append(i)
            time.sleep(0.01)

    with lock:
        threads = []
        for i in range(8):
            threads.append(threading.Thread(target=take, args=(i,)))
            threads[-1].start()
            time.sleep(0.02)
    for th in threads:
        th.join()
    assert order == list(range(8))


def test_pick_voice(tmp_path):
    (tmp_path / "ma_voix.safetensors").write_bytes(b"x")
    catalogue = ("estelle", "alba")
    pick = lambda s=None, w=None: pe.pick_voice(s, w, "estelle", catalogue, str(tmp_path))
    assert pick() == "estelle"
    assert pick("alba") == "alba"
    assert pick("ma_voix") == str(tmp_path / "ma_voix.safetensors")
    assert pick("Ana Florence") == "estelle"                # nom de voix XTTS → défaut
    assert pick("../ma_voix") == "estelle"                   # jamais hors du dossier
    voice_file = str(tmp_path / "ma_voix.safetensors")
    assert pick("alba", voice_file) == voice_file           # un fichier de voix prime
    assert pick("alba", "/x/ref.wav") == "alba"             # un extrait brut demanderait le clonage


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
