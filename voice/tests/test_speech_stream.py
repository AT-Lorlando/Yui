"""Lecture au fil de l'eau : Speech (client du moteur) et play_speeches."""
import os, sys, threading, time
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
os.environ.setdefault("TTS_PORT", "18971")
os.environ.setdefault("SPEAK_PORT", "18972")
os.environ.setdefault("TTS_SPEAKER", "__aucune_enceinte__")

import numpy as np
import pytest

import pocket_engine as pe
import tts


class FakeSynth:
    rate = 24000

    def __init__(self):
        self.texts, self.stopped, self.error = [], threading.Event(), None
        self.chunks, self.delay = 4, 0.0

    catalogue = ("estelle",)

    def stream(self, text, voice, stop=None):
        self.texts.append(text)
        if self.error:
            raise self.error
        for i in range(self.chunks):
            if stop is not None and stop.is_set():
                self.stopped.set()
                return
            time.sleep(self.delay)
            yield np.full(1920, 1000 + i, dtype=np.int16)


class Cast:
    """Enceinte factice : note ce qui se passe sans rien jouer."""

    def __init__(self, ok=True, start_delay=0.0):
        self.ok, self.start_delay = ok, start_delay
        self.started, self.ended, self.one_shot = [], [], []


@pytest.fixture
def rig(monkeypatch, tmp_path):
    synth, cast = FakeSynth(), Cast()
    srv = pe.make_server(synth, "127.0.0.1", 0, store=pe.VoiceStore(str(tmp_path), "estelle", synth.catalogue))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    monkeypatch.setattr(tts, "XTTS_SERVER_URL", f"http://127.0.0.1:{srv.server_address[1]}/tts")

    def start(url, c=None):
        time.sleep(cast.start_delay)
        cast.started.append((time.time(), tts._current_stream.pushed_s))
        return cast.ok

    monkeypatch.setattr(tts, "start_stream_cast", start)
    monkeypatch.setattr(tts, "wait_stream_end", lambda s, stop, c=None: cast.ended.append(s))
    monkeypatch.setattr(tts, "play_audio_blocking", lambda a, m, stop: cast.one_shot.append(a))
    yield synth, cast
    srv.shutdown()


def test_speech_chunks_then_full_wav(rig):
    sp = tts.Speech("Bonjour")
    assert sum(len(c) for c in sp.chunks()) == 4 * 1920
    assert sp.rate == 24000
    pcm, rate = tts.wav_to_pcm(sp.wav())                     # relisible après coup (repli)
    assert len(pcm) == 4 * 1920 and rate == 24000


def test_speech_accepts_an_engine_that_does_not_stream(rig, monkeypatch):
    """XTTS ignore `stream` et rend un WAV entier : même résultat, en un bloc."""
    class Resp:
        status_code = 200
        headers = {"Content-Type": "audio/wav"}
        content = pe.wav_bytes(np.ones(2400, np.int16), 22050)
        def raise_for_status(self): pass
        def close(self): pass
    monkeypatch.setattr(tts.requests, "post", lambda *a, **k: Resp())
    sp = tts.Speech("Bonjour")
    assert [len(c) for c in sp.chunks()] == [2400] and sp.rate == 22050


def test_playback_starts_before_the_sentence_is_finished(rig):
    synth, cast = rig
    synth.chunks, synth.delay = 20, 0.05
    tts.play_speeches(iter([tts.Speech("Une longue phrase.")]), threading.Event())
    assert cast.started[0][1] < 0.5                          # lancée avec une fraction des 1,6 s
    assert abs(cast.ended[0].pushed_s - 1.6) < 0.01 and cast.ended[0].closed


def test_sentences_in_order_with_a_gap(rig):
    synth, cast = rig
    tts.play_speeches(iter([tts.Speech("Un."), tts.Speech("Deux.")]), threading.Event())
    assert synth.texts == ["Un.", "Deux."]
    assert len(cast.started) == 1
    assert abs(cast.ended[0].pushed_s - (2 * 0.32 + tts.TTS_GAP_MS / 1000)) < 0.01


def test_audio_keeps_flowing_while_the_speaker_connects(rig):
    _, cast = rig
    cast.start_delay = 0.4
    tts.play_speeches(iter([tts.Speech("Bonjour.")]), threading.Event())
    assert cast.started[0][1] > 0.3                          # tout était poussé pendant la connexion


def test_failed_cast_replays_every_sentence(rig):
    _, cast = rig
    cast.ok, cast.start_delay = False, 0.2
    ok = tts.play_speeches(iter([tts.Speech("Un."), tts.Speech("Deux.")]), threading.Event())
    assert ok is False and len(cast.one_shot) == 2 and not cast.ended
    cast.one_shot.clear()
    assert tts.play_speeches(iter([tts.Speech("Un.")]), threading.Event(), fallback=False) is False
    assert cast.one_shot == []


def test_broken_sentence_is_skipped(rig):
    synth, cast = rig
    synth.error = RuntimeError("boom")
    bad = tts.Speech("Cassée.")
    assert list(bad.chunks()) == []
    synth.error = None
    tts.play_speeches(iter([bad, tts.Speech("Bonne.")]), threading.Event())
    assert abs(cast.ended[0].pushed_s - 0.32) < 0.01         # ni son ni blanc pour la phrase cassée


def test_barge_in_stops_the_engine(rig):
    synth, cast = rig
    synth.chunks, synth.delay = 400, 0.01
    stop = threading.Event()
    threading.Timer(0.3, stop.set).start()
    t = time.time()
    tts.play_speeches(iter([tts.Speech("Très long.")]), stop)
    assert time.time() - t < 1.0 and cast.ended[0].closed
    assert synth.stopped.wait(2)


def test_nothing_to_say_is_silent_not_an_error(rig, caplog):
    sp = tts.Speech("👍")
    assert list(sp.chunks()) == []
    assert not [r for r in caplog.records if r.levelname == "ERROR"]
