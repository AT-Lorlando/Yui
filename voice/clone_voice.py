"""Crée une voix pour Yui à partir d'un enregistrement.

    npm run voice:clone -- enregistrement.m4a ma_voix

Une seule personne, pièce calme, 15 à 30 s de phrases naturelles en français :
le ton et le bruit de fond de l'extrait se retrouvent dans la voix. N'utiliser
que sa propre voix, ou celle d'une personne qui a donné son accord.

Écrit data/shared/voices/<nom>.safetensors (hors git). Ce fichier suffit :
le copier en prod, puis choisir la voix avec POCKET_VOICE=<nom> dans voice/.env
ou le champ « voix » de la page /debug.

Le modèle de clonage est à accès restreint, sur cette machine seulement :
accepter les conditions sur https://huggingface.co/kyutai/pocket-tts puis
`voice/.venv-pocket/bin/hf auth login`.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import wave

from pocket_engine import LANGUAGE, VOICES_DIR, wav_bytes

MIN_S, MAX_S = 8, 30
SAMPLE = ("Bonjour, c'est ma nouvelle voix. La porte est verrouillée, "
          "et ton premier rendez-vous est à neuf heures trente.")


def prepare(src: str, dst: str) -> float:
    """N'importe quel format → WAV mono 24 kHz, silences de début retirés, niveau égalisé, 30 s max."""
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "24000",
         "-af", "silenceremove=start_periods=1:start_threshold=-45dB,loudnorm=I=-20:TP=-2",
         "-ar", "24000", "-t", str(MAX_S), dst],
        check=True,
    )
    with wave.open(dst) as w:
        return w.getnframes() / w.getframerate()


def main() -> int:
    if len(sys.argv) != 3 or not re.fullmatch(r"[\w-]+", sys.argv[2]):
        print("Usage : npm run voice:clone -- <enregistrement> <nom>   (nom : lettres, chiffres, - ou _)")
        return 2
    # npm lance depuis la racine : un chemin relatif part du dossier de l'appel.
    src, name = os.path.join(os.getenv("INIT_CWD", os.getcwd()), sys.argv[1]), sys.argv[2]
    if not os.path.isfile(src):
        print(f"Fichier introuvable : {src}")
        return 1

    with tempfile.TemporaryDirectory() as tmp:
        ref = os.path.join(tmp, "ref.wav")
        try:
            seconds = prepare(src, ref)
        except subprocess.CalledProcessError:
            print("Enregistrement illisible par ffmpeg.")
            return 1
        if seconds < MIN_S:
            print(f"Extrait trop court ({seconds:.0f} s) : il faut au moins {MIN_S} s de parole, 15 à 30 s de préférence.")
            return 1

        import numpy as np
        from pathlib import Path
        from pocket_tts import TTSModel, export_model_state

        model = TTSModel.load_model(language=LANGUAGE)
        if not model.has_voice_cloning:
            print("Accès au modèle de clonage refusé. Accepter les conditions sur\n"
                  "https://huggingface.co/kyutai/pocket-tts puis lancer voice/.venv-pocket/bin/hf auth login")
            return 1
        state = model.get_state_for_audio_prompt(Path(ref), truncate=True)
        os.makedirs(VOICES_DIR, exist_ok=True)
        out = os.path.join(VOICES_DIR, f"{name}.safetensors")
        export_model_state(state, out)

        sample = out.replace(".safetensors", ".wav")
        pcm = np.concatenate([c.clamp(-1, 1).numpy() for c in model.generate_audio_stream(state, SAMPLE)])
        with open(sample, "wb") as f:
            f.write(wav_bytes(pcm * 32767, int(model.sample_rate)))
    print(f"Voix créée : {os.path.relpath(out)}\nExtrait à écouter : {os.path.relpath(sample)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
