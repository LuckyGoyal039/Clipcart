"""The TTS engine contract: `text` is plain text. Markup, SSML and file paths are spoken, never obeyed.

`tones` runs everywhere. `sapi` runs only under its marker (the laptop): Python CI is Windows and the
local_gpu suite has comtypes, so nothing outside the marker may call the real voices.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from clipcart_core.talking import tts_registry
from clipcart_core.talking.api import RunContext, ScriptTooLong, TtsSettings
from clipcart_core.talking.wav import check_wav, rms_dbfs
from clipcart_core.timing import Deadline

ENGINES = ["tones", pytest.param("sapi", marks=pytest.mark.sapi)]


def _speak(name: str, text: str, tmp: Path) -> Path:
    ctx = RunContext(on_progress=lambda s, f: None, deadline=Deadline(60), should_stop=lambda: False, tmp_dir=tmp)
    return tts_registry.load_engine(name).speak(text, "en_us_female", TtsSettings(), tmp / "speech.wav", ctx).path


@pytest.mark.parametrize("engine", ENGINES)
def test_a_silence_tag_is_not_obeyed(tmp_path, engine):
    # Obeyed, this is 60 s of silence; read as text it is a few seconds (SAPI flag 16: 4.1 s for a 4 s tag).
    assert check_wav(_speak(engine, '<silence msec="60000"/>Hello there', tmp_path)).duration_ms < 10_000


@pytest.mark.parametrize("engine", ENGINES)
def test_a_volume_tag_does_not_mute(tmp_path, engine):
    p = _speak(engine, '<volume level="0">Hello there</volume>', tmp_path)
    check_wav(p)  # raises NoSpeech when silent
    import wave

    with wave.open(str(p)) as w:
        assert rms_dbfs(w.readframes(w.getnframes())) > -40


@pytest.mark.parametrize("engine", ENGINES)
def test_a_file_path_is_spoken_not_opened(tmp_path, engine):
    assert check_wav(_speak(engine, "C:\\Windows\\win.ini", tmp_path)).duration_ms < 10_000


@pytest.mark.parametrize("engine", ENGINES)
def test_a_thousand_separate_digits_are_too_long(tmp_path, engine):
    # Measured with SAPI (Zira): "9 " x 150 = 43 s, "9 " x 300 = 86 s, so "9 " x 1000 (1999 chars, under the
    # 2500 cap) is about 4.8 min, past the 3-minute limit. A run of digits with no spaces is read in groups
    # and is much shorter, so it is NOT a too-long case.
    with pytest.raises(ScriptTooLong):
        check_wav(_speak(engine, " ".join(["9"] * 1000), tmp_path))


def test_registry_defaults_and_overrides():
    # tones is the default: SAPI needs the owner's laptop, so it is dev/test only and never a default.
    assert tts_registry.DEFAULT_ENGINE == "tones"
    assert tts_registry.engine_name(None, {}) == "tones"
    assert tts_registry.engine_name(None, {"CLIPCART_TTS_ENGINE": "sapi"}) == "sapi"
    assert tts_registry.engine_name("tones", {"CLIPCART_TTS_ENGINE": "sapi"}) == "tones"
    with pytest.raises(ValueError, match="known: \\['kokoro_modal', 'sapi', 'tones'\\]"):
        tts_registry.load_engine("nope")
    assert tts_registry.load_engine("tones").name == "tones"


def test_the_kokoro_modal_slot_is_reserved_for_the_cloud_engine():
    assert tts_registry.ENGINES["kokoro_modal"] == "clipcart_core.realtalk.kokoro_modal:KokoroModalTts"
    try:
        import clipcart_core.realtalk.kokoro_modal  # noqa: F401
    except ModuleNotFoundError:
        with pytest.raises(ValueError, match="not part of this build"):
            tts_registry.load_engine("kokoro_modal")


def test_the_modal_engines_registry_entries_match():
    from clipcart_core.realtalk import ditto_modal, kokoro_modal
    from clipcart_core.talking import animate_registry

    for name, target in kokoro_modal.REGISTRY_ENTRIES.items():
        assert tts_registry.ENGINES[name] == target
    for name, target in ditto_modal.REGISTRY_ENTRIES.items():
        assert animate_registry.ENGINES[name] == target
    # Opt-in only: the defaults stay the CPU placeholders.
    assert (tts_registry.DEFAULT_ENGINE, animate_registry.DEFAULT_ENGINE) == ("tones", "audiopulse")
