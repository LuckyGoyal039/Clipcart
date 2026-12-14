"""check_wav (every TTS output goes through it) and the deterministic `tones` engine."""

from __future__ import annotations

import struct
import wave
from pathlib import Path

import pytest

from clipcart_core.talking import voices as V
from clipcart_core.talking.api import (
    MAX_WAV_BYTES,
    NoSpeech,
    RunContext,
    ScriptTooLong,
    TtsSettings,
    VoiceUnavailable,
)
from clipcart_core.talking.tones import TonesTts
from clipcart_core.talking.wav import check_wav, rms_dbfs, write_pcm16
from clipcart_core.timing import Deadline
from clipcart_core.video.api import EngineFailed


def _ctx(tmp: Path, seen: list | None = None) -> RunContext:
    seen = seen if seen is not None else []
    return RunContext(on_progress=lambda s, f: seen.append((s, f)), deadline=Deadline(60), should_stop=lambda: False,
                      tmp_dir=tmp)


def _tone(seconds: float, rate: int = 22050, amp: int = 8000) -> bytes:
    import math

    n = int(seconds * rate)
    return b"".join(struct.pack("<h", int(amp * math.sin(2 * math.pi * 220 * i / rate))) for i in range(n))


# ---------------------------------------------------------------------------- check_wav
def test_a_real_tone_passes(tmp_path):
    p = tmp_path / "a.wav"
    write_pcm16(p, _tone(1.0), 22050)
    a = check_wav(p)
    assert (a.sample_rate, a.channels, a.duration_ms) == (22050, 1, 1000)


def test_a_header_only_wav_is_no_speech_without_dividing_by_zero(tmp_path):
    p = tmp_path / "empty.wav"
    write_pcm16(p, b"", 22050)
    assert p.stat().st_size <= 46  # what SAPI writes for Arabic, Hindi or emoji-only text
    with pytest.raises(NoSpeech) as e:
        check_wav(p)
    assert e.value.reason == "empty_audio" and e.value.code == "NO_SPEECH" and not e.value.retryable


def test_silence_is_no_speech(tmp_path):
    p = tmp_path / "silent.wav"
    write_pcm16(p, b"\x00\x00" * 22050, 22050)
    with pytest.raises(NoSpeech, match="silent_audio"):
        check_wav(p)


def test_too_short_is_no_speech(tmp_path):
    p = tmp_path / "short.wav"
    write_pcm16(p, _tone(0.2), 22050)
    with pytest.raises(NoSpeech, match="audio_too_short"):
        check_wav(p)


def test_over_180_seconds_is_script_too_long(tmp_path):
    p = tmp_path / "long.wav"
    write_pcm16(p, (b"\x10\x27\xf0\xd8") * (8000 * 181 // 2), 8000)  # 181 s at 8 kHz, loud square wave
    with pytest.raises(ScriptTooLong, match="audio_too_long") as e:
        check_wav(p)
    assert e.value.code == "SCRIPT_TOO_LONG" and not e.value.retryable


def test_a_huge_file_is_too_long_before_it_is_parsed(tmp_path, monkeypatch):
    p = tmp_path / "huge.wav"
    p.write_bytes(b"not even a wav")
    import clipcart_core.talking.wav as W

    monkeypatch.setattr(W, "MAX_WAV_BYTES", 10)
    with pytest.raises(ScriptTooLong, match="audio_too_large"):
        W.check_wav(p)
    assert MAX_WAV_BYTES == 16 * 2**20


def _raw_wav(path: Path, fmt: int, channels: int, rate: int, bits: int, data: bytes) -> None:
    block = channels * bits // 8
    fmt_chunk = struct.pack("<HHIIHH", fmt, channels, rate, rate * block, block, bits)
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt_chunk)) + fmt_chunk + b"data" + struct.pack("<I", len(data)) + data
    path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)


