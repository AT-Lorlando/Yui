"""Crée une voix pour Yui à partir d'un enregistrement.

    npm run voice:clone -- enregistrement.m4a ma_voix

Le plus simple est la page Voix du Studio, qui enregistre et appelle ce script
par le moteur de voix (`--json` : une ligne JSON de résultat sur stdout).

Une seule personne, pièce calme, 15 à 30 s de phrases naturelles en français :
le ton et le bruit de fond de l'extrait se retrouvent dans la voix. N'utiliser
que sa propre voix, ou celle d'une personne qui a donné son accord.

Écrit data/shared/voices/<nom>.safetensors (hors git). Ce fichier suffit : la
synthèse n'a plus besoin du modèle de clonage.

Le modèle de clonage est à accès restreint : accepter les conditions sur
https://huggingface.co/kyutai/pocket-tts avec un compte Hugging Face, puis
donner son jeton au processus (HF_TOKEN_PATH dans voice/.env, ou
`voice/.venv-pocket/bin/hf auth login`).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import wave

from pocket_engine import LANGUAGE, SAMPLE, VOICES_DIR, valid_name, wav_bytes
from speech_text import to_spoken

MIN_S, MAX_S = 8, 30
NO_ACCESS = ("Hugging Face refuse l'accès au modèle de clonage : accepter les conditions sur "
             "https://huggingface.co/kyutai/pocket-tts, puis donner le jeton au moteur de voix "
             "(HF_TOKEN_PATH dans voice/.env).")


class CloneError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


def prepare(src: str, dst: str) -> float:
    """N'importe quel format → WAV mono 24 kHz, silences de début retirés, niveau égalisé, 30 s max."""
    try:
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "24000",
             "-af", "silenceremove=start_periods=1:start_threshold=-45dB,loudnorm=I=-20:TP=-2",
             "-ar", "24000", "-t", str(MAX_S), dst],
            check=True, capture_output=True,
        )
        with wave.open(dst) as w:
            return w.getnframes() / w.getframerate()
    except (subprocess.CalledProcessError, wave.Error, EOFError):
        raise CloneError("unreadable", "Enregistrement illisible : format audio non reconnu.") from None


def clone(src: str, name: str, voices_dir: str = VOICES_DIR) -> dict:
    """Crée <voices_dir>/<name>.safetensors (+ <name>.wav, extrait à écouter)."""
    if not valid_name(name):
        raise CloneError("bad_name", "Nom de voix : 1 à 40 lettres sans accent, chiffres, - ou _")
    if not os.path.isfile(src):
        raise CloneError("unreadable", f"Fichier introuvable : {src}")
    with tempfile.TemporaryDirectory() as tmp:
        ref = os.path.join(tmp, "ref.wav")
        seconds = prepare(src, ref)
        if seconds < MIN_S:
            raise CloneError("too_short", f"Enregistrement trop court ({seconds:.0f} s de parole) : "
                                          f"il en faut au moins {MIN_S}, 15 à 30 de préférence.")

        import numpy as np
        from pathlib import Path
        from pocket_tts import TTSModel, export_model_state

        model = TTSModel.load_model(language=LANGUAGE)
        if not model.has_voice_cloning:
            raise CloneError("no_access", NO_ACCESS)
        state = model.get_state_for_audio_prompt(Path(ref), truncate=True)
        os.makedirs(voices_dir, exist_ok=True)
        out = os.path.join(voices_dir, f"{name}.safetensors")
        export_model_state(state, out + ".tmp")
        os.replace(out + ".tmp", out)                    # jamais de voix à moitié écrite

        pcm = np.concatenate([c.clamp(-1, 1).numpy() for c in model.generate_audio_stream(state, to_spoken(SAMPLE))])
        with open(os.path.join(voices_dir, f"{name}.wav"), "wb") as f:
            f.write(wav_bytes(pcm * 32767, int(model.sample_rate)))
    return {"voice": name, "seconds": round(seconds, 1), "path": out}


def main(argv: list[str]) -> int:
    as_json = "--json" in argv
    args = [a for a in argv if a != "--json"]
    if len(args) != 2:
        print("Usage : npm run voice:clone -- <enregistrement> <nom>   (nom : lettres, chiffres, - ou _)")
        return 2
    # npm lance depuis la racine : un chemin relatif part du dossier de l'appel.
    src = os.path.join(os.getenv("INIT_CWD", os.getcwd()), args[0])
    try:
        result = clone(src, args[1], os.getenv("POCKET_VOICES_DIR", VOICES_DIR))
    except CloneError as e:
        print(json.dumps({"ok": False, "code": e.code, "message": e.message}) if as_json else e.message)
        return 1
    if as_json:
        print(json.dumps({"ok": True, "voice": result["voice"], "seconds": result["seconds"]}))
    else:
        print(f"Voix créée : {os.path.relpath(result['path'])}\n"
              f"Extrait à écouter : {os.path.relpath(result['path'][:-len('.safetensors')] + '.wav')}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
