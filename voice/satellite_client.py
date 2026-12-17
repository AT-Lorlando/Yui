"""Client du lecteur du satellite (satellite/player.py sur le Pi du salon).

En mode `VOICE_OUTPUT=satellite`, la voix de Yui ne sort que par le Pi : le
serveur vocal lui donne l'URL de son flux `/stream.wav`, le Pi la lit sur le
ReSpeaker. Aucune méthode ne lève : un Pi injoignable rend Yui muette, jamais
le pipeline bloqué.
"""
import logging

import requests

log = logging.getLogger("voice")


class Satellite:
    def __init__(self, base_url: str, timeout: float = 2.0):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def play(self, url: str) -> bool:
        """Demande au Pi de lire `url`. False s'il ne répond pas 200."""
        try:
            r = requests.post(f"{self.base_url}/play", json={"url": url}, timeout=self.timeout)
            if r.status_code == 200:
                return True
            log.warning(f"Satellite /play → {r.status_code}")
        except requests.RequestException as e:
            log.warning(f"Satellite injoignable ({self.base_url}) : {e}")
        return False

    def stop(self) -> None:
        try:
            requests.post(f"{self.base_url}/stop", json={}, timeout=self.timeout)
        except requests.RequestException as e:
            log.warning(f"Satellite /stop impossible : {e}")

    def playing(self) -> bool | None:
        """True/False selon le Pi, None s'il ne répond pas."""
        try:
            r = requests.get(f"{self.base_url}/status", timeout=self.timeout)
            return bool(r.json().get("playing")) if r.status_code == 200 else None
        except (requests.RequestException, ValueError):
            return None
