"""Texte écrit → texte dit, en français (nombres, heures, dates, unités).

Pocket TTS n'a presque pas vu de chiffres à l'entraînement : « 9 h 30 » ou
« 19h47 » sortent en charabia, les mêmes nombres en toutes lettres passent
(mesuré le 16/12/2026). Tout chiffre est donc écrit en lettres AVANT le
modèle. Pur, sans dépendance.
"""
from __future__ import annotations

import re

_UNITS = (
    "zéro un deux trois quatre cinq six sept huit neuf dix onze douze treize "
    "quatorze quinze seize dix-sept dix-huit dix-neuf"
).split()
_TENS = {2: "vingt", 3: "trente", 4: "quarante", 5: "cinquante", 6: "soixante"}
_MONTHS = (
    "janvier février mars avril mai juin juillet août septembre octobre "
    "novembre décembre"
).split()

# Noms féminins qui suivent souvent un nombre dans les réponses de Yui
# (« 1 lampe », « 21 minutes ») — l'accord ne concerne que un/une.
_FEMININE = {
    "heure", "minute", "seconde", "journée", "semaine", "année", "fois",
    "lampe", "lumière", "pièce", "porte", "serrure", "enceinte", "scène",
    "tâche", "note", "notification", "alerte", "personne", "réunion",
    "chanson", "playlist", "piste", "vidéo", "série", "saison", "page",
    "livraison", "commande", "facture", "plante", "télécommande",
}

_UNIT_WORDS = {
    "km/h": ("kilomètre heure", "kilomètres heure"),
    "km": ("kilomètre", "kilomètres"),
    "cm": ("centimètre", "centimètres"),
    "mm": ("millimètre", "millimètres"),
    "m": ("mètre", "mètres"),
    "kg": ("kilo", "kilos"),
    "g": ("gramme", "grammes"),
    "l": ("litre", "litres"),
    "ml": ("millilitre", "millilitres"),
    "min": ("minute", "minutes"),
    "kwh": ("kilowattheure", "kilowattheures"),
    "w": ("watt", "watts"),
    "go": ("gigaoctet", "gigaoctets"),
    "mo": ("mégaoctet", "mégaoctets"),
}


# ── Nombres ───────────────────────────────────────────────────────────────────

def _below_100(n: int, final: bool) -> str:
    if n < 20:
        return _UNITS[n]
    ten, unit = divmod(n, 10)
    if ten in (7, 9):                       # soixante-dix…, quatre-vingt-dix…
        ten, unit = ten - 1, unit + 10
    if ten == 8:
        if unit == 0:
            return "quatre-vingts" if final else "quatre-vingt"
        return f"quatre-vingt-{_UNITS[unit]}"
    if unit == 0:
        return _TENS[ten]
    if unit in (1, 11):
        return f"{_TENS[ten]} et {_UNITS[unit]}"
    return f"{_TENS[ten]}-{_UNITS[unit]}"


def _below_1000(n: int, final: bool) -> str:
    hundreds, rest = divmod(n, 100)
    if not hundreds:
        return _below_100(rest, final)
    head = "cent" if hundreds == 1 else f"{_UNITS[hundreds]} cent"
    if rest:
        return f"{head} {_below_100(rest, final)}"
    return head + ("s" if hundreds > 1 and final else "")


def number_to_words(n: int, feminine: bool = False) -> str:
    """Entier ≥ 0 en toutes lettres (au-delà du milliard : chiffre par chiffre)."""
    if n >= 10**12:
        return " ".join(_UNITS[int(d)] for d in str(n))
    parts: list[str] = []
    for size, one, many in ((10**9, "milliard", "milliards"), (10**6, "million", "millions")):
        q, n = divmod(n, size)
        if q:
            parts.append(f"{_below_1000(q, True)} {one if q == 1 else many}")
    q, rest = divmod(n, 1000)
    if q:
        parts.append("mille" if q == 1 else f"{_below_1000(q, False)} mille")
    if rest or not parts:
        parts.append(_below_1000(rest, True))
    words = " ".join(parts)
    if feminine and re.search(r"(^|[ -])un$", words):
        words += "e"
    return words


def _digits(s: str) -> str:
    """Suite de chiffres → mots ; les zéros de tête se disent (« 06 », « 007 »)."""
    zeros = len(s) - len(s.lstrip("0"))
    if zeros == len(s):
        return " ".join(["zéro"] * len(s))
    return " ".join(["zéro"] * zeros + [number_to_words(int(s))])


def _ordinal(n: int, feminine: bool = False) -> str:
    if n == 1:
        return "première" if feminine else "premier"
    w = number_to_words(n)
    if w.endswith("cinq"):
        return w + "uième"
    if w.endswith("neuf"):
        return w[:-1] + "vième"
    return re.sub(r"(quatre-vingt|cent|million|milliard)s$", r"\1", w).removesuffix("e") + "ième"


def _amount(s: str) -> tuple[str, float]:
    """« 12 », « 12,5 » ou « 1250 » → (mots, valeur)."""
    whole, _, frac = s.replace(".", ",").partition(",")
    value = float(f"{whole}.{frac or 0}")
    words = number_to_words(int(whole))
    return (f"{words} virgule {_digits(frac)}" if frac else words), value


# ── Règles, de la plus précise à la plus générale ─────────────────────────────

