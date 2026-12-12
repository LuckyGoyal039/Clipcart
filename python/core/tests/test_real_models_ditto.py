"""ditto_modal (animate_talking) against a fake Modal backend: plan, opt-in, request shape, error codes."""

from __future__ import annotations

import io
import wave
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from clipcart_core.talking import api as ti
from clipcart_core.realtalk.ditto_modal import DittoModalTalker, wav_ms
from clipcart_core.remote import calls
from clipcart_core.timing import Deadline
from clipcart_core.video import api
from fake_remote import FakeBackend

ON = {"CLIPCART_REAL_MODELS": "1"}
MP4 = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 200


def _wav(tmp_path: Path, seconds: float = 2.0) -> Path:
    p = tmp_path / "speech.wav"
    with wave.open(str(p), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(24000)
        wf.writeframes(b"\x01\x02" * int(24000 * seconds))
    return p


def _run(backend: Any, tmp_path: Path, env: Any = ON) -> tuple[api.VideoFile, list]:
    seen: list = []
    ctx = api.RunContext(lambda s, f: seen.append((s, f)), Deadline(60), lambda: False, tmp_path)
    eng = DittoModalTalker(backend=backend, environ=env)
    wav = _wav(tmp_path)
    s = eng.plan(800, 600, "source", wav_ms(wav), 5)
    return eng.animate_talking(Image.new("RGB", (800, 600)), wav, s, tmp_path / "o.mp4", ctx), seen


def test_plan_25fps_frames_from_audio() -> None:
    s = DittoModalTalker(backend=FakeBackend([])).plan(1000, 1000, "square", 4960, 1)
    assert (s.width, s.height, s.fps, s.frames, s.audio_ms) == (384, 384, 25, 124, 4960)
    assert DittoModalTalker(backend=FakeBackend([])).plan(1000, 1000, "square", 180_000, 1).frames == 4500
    with pytest.raises(ValueError):
        DittoModalTalker(backend=FakeBackend([])).plan(100, 100, "square", 180_041, 1)


def test_success(tmp_path: Path) -> None:
    backend = FakeBackend([calls.StillRunning(), {"ok": True, "mp4": MP4, "frames": 50, "timings": {"infer_ms": 1}}],
                          notes={0: {"stage": "rendering", "p": 0.2}})
    vf, seen = _run(backend, tmp_path)
    assert (vf.width, vf.height, vf.fps, vf.frames, vf.duration_ms) == (512, 384, 25, 50, 2000)
    method, kw = backend.spawned[0]
    assert method == "animate" and (kw["width"], kw["height"], kw["seed"]) == (512, 384, 5)
    assert kw["wav"][:4] == b"RIFF" and Image.open(io.BytesIO(kw["image_png"])).size == (512, 384)
    assert seen == [("rendering", 0.2), ("rendering", 1.0)]


def test_no_opt_in_never_spawns(tmp_path: Path) -> None:
    backend = FakeBackend([{"ok": True, "mp4": MP4}])
    with pytest.raises(api.EngineUnavailable):
        _run(backend, tmp_path, env={})
    assert backend.spawned == []


@pytest.mark.parametrize(("code", "cls", "retryable"), [
    ("NO_FACE", ti.NoFace, False),
    ("GPU_OUT_OF_MEMORY", api.GpuOutOfMemory, True),
    ("ENGINE_UNAVAILABLE", api.EngineUnavailable, True),
    ("INTERNAL", api.EngineFailed, False),
])
def test_remote_codes(tmp_path: Path, code: str, cls: type, retryable: bool) -> None:
    with pytest.raises(cls) as ei:
        _run(FakeBackend([{"ok": False, "code": code, "reason": "r"}]), tmp_path)
    assert ei.value.retryable is retryable


def test_remote_timeout_is_retryable(tmp_path: Path) -> None:
    with pytest.raises(api.VideoTimeout):
        _run(FakeBackend([calls.RemoteTimedOut()]), tmp_path)
