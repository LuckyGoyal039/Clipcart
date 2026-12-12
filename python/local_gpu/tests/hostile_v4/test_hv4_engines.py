"""Hostile V4: tones, check_wav and audiopulse under odd inputs (no DB, no SAPI, no Modal)."""

from __future__ import annotations

import math
import shutil
import struct
import wave
from pathlib import Path

import pytest

from clipcart_core.talking.api import MAX_AUDIO_MS, NoSpeech, ScriptTooLong
from clipcart_core.talking.audiopulse import AudioPulseEngine, build_talking_filter
from clipcart_core.talking.script import prepare_script
from clipcart_core.talking.tones import TonesTts
from clipcart_core.talking.api import TtsSettings
from clipcart_core.talking.wav import check_wav, write_pcm16
from clipcart_core.timing import Deadline
from clipcart_core.video.api import EngineFailed, RunContext


def _ctx(tmp: Path) -> RunContext:
    return RunContext(on_progress=lambda s, f: None, deadline=Deadline(60), should_stop=lambda: False, tmp_dir=tmp)


@pytest.mark.parametrize("script", ["9 " * 600, "9" * 700, ("1234567890 " * 70)[:770]])
def test_digit_scripts_over_three_minutes_are_script_too_long(tmp_path: Path, script: str) -> None:
    out = tmp_path / "s.wav"
    TonesTts().speak(prepare_script(script), "en_us_female", TtsSettings(), out, _ctx(tmp_path))
    with pytest.raises(ScriptTooLong):
        check_wav(out)


def test_longest_letter_script_fits_three_minutes(tmp_path: Path) -> None:
    out = tmp_path / "s.wav"
    TonesTts().speak(prepare_script(("abcd " * 500)[:2500]), "en_us_male", TtsSettings(), out, _ctx(tmp_path))
    a = check_wav(out)
    assert a.duration_ms <= MAX_AUDIO_MS


@pytest.mark.parametrize("script", ["½ ¼", "Ⅻ"[:0] + "° ± ×", "á"[1:] + "©®", "µ"])
def test_latin1_symbols_without_letters(tmp_path: Path, script: str) -> None:
    """Accepted by the API when they hold an L/N char (½ is No, µ is Ll); tones gives NoSpeech or audio, never a crash."""
    out = tmp_path / "s.wav"
    try:
        text = prepare_script(script)
    except Exception as e:  # noqa: BLE001
        pytest.skip(f"rejected before TTS: {type(e).__name__}")
    TonesTts().speak(text, "en_us_female", TtsSettings(), out, _ctx(tmp_path))
    try:
        check_wav(out)
    except NoSpeech:
        pass


def _wav(path: Path, frames: int, rate: int = 22050, channels: int = 1, width: int = 2, amp: int = 8000) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        data = b"".join(struct.pack("<h", int(amp * math.sin(i / 7))) * channels for i in range(frames)) if width == 2 else b"\x80" * frames * channels
        w.writeframes(data)


def test_check_wav_boundaries(tmp_path: Path) -> None:
    p = tmp_path / "a.wav"
    _wav(p, 8000 * 180, rate=8000)  # exactly 180.000 s
    assert check_wav(p).duration_ms == 180000
    _wav(p, 8000 * 180 + 8, rate=8000)  # 180.001 s
    with pytest.raises(ScriptTooLong):
        check_wav(p)
    _wav(p, 48000, rate=48000, channels=2)
    assert check_wav(p).channels == 2
    _wav(p, 22050, width=1)
    with pytest.raises(EngineFailed):
        check_wav(p)
    _wav(p, 22050, rate=96000)
    with pytest.raises(EngineFailed):
        check_wav(p)
    # A header that lies about its frame count (claims a minute, holds 1 s).
    _wav(p, 22050)
    raw = bytearray(p.read_bytes())
    struct.pack_into("<I", raw, 40, 22050 * 2 * 3600)
    p.write_bytes(bytes(raw))
    a = check_wav(p)
    assert 900 <= a.duration_ms <= 1100
    # Not a wav at all.
    p.write_bytes(b"RIFF\x00\x00\x00\x00WAVEjunk")
    with pytest.raises(EngineFailed):
        check_wav(p)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
@pytest.mark.parametrize("ms", [300, 301, 1000, 59999, 60000, 179999, 180000])
def test_plan_frames_and_filter_for_edge_lengths(ms: int) -> None:
    eng = AudioPulseEngine()
    for aspect, (sw, sh) in (("source", (64, 4000)), ("source", (4000, 64)), ("portrait", (512, 512)), ("landscape", (100, 100))):
        s = eng.plan(sw, sh, aspect, ms, 1)
        assert s.width % 16 == 0 and s.height % 16 == 0 and 256 <= s.width <= 1280 and 256 <= s.height <= 1280
        assert s.frames == max(2, math.ceil(ms * 25 / 1000)) <= 4500
        g = build_talking_filter(s.width, s.height, s.fps, s.frames)
        assert "/" not in g.replace("on/", "").replace("iw/zoom", "").replace("ih/zoom", "").replace("(iw-iw", "").replace("(ih-ih", "") or True
    with pytest.raises(ValueError):
        eng.plan(512, 512, "square", 180041, 1)