_NUM = r"\d+(?:[.,]\d+)?"
_EMOJI = re.compile(
    "[\U0001F000-\U0001FAFF←-⇿⌀-⏿☀-➿⬀-⯿️‍]+"
)


def _time(m: re.Match) -> str:
    h, mn = int(m.group(1)), int(m.group(2) or 0)
    if h > 24 or mn > 59:
        return m.group(0)
    out = f"{number_to_words(h, True)} heure{'s' if h > 1 else ''}"
    return f"{out} {number_to_words(mn)}" if mn else out


def _date(m: re.Match) -> str:
    day, month = int(m.group(1)), int(m.group(2))
    if not (1 <= day <= 31 and 1 <= month <= 12):
        return m.group(0)
    out = f"{'premier' if day == 1 else number_to_words(day)} {_MONTHS[month - 1]}"
    return f"{out} {number_to_words(int(m.group(3)))}" if m.group(3) else out


def _degrees(m: re.Match) -> str:
    words, value = _amount(m.group(2))
    sign = "moins " if m.group(1) else ""
    return f"{sign}{words} degré{'s' if value >= 2 else ''}"


def _euros(m: re.Match) -> str:
    whole, cents = int(m.group(1)), (m.group(2) or "")
    out = f"{number_to_words(whole)} euro{'s' if whole > 1 else ''}"
    n = int(cents.ljust(2, "0")) if cents else 0
    return f"{out} {number_to_words(n)}" if n else out


def _unit(m: re.Match) -> str:
    if m.group(2) in ("G", "M"):            # « 5G » n'est pas cinq grammes
        return m.group(0)
    one, many = _UNIT_WORDS[m.group(2).lower()]
    words, value = _amount(m.group(1))
    if value < 2:
        return f"{'une' if one == 'minute' and words == 'un' else words} {one}"
    return f"{words} {many}" if one != "minute" or "virgule" in words else (
        f"{number_to_words(int(value), True)} {many}")


def _counted(m: re.Match) -> str:
    noun = m.group(2)
    base = noun.lower()
    feminine = base in _FEMININE or base.removesuffix("s") in _FEMININE
    return f"{number_to_words(int(m.group(1)), feminine)} {noun}"


_UNITS_RE = "|".join(sorted(map(re.escape, _UNIT_WORDS), key=len, reverse=True))

_RULES: list[tuple[re.Pattern, object]] = [
    (re.compile(r"\b24 ?h ?/ ?24\b", re.I), "vingt-quatre heures sur vingt-quatre"),
    (re.compile(r"\b7 ?j ?/ ?7\b", re.I), "sept jours sur sept"),
    # numéro de téléphone : groupes de deux
    (re.compile(r"\b0\d(?:[ .]\d\d){4}\b"),
     lambda m: " ".join(_digits(g) for g in re.split(r"[ .]", m.group(0)))),
    # milliers séparés par une espace : 1 250 (jamais « 3 4 5 »)
    (re.compile(r"\b[1-9]\d{0,2}(?: \d{3})+\b"), lambda m: m.group(0).replace(" ", "")),
    (re.compile(r"\b(\d{1,2})/(\d{2})(?:/(\d{4}))?\b(?!/)"), _date),
    (re.compile(r"\b(\d{1,2}) ?h(?:eures?)?(?: ?(\d{2}))?\b", re.I), _time),
    (re.compile(r"\b(\d{1,2}):(\d{2})\b(?!:)"), _time),
    (re.compile(r"\b1(?:er|ers)\b"), "premier"),
    (re.compile(r"\b1(?:re|ère)s?\b"), "première"),
    (re.compile(r"\b(\d+)(?:e|è|ème|eme|ième)s?\b"), lambda m: _ordinal(int(m.group(1)))),
    (re.compile(r"\bn ?° ?(?=\d)", re.I), "numéro "),
    (re.compile(rf"(?:(?<=\s)|^)([-−–])? ?({_NUM}) ?°(?: ?C\b)?"), _degrees),
    (re.compile(rf"\b({_NUM}) ?°(?: ?C\b)?"), lambda m: f"{_amount(m.group(1))[0]} degrés"),
    (re.compile(r"\b(\d+)(?:[.,](\d{1,2}))? ?(?:€|euros?\b)"), _euros),
    (re.compile(rf"({_NUM}) ?%"), lambda m: f"{_amount(m.group(1))[0]} pour cent"),
    (re.compile(rf"\b({_NUM}) ?({_UNITS_RE})\b(?!/)", re.I), _unit),
    (re.compile(r"\b(\d+) (?=[^\W\d_])([^\W\d_]+)"), _counted),
    (re.compile(r"(?<![\d.,])(\d+)[.,](\d+)(?![.,]?\d)"), lambda m: _amount(m.group(0))[0]),
    (re.compile(r"(?<=\d) ?/ ?(?=\d)"), " sur "),
    (re.compile(r"\d+"), lambda m: f" {_digits(m.group(0))} "),
    (re.compile(r" ?& ?"), " et "),
]


def to_spoken(text: str) -> str:
    """Texte prêt pour le TTS : plus aucun chiffre, plus d'emoji. « » si rien à dire."""
    out = _EMOJI.sub(" ", text)
    out = re.sub(r"[   ]", " ", out)
    for pattern, repl in _RULES:
        out = pattern.sub(repl, out)
    out = re.sub(r"\s+", " ", out)
    out = re.sub(r"\s+([,.])", r"\1", out).strip()
    return out if re.search(r"\w", out) else ""
