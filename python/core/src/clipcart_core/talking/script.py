"""Talking scripts: the API's validation rules (re-checked by the worker) and the clean-up before TTS.

`script_problem` is a line-for-line twin of `scriptProblem` in apps/web/src/lib/talking-schemas.ts. Both run
over the shared corpus apps/web/src/lib/__fixtures__/script-cases.json (vitest and pytest), so the two cannot
drift. The checks, in order (the first that fails is the problem):

1. `length`      1..500 code points (Python len == JS [...s].length == Postgres char_length).
2. `control`     a C0 control other than \\n and \\t, or a lone surrogate (the V2 `text()` rule).
3. `blank`       whitespace only (JS String.prototype.trim's whitespace set).
4. `control`     DEL or a C1 control (U+007F..U+009F).
5. `bidi`        a bidi embedding, override or isolate control (U+202A..U+202E, U+2066..U+2069).
6. `no_word`     no letter or digit at all (emoji-only, punctuation-only).
7. `not_english` a letter or digit outside the Latin range (U+0000..U+024F, U+1E00..U+1EFF). The placeholder
                 voices speak English only, and SAPI writes an empty wav for other scripts (measured).

Markup is NOT stripped: `<`, `>`, `&` are data. The TTS engines never read markup (talking/api.py).
"""

from __future__ import annotations

import re
import unicodedata
from typing import Final

from clipcart_core.talking.api import SCRIPT_MAX, InvalidScript, NoSpeech

MESSAGES: Final[dict[str, str]] = {
    "length": f"Must be 1-{SCRIPT_MAX} characters",
    "control": "Must not contain control characters (other than newline and tab) or lone surrogates",
    "blank": "Must not be empty or whitespace only",
    "bidi": "Must not contain text direction controls",
    "no_word": "The script needs at least one word.",
    "not_english": "English only for now with this voice",
}

_C0 = re.compile(r"[\x00-\x08\x0b-\x1f]")
_LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")  # a Python str never holds a valid pair, so any is lone
_C1 = re.compile(r"[\x7f-\x9f]")
_BIDI = re.compile(r"[‪-‮⁦-⁩]")
# ECMAScript WhiteSpace + LineTerminator (what JS trim() removes), minus the C0 controls rejected above.
_JS_SPACE: Final[frozenset[str]] = frozenset(
    " \t\n      　﻿" + "".join(chr(c) for c in range(0x2000, 0x200B)))
_ZWJ, _ZWNJ = "‍", "‌"


def _word_char(ch: str) -> bool:
    return unicodedata.category(ch)[0] in "LN"


def _latin(ch: str) -> bool:
    cp = ord(ch)
    return cp <= 0x024F or 0x1E00 <= cp <= 0x1EFF


def script_problem(s: object) -> str | None:
    """The first rule `s` breaks (a key of MESSAGES), or None when it is a valid script."""
    if not isinstance(s, str):
        return "length"
    if not 1 <= len(s) <= SCRIPT_MAX:
        return "length"
    if _C0.search(s) or _LONE_SURROGATE.search(s):
        return "control"
    if all(ch in _JS_SPACE for ch in s):
        return "blank"
    if _C1.search(s):
        return "control"
    if _BIDI.search(s):
        return "bidi"
    if not any(_word_char(ch) for ch in s):
        return "no_word"
    if any(_word_char(ch) and not _latin(ch) for ch in s):
        return "not_english"
    return None


def prepare_script(text: str) -> str:
    """The text handed to the TTS engine. Raises InvalidScript (final) when the API rules fail, NoSpeech when
    nothing speakable is left after the clean-up."""
    problem = script_problem(text)
    if problem is not None:
        raise InvalidScript("invalid_script", MESSAGES[problem])
    s = unicodedata.normalize("NFC", text)
    # Format characters (zero-width space, soft hyphen, LRM/RLM, BOM) mean nothing to a voice; ZWJ and ZWNJ
    # are kept because emoji sequences and some scripts need them.
    s = "".join(ch for ch in s if ch in (_ZWJ, _ZWNJ) or unicodedata.category(ch) != "Cf")
    s = s.replace("\t", " ").replace("[[", " ").replace("]]", " ")  # [[ ]] is phoneme input for Piper/espeak
    s = "\n".join(re.sub(r" {2,}", " ", line).strip() for line in s.split("\n"))
    s = re.sub(r"\n{3,}", "\n\n", s).strip()
    if not any(_word_char(ch) for ch in s):
        raise NoSpeech("no_speech")
    return s
