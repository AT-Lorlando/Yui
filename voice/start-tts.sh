#!/usr/bin/env bash
# Charge voice/.env (env.sh, sans évaluation shell) puis lance le moteur de voix.
#   TTS_ENGINE=pocket (défaut) : Pocket TTS, processeur, voice/.venv-pocket
#   TTS_ENGINE=xtts            : XTTS v2, GPU, voice/.venv-xtts (secours)
# Même contrat HTTP et même port : changer de moteur = changer la variable et redémarrer.
set -e
cd "$(dirname "$0")"            # voice/
source ./env.sh && load_env ./.env
source ./pyenv.sh

POCKET_PY="${POCKET_VENV:-$PWD/.venv-pocket}/bin/python"
if [[ "${TTS_ENGINE:-pocket}" == "pocket" ]]; then
    if [[ -x "$POCKET_PY" ]]; then
        exec "$POCKET_PY" pocket_engine.py
    fi
    echo "[voice] venv absent ($POCKET_PY) — secours sur XTTS ; lancer voice/setup-venv.sh pocket" >&2
fi
PY="$(voice_python "${XTTS_VENV:-$PWD/.venv-xtts}" python3.11)"
exec "$PY" tts_engine.py
