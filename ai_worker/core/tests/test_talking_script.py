"""Talking scripts: the shared corpus (the same file vitest reads) and prepare_script's clean-up."""

from __future__ import annotations

import json
import unicodedata
from pathlib import Path

import pytest

from clipcart_core.talking.api import InvalidScript, NoSpeech
from clipcart_core.talking.script import MESSAGES, prepare_script, script_problem

REPO = Path(__file__).resolve().parents[3]
CORPUS = json.loads((REPO / "apps" / "web" / "src" / "lib" / "__fixtures__" / "script-cases.json").read_text("utf-8"))


@pytest.mark.parametrize("case", CORPUS, ids=[c["note"] for c in CORPUS])
def test_corpus(case):
    got = script_problem(case["input"])
    assert (got or "ok") == case["reason"]
    assert (got is None) == case["valid"]


def test_corpus_covers_every_rule():
    assert {c["reason"] for c in CORPUS} == set(MESSAGES) | {"ok"}


def test_messages_include_the_owner_wording():
    assert MESSAGES["not_english"] == "English only for now with this voice"
    assert MESSAGES["no_word"] == "The script needs at least one word."


def test_non_strings_are_invalid():
    for bad in (None, 123, ["hi"], b"hi"):
        assert script_problem(bad) == "length"


def test_prepare_rejects_with_the_rule_message():
    with pytest.raises(InvalidScript) as e:
        prepare_script("مرحبا")
    assert (e.value.code, e.value.reason, e.value.retryable) == ("VALIDATION_FAILED", "invalid_script", False)
    assert e.value.message == "English only for now with this voice"


def test_prepare_normalises_to_nfc():
    out = prepare_script("Café")
    assert out == "Café" and unicodedata.is_normalized("NFC", out)


def test_prepare_drops_format_chars_but_keeps_zwj_and_zwnj():
    fam = "\U0001F468‍\U0001F469‍\U0001F467"
    out = prepare_script(f"Zero​width­ soft ‎{fam} hi a‌b")
    assert "​" not in out and "­" not in out and "‎" not in out
    assert fam in out and "a‌b" in out


def test_prepare_strips_phoneme_brackets_tabs_and_extra_spaces():
    assert prepare_script("[[h@l@U]]   world\tnow") == "h@l@U world now"
    assert prepare_script("one\n\n\n\n two  ") == "one\n\ntwo"


def test_prepare_keeps_markup_as_text():
    s = '<silence msec="60000"/>Hello there'
    assert prepare_script(s) == s


def test_prepare_raises_no_speech_when_nothing_speakable_is_left(monkeypatch):
    # Unreachable through the rules today (a valid script keeps a letter or digit); the guard stays anyway.
    from clipcart_core.talking import script as S

    monkeypatch.setattr(S, "script_problem", lambda s: None)
    with pytest.raises(NoSpeech):
        S.prepare_script("[[ ]] ­ !")


def test_emoji_only_is_invalid_before_tts():
    with pytest.raises(InvalidScript) as e:
        prepare_script("\U0001F600\U0001F600")
    assert e.value.message == MESSAGES["no_word"]
