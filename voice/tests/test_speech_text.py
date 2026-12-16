import os, sys
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import pytest

from speech_text import number_to_words, to_spoken


@pytest.mark.parametrize("n, words", [
    (0, "zéro"), (1, "un"), (16, "seize"), (17, "dix-sept"), (21, "vingt et un"),
    (70, "soixante-dix"), (71, "soixante et onze"), (80, "quatre-vingts"),
    (81, "quatre-vingt-un"), (91, "quatre-vingt-onze"), (99, "quatre-vingt-dix-neuf"),
    (100, "cent"), (101, "cent un"), (200, "deux cents"), (201, "deux cent un"),
    (1000, "mille"), (1250, "mille deux cent cinquante"), (2026, "deux mille vingt-six"),
    (80000, "quatre-vingt mille"), (200000, "deux cent mille"),
    (1000000, "un million"), (2500000, "deux millions cinq cent mille"),
])
def test_number_to_words(n, words):
    assert number_to_words(n) == words


def test_feminine():
    assert number_to_words(1, feminine=True) == "une"
    assert number_to_words(21, feminine=True) == "vingt et une"
    assert number_to_words(11, feminine=True) == "onze"


@pytest.mark.parametrize("text, spoken", [
    # heures — le cas qui faisait bafouiller Pocket TTS
    ("Ton rendez-vous est à 9 h 30 avec Camille.", "Ton rendez-vous est à neuf heures trente avec Camille."),
    ("il sonnera à 19h47.", "il sonnera à dix-neuf heures quarante-sept."),
    ("Réveil à 07:05.", "Réveil à sept heures cinq."),
    ("à 1h", "à une heure"), ("à 21h00", "à vingt et une heures"), ("à 12h", "à douze heures"),
    ("24h/24 et 7j/7", "vingt-quatre heures sur vingt-quatre et sept jours sur sept"),
    # températures, pourcentages, monnaie
    ("Il fait 12°C dehors", "Il fait douze degrés dehors"),
    ("Il fait -3 °", "Il fait moins trois degrés"),
    ("1° ce matin", "un degré ce matin"),
    ("entre 12 et 18°C", "entre douze et dix-huit degrés"),
    ("19,5 °C", "dix-neuf virgule cinq degrés"),
    ("à 80 %", "à quatre-vingts pour cent"),
    ("12,50 €", "douze euros cinquante"), ("1 €", "un euro"), ("3 €", "trois euros"),
    # unités
    ("vent à 25 km/h", "vent à vingt-cinq kilomètres heure"),
    ("dans 10 min", "dans dix minutes"), ("à 3 km", "à trois kilomètres"),
    ("2 mm de pluie", "deux millimètres de pluie"),
    # accords
    ("21 minutes", "vingt et une minutes"), ("1 lampe allumée", "une lampe allumée"),
    ("1 mail", "un mail"),
    # dates et ordinaux
    ("le 16/12/2026", "le seize décembre deux mille vingt-six"), ("le 01/03", "le premier mars"),
    ("le 1er janvier", "le premier janvier"), ("la 2e fois", "la deuxième fois"),
    ("le 21e jour", "le vingt et unième jour"), ("la 1re", "la première"),
    ("le 9e", "le neuvième"), ("la 5ème", "la cinquième"),
    # nombres divers
    ("1 250 pas", "mille deux cent cinquante pas"),
    ("1 250 pas", "mille deux cent cinquante pas"),
    ("3.5", "trois virgule cinq"), ("3,05", "trois virgule zéro cinq"),
    ("3 4 5", "trois quatre cinq"),
    ("en 5G", "en cinq G"), ("500 g de farine", "cinq cents grammes de farine"),
    ("HDMI1 et S24", "HDMI un et S vingt-quatre"), ("n°5", "numéro cinq"),
    ("appelle le 06 12 34 56 78", "appelle le zéro six douze trente-quatre cinquante-six soixante-dix-huit"),
    ("code 007", "code zéro zéro sept"),
    # symboles et emojis
    ("Pain & lait", "Pain et lait"), ("C'est fait 👍", "C'est fait"),
    # rien à faire
    ("La porte est verrouillée.", "La porte est verrouillée."),
])
def test_to_spoken(text, spoken):
    assert to_spoken(text) == spoken


def test_no_digit_survives():
    for text in ["v2.4.1", "12/13/14", "192.168.1.10", "3h62", "99:99", "123456789012345", "½ 1/2", "R2D2", "45/99"]:
        assert not any(c.isdigit() and c.isascii() for c in to_spoken(text)), to_spoken(text)


def test_nothing_to_say():
    assert to_spoken("👍") == ""
    assert to_spoken("  ") == ""
