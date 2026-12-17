"""Erreurs du script de clonage, sans le modèle (elles tombent avant de le charger)."""
import json, os, subprocess, sys
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import numpy as np
import pytest

import clone_voice as cv
import pocket_engine as pe


def tone(path, seconds):
    t = np.arange(int(24000 * seconds)) / 24000
    open(path, "wb").write(pe.wav_bytes((np.sin(2 * np.pi * 220 * t) * 8000).astype(np.int16), 24000))


@pytest.mark.parametrize("name", ["", "a b", "é", "../x", "current", "a" * 41])
def test_bad_names(tmp_path, name):
    tone(tmp_path / "a.wav", 10)
    with pytest.raises(cv.CloneError) as e:
        cv.clone(str(tmp_path / "a.wav"), name, str(tmp_path))
    assert e.value.code == "bad_name"


def test_too_short_and_unreadable(tmp_path):
    tone(tmp_path / "court.wav", 3)
    (tmp_path / "faux.webm").write_bytes(b"pas du son")
    for src, code in (("court.wav", "too_short"), ("faux.webm", "unreadable"), ("absent.wav", "unreadable")):
        with pytest.raises(cv.CloneError) as e:
            cv.clone(str(tmp_path / src), "ok", str(tmp_path))
        assert e.value.code == code
    assert not list(tmp_path.glob("*.safetensors"))


def test_json_mode_for_the_engine(tmp_path):
    tone(tmp_path / "court.wav", 3)
    out = subprocess.run([sys.executable, cv.__file__, "--json", str(tmp_path / "court.wav"), "ok"],
                         capture_output=True, text=True, env={**os.environ, "POCKET_VOICES_DIR": str(tmp_path)})
    assert out.returncode == 1
    result = json.loads(out.stdout.strip().splitlines()[-1])
    assert result["ok"] is False and result["code"] == "too_short"
