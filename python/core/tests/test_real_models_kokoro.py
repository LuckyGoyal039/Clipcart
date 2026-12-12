"""kokoro_modal (speak) against a fake Modal backend: opt-in, voices, wav checks, error codes, progress."""

from __future__ import annotations

import io
import wave
from pathlib import Path
from typing import Any

import pytest

from clipcart_core.talking import api as ti
from clipcart_core.talking import voices
from clipcart_core.realtalk.kokoro_modal import KokoroModalTts
from clipcart_core.remote import calls
from clipcart_core.timing import Deadline
from clipcart_core.video import api
from fake_remote import FakeBackend

ON = {"CLIPCART_REAL_MODELS": "1"}


def _wav(seconds: float = 1.0, sr: int = 24000, width: int = 2) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(width)
        wf.setframerate(sr)
        wf.writeframes(b"\x01\x02" * int(sr * seconds) if width == 2 else b"\x01" * int(sr * seconds))
    return buf.getvalue()


def _ctx(tmp_path: Path):
    seen: list[tuple[str, float]] = []
    return api.RunContext(lambda s, f: seen.append((s, f)), Deadline(60), lambda: False, tmp_path), seen


def _speak(backend: Any, tmp_path: Path, text: str = "Hello there", voice: str = "en_us_female",
           env: Any = ON) -> tuple[ti.AudioFile, list]:
    ctx, seen = _ctx(tmp_path)
    return KokoroModalTts(backend=backend, environ=env).speak(text, voice, ti.TtsSettings(), tmp_path / "s.wav",
                                                               ctx), seen


def test_success_writes_wav(tmp_path: Path) -> None:
    backend = FakeBackend([calls.StillRunning(), {"ok": True, "wav": _wav(1.5), "timings": {"method_ms": 9}}],
                          notes={0: {"stage": "speaking", "p": 0.0}})
    audio, seen = _speak(backend, tmp_path)
    assert (audio.sample_rate, audio.channels, audio.duration_ms) == (24000, 1, 1500)
    assert (tmp_path / "s.wav").read_bytes()[:4] == b"RIFF"
    method, kw = backend.spawned[0]
    assert method == "speak" and kw["text"] == "Hello there" and kw["voice"] == "en_us_female" and kw["rate"] == 1.0
    assert seen[0] == ("speaking", 0.0) and seen[-1] == ("speaking", 1.0)


def test_voices_cover_the_v4_catalogue() -> None:
    assert tuple(v.id for v in KokoroModalTts(backend=FakeBackend([])).voices()) == voices.VOICES


def test_no_opt_in(tmp_path: Path) -> None:
    backend = FakeBackend([{"ok": True, "wav": _wav()}])
    with pytest.raises(api.EngineUnavailable):
        _speak(backend, tmp_path, env={})
    with pytest.raises(api.EngineUnavailable):
        KokoroModalTts(backend=backend, environ={}).check()
    assert backend.spawned == []


@pytest.mark.parametrize(("text", "voice", "cls"), [
    ("", "en_us_female", ti.NoSpeech),
    ("   ", "en_us_female", ti.NoSpeech),
    ("a" * 2501, "en_us_female", ti.ScriptTooLong),
    ("hi", "en_gb_robot", ti.VoiceUnavailable),
])
def test_local_checks_never_spend(tmp_path: Path, text: str, voice: str, cls: type) -> None:
    backend = FakeBackend([{"ok": True, "wav": _wav()}])
    with pytest.raises(cls) as ei:
        _speak(backend, tmp_path, text=text, voice=voice)
    assert not ei.value.retryable and backend.spawned == []


@pytest.mark.parametrize(("code", "cls", "retryable"), [
    ("NO_SPEECH", ti.NoSpeech, False),
    ("SCRIPT_TOO_LONG", ti.ScriptTooLong, False),
    ("VOICE_UNAVAILABLE", ti.VoiceUnavailable, False),
    ("ENGINE_UNAVAILABLE", api.EngineUnavailable, True),
    ("TIMEOUT", api.VideoTimeout, True),
    ("INTERNAL", api.EngineFailed, False),
])
def test_remote_codes(tmp_path: Path, code: str, cls: type, retryable: bool) -> None:
    with pytest.raises(cls) as ei:
        _speak(FakeBackend([{"ok": False, "code": code, "reason": "r"}]), tmp_path)
    assert ei.value.retryable is retryable


@pytest.mark.parametrize(("wav", "cls"), [
    (b"RIFF" + b"\x00" * 10, api.EngineFailed),
    (_wav(1.0, width=1), api.EngineFailed),
    (_wav(1.0, sr=96000), api.EngineFailed),
    (_wav(0.0), ti.NoSpeech),
    (_wav(181.0, sr=8000), ti.ScriptTooLong),
])
def test_bad_audio(tmp_path: Path, wav: bytes, cls: type) -> None:
    with pytest.raises(cls):
        _speak(FakeBackend([{"ok": True, "wav": wav}]), tmp_path)
    assert not (tmp_path / "s.wav").exists()


def test_modal_timeout_is_retryable(tmp_path: Path) -> None:
    with pytest.raises(api.VideoTimeout) as ei:
        _speak(FakeBackend([calls.RemoteTimedOut()]), tmp_path)
    assert ei.value.retryable