@pytest.mark.parametrize(("fmt", "channels", "rate", "bits"), [
    (1, 1, 22050, 8),  # 8-bit PCM
    (3, 1, 22050, 32),  # float
    (2, 1, 22050, 4),  # MS ADPCM
    (1, 1, 96000, 16),  # rate out of range
    (1, 3, 22050, 16),  # 3 channels
])
def test_unsupported_formats_are_bad_audio(tmp_path, fmt, channels, rate, bits):
    p = tmp_path / "x.wav"
    _raw_wav(p, fmt, channels, rate, bits, b"\x10\x20" * 20000)
    with pytest.raises(EngineFailed) as e:
        check_wav(p)
    assert e.value.reason == "bad_audio"


def test_truncated_and_missing_files_are_bad_audio(tmp_path):
    p = tmp_path / "t.wav"
    write_pcm16(p, _tone(1.0), 22050)
    p.write_bytes(p.read_bytes()[:20])
    with pytest.raises(EngineFailed, match="bad_audio"):
        check_wav(p)
    with pytest.raises(EngineFailed, match="bad_audio"):
        check_wav(tmp_path / "missing.wav")


def test_a_header_that_lies_about_its_length_uses_the_real_data(tmp_path):
    p = tmp_path / "lie.wav"
    _raw_wav(p, 1, 1, 22050, 16, _tone(1.0))
    raw = bytearray(p.read_bytes())
    raw[40:44] = struct.pack("<I", 10 * 22050 * 2)  # the data chunk claims 10 s
    p.write_bytes(bytes(raw))
    assert check_wav(p).duration_ms == 1000


def test_rms_dbfs():
    assert rms_dbfs(b"") == float("-inf")
    assert rms_dbfs(b"\x00\x00" * 10) == float("-inf")
    assert -1.0 < rms_dbfs(struct.pack("<h", 32767) * 10) <= 0.0


# ---------------------------------------------------------------------------- tones
def test_tones_is_byte_identical_for_the_same_input(tmp_path):
    eng = TonesTts()
    a = eng.speak("Hello there, friend", "en_us_female", TtsSettings(), tmp_path / "a.wav", _ctx(tmp_path))
    b = eng.speak("Hello there, friend", "en_us_female", TtsSettings(), tmp_path / "b.wav", _ctx(tmp_path))
    assert a.path.read_bytes() == b.path.read_bytes()
    c = eng.speak("Hello there, friend", "en_us_male", TtsSettings(), tmp_path / "c.wav", _ctx(tmp_path))
    assert c.path.read_bytes() != a.path.read_bytes()
    assert check_wav(a.path).duration_ms == a.duration_ms


def test_tones_duration_grows_with_text(tmp_path):
    eng = TonesTts()
    short = eng.speak("Hello", "en_us_female", TtsSettings(), tmp_path / "s.wav", _ctx(tmp_path))
    long = eng.speak("Hello there, this is a longer line", "en_us_female", TtsSettings(), tmp_path / "l.wav",
                     _ctx(tmp_path))
    assert long.duration_ms > short.duration_ms > 0


def test_tones_voices_are_the_catalogue():
    assert tuple(v.id for v in TonesTts().voices()) == V.VOICES
    assert (TonesTts.name, TonesTts.version, TonesTts.needs_gpu) == ("tones", "1", False)


def test_tones_reports_speaking_progress(tmp_path):
    seen: list = []
    TonesTts().speak("Hi", "en_us_male", TtsSettings(), tmp_path / "a.wav", _ctx(tmp_path, seen))
    assert seen == [("speaking", 0.0), ("speaking", 1.0)]


def test_tones_unknown_voice(tmp_path):
    with pytest.raises(VoiceUnavailable):
        TonesTts().speak("Hi", "en_gb_robot", TtsSettings(), tmp_path / "a.wav", _ctx(tmp_path))


def test_tones_emoji_only_gives_an_empty_wav(tmp_path):
    a = TonesTts().speak("\U0001F600 !!", "en_us_female", TtsSettings(), tmp_path / "a.wav", _ctx(tmp_path))
    with wave.open(str(a.path)) as w:
        assert w.getnframes() == 0
    with pytest.raises(NoSpeech):
        check_wav(a.path)
