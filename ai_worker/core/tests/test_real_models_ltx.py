"""ltx_modal + the shared remote-call loop, against a fake Modal backend (no network, no money).

Covers: the opt-in guard, plan rules (multiples of 32, 8k+1 frames), progress, local deadline and stop
(both cancel the remote call), Ctrl-C cancels, Modal errors and remote error codes mapped to the
existing retryable codes, and the returned mp4 checks.
"""

from __future__ import annotations

import io
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from clipcart_core.remote import calls
from clipcart_core.timing import Deadline
from clipcart_core.video import api, registry
from clipcart_core.video.api import VideoRequest
from clipcart_core.video.ltx_modal import CAMERA as LTX_CAMERA
from clipcart_core.video.ltx_modal import LtxModalEngine, compose_prompt, ltx_frames
from fake_remote import FakeBackend, FakeClock

ON = {"CLIPCART_REAL_MODELS": "1"}
MP4 = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 200


def _ctx(tmp_path: Path, seconds: float = 600.0, clock: FakeClock | None = None, stop=lambda: False):
    seen: list[tuple[str, float]] = []
    dl = Deadline(seconds, clock=clock) if clock else Deadline(seconds)
    ctx = api.RunContext(on_progress=lambda s, f: seen.append((s, f)), deadline=dl, should_stop=stop,
                         tmp_dir=tmp_path)
    return ctx, seen


def _img(w: int = 640, h: int = 480) -> Image.Image:
    return Image.new("RGB", (w, h), (120, 80, 40))


def _engine(backend: Any, env: Mapping[str, str] = ON) -> LtxModalEngine:
    return LtxModalEngine(backend=backend, environ=env)


# ------------------------------------------------------------------ registry and opt-in
def test_registry_knows_ltx_modal_default_stays_kenburns() -> None:
    assert registry.engine_name(None, {}) == "kenburns"
    assert registry.engine_name(None, {"CLIPCART_VIDEO_ENGINE": "ltx_modal"}) == "ltx_modal"
    assert "ltx_modal" in registry.ENGINES


def test_loading_ltx_modal_never_imports_torch_or_modal() -> None:
    import subprocess
    import sys

    code = ("import sys; from clipcart_core.video import registry; e = registry.load_engine('ltx_modal'); "
            "print(e.needs_gpu, 'torch' in sys.modules, 'modal' in sys.modules)")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, timeout=60, text=True)
    assert out.returncode == 0, out.stderr
    assert out.stdout.split() == ["False", "False", "False"]


@pytest.mark.parametrize("env", [{}, {"CLIPCART_REAL_MODELS": "0"}, {"CLIPCART_REAL_MODELS": "true"},
                                 {"CLIPCART_ALLOW_PAID": "1"}])
def test_check_without_opt_in_is_engine_unavailable(env: dict) -> None:
    backend = FakeBackend([])
    with pytest.raises(api.EngineUnavailable) as ei:
        _engine(backend, env).check()
    assert ei.value.reason == "real_models_disabled" and ei.value.retryable


def test_make_video_without_opt_in_never_spawns(tmp_path: Path) -> None:
    backend = FakeBackend([{"ok": True, "mp4": MP4}])
    eng = _engine(backend, {})
    s = LtxModalEngine(backend=backend, environ=ON).plan(640, 480, VideoRequest("landscape", 3, 1, "auto"))
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(api.EngineUnavailable):
        eng.make_video(_img(), "p", s, tmp_path / "o.mp4", ctx)
    assert backend.spawned == []


def test_check_maps_missing_app(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("clipcart_core.video.ffmpeg.find_tools", lambda *a, **k: None)
    backend = FakeBackend([], check_error=calls.RemoteUnavailable("modal_app_missing"))
    with pytest.raises(api.EngineUnavailable) as ei:
        _engine(backend).check()
    assert ei.value.reason == "modal_app_missing" and ei.value.retryable


def test_check_ok_with_opt_in(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("clipcart_core.video.ffmpeg.find_tools", lambda *a, **k: None)
    _engine(FakeBackend([])).check()


# ------------------------------------------------------------------ plan
@pytest.mark.parametrize(("d", "n"), [(2, 49), (3, 73), (4, 97), (5, 121)])
def test_frames_are_8k_plus_1(d: int, n: int) -> None:
    assert ltx_frames(d) == n and n % 8 == 1


@pytest.mark.parametrize(("aspect", "size"), [("landscape", (768, 448)), ("portrait", (448, 768)),
                                              ("square", (576, 576)), ("source", (768, 576))])
def test_plan_sizes_are_multiples_of_32(aspect: str, size: tuple[int, int]) -> None:
    s = _engine(FakeBackend([])).plan(1024, 768, VideoRequest(aspect, 4, 7, "auto"))
    assert (s.width, s.height) == size
    assert s.width % 32 == 0 and s.height % 32 == 0
    assert (s.fps, s.frames, s.motion, s.seed) == (24, 97, "zoom_in", 7)


def test_plan_rejects_unknown_values() -> None:
    eng = _engine(FakeBackend([]))
    with pytest.raises(ValueError):
        eng.plan(100, 100, VideoRequest("wide", 3, 1, "auto"))
    with pytest.raises(ValueError):
        eng.plan(100, 100, VideoRequest("square", 3, 1, "spin"))


def test_compose_prompt_adds_camera_and_default() -> None:
    assert compose_prompt("a cat  smiles", "pan_left") == "a cat smiles, slow camera pan to the left"
    assert compose_prompt("", "zoom_in").startswith("natural subtle motion")


# ------------------------------------------------------------------ make_video: success and progress
def test_success_writes_mp4_and_reports_progress(tmp_path: Path) -> None:
    notes = {0: {"stage": "rendering", "p": 0.25}, 1: {"stage": "rendering", "p": 0.6}}
    backend = FakeBackend([calls.StillRunning(), calls.StillRunning(),
                           {"ok": True, "mp4": MP4, "timings": {"infer_ms": 5}}], notes=notes)
    eng = _engine(backend)
    s = eng.plan(640, 480, VideoRequest("landscape", 3, 42, "pan_right"))
    ctx, seen = _ctx(tmp_path)
    vf = eng.make_video(_img(), "a dog runs", s, tmp_path / "o.mp4", ctx)
    assert (tmp_path / "o.mp4").read_bytes() == MP4
    assert (vf.width, vf.height, vf.fps, vf.frames, vf.duration_ms) == (768, 448, 24, 73, 3042)
    assert seen == [("rendering", 0.25), ("rendering", 0.6), ("rendering", 1.0)]
    method, kw = backend.spawned[0]
    assert method == "generate"
    assert (kw["width"], kw["height"], kw["num_frames"], kw["fps"], kw["seed"]) == (768, 448, 73, 24, 42)
    assert kw["prompt"] == "a dog runs, slow camera pan to the right"
    assert kw["end_image_png"] is None
    assert Image.open(io.BytesIO(kw["image_png"])).size == (768, 448)
    assert backend.forgotten == [kw["progress_token"]] and backend.cancelled == 0
    assert eng.last_timings == {"infer_ms": 5}


def test_keyframe_video_sends_both_frames(tmp_path: Path) -> None:
    backend = FakeBackend([{"ok": True, "mp4": MP4}])
    eng = _engine(backend)
    s = eng.plan(640, 480, VideoRequest("square", 3, 1, "auto"))
    ctx, _ = _ctx(tmp_path)
    eng.make_keyframe_video(_img(), _img(300, 300), "", s, tmp_path / "o.mp4", ctx)
    kw = backend.spawned[0][1]
    assert Image.open(io.BytesIO(kw["end_image_png"])).size == (576, 576)


def test_v3_end_image_on_the_settings_sends_both_frames(tmp_path: Path) -> None:
    """V3: the worker puts the end image on VideoSettings.end_image; make_video conditions on it."""
    backend = FakeBackend([{"ok": True, "mp4": MP4}])
    eng = _engine(backend)
    s = eng.plan(640, 480, VideoRequest("square", 3, 1, "dolly_in", intensity=80, end_image=_img(300, 300)))
    assert (s.camera, s.motion, s.intensity) == ("dolly_in", "zoom_in", 80) and s.end_image is not None
    ctx, _ = _ctx(tmp_path)
    eng.make_video(_img(), "a smile", s, tmp_path / "o.mp4", ctx)
    kw = backend.spawned[0][1]
    assert Image.open(io.BytesIO(kw["end_image_png"])).size == (576, 576)
    assert kw["prompt"] == "a smile, camera dollies in toward the face"


def test_v3_capabilities_every_camera_end_frame_no_intensity() -> None:
    from clipcart_core.video import api

    eng = _engine(FakeBackend([]))
    caps = api.capabilities_of(eng)
    assert caps.cameras == frozenset(api.CAMERAS) and caps.end_frame is True and caps.intensity is False
    assert all(c in LTX_CAMERA for c in api.CAMERAS if c != "auto")
    req = VideoRequest("square", 3, 1, "handheld", intensity=90)
    assert caps.unsupported(req, True) == ["intensity"]  # the worker renders it at 50 and logs intensity_ignored
    with pytest.raises(ValueError):
        eng.plan(640, 480, VideoRequest("square", 3, 1, "spin"))


def test_bad_progress_notes_are_ignored(tmp_path: Path) -> None:
    notes = {0: {"stage": "uploading", "p": 0.5}, 1: {"stage": "rendering", "p": "x"}, 2: "junk"}
    backend = FakeBackend([calls.StillRunning()] * 3 + [{"ok": True, "mp4": MP4}], notes=notes)
    eng = _engine(backend)
    ctx, seen = _ctx(tmp_path)
    eng.make_video(_img(), "p", eng.plan(640, 480, VideoRequest("square", 3, 1, "auto")), tmp_path / "o.mp4", ctx)
    assert seen == [("rendering", 1.0)]


# ------------------------------------------------------------------ deadlines, stop, Ctrl-C
def test_local_deadline_cancels_remote_and_is_timeout(tmp_path: Path) -> None:
    clock = FakeClock()
    backend = FakeBackend([calls.StillRunning()], clock=clock, tick=1.0)
    eng = _engine(backend)
    ctx, _ = _ctx(tmp_path, seconds=5, clock=clock)
    with pytest.raises(api.VideoTimeout) as ei:
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, clock=clock, environ=ON)
    assert ei.value.code == "TIMEOUT" and ei.value.retryable
    assert backend.cancelled == 1 and backend.waits == 5
    assert eng is not None


def test_cap_shorter_than_deadline(tmp_path: Path) -> None:
    clock = FakeClock()
    backend = FakeBackend([calls.StillRunning()], clock=clock, tick=1.0)
    ctx, _ = _ctx(tmp_path, seconds=600, clock=clock)
    with pytest.raises(api.VideoTimeout):
        calls.run_remote(backend, "generate", {}, ctx, cap_s=3, clock=clock, environ=ON)
    assert backend.cancelled == 1 and backend.waits == 3


def test_expired_deadline_never_spawns(tmp_path: Path) -> None:
    clock = FakeClock()
    backend = FakeBackend([{"ok": True}])
    ctx, _ = _ctx(tmp_path, seconds=1, clock=clock)
    clock.t = 2
    with pytest.raises(api.VideoTimeout):
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, clock=clock, environ=ON)
    assert backend.spawned == []


def test_stop_cancels_remote(tmp_path: Path) -> None:
    backend = FakeBackend([calls.StillRunning()])
    ctx, _ = _ctx(tmp_path, stop=lambda: True)
    with pytest.raises(api.VideoStopped):
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, environ=ON)
    assert backend.cancelled == 1


def test_keyboard_interrupt_cancels_remote(tmp_path: Path) -> None:
    backend = FakeBackend([calls.StillRunning(), KeyboardInterrupt()])
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(KeyboardInterrupt):
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, environ=ON)
    assert backend.cancelled == 1 and len(backend.forgotten) == 1


def test_progress_error_does_not_fail_the_call(tmp_path: Path) -> None:
    class Flaky(FakeBackend):
        def progress(self, token: str) -> Any:
            raise OSError("dict down")

        def forget(self, token: str) -> None:
            raise OSError("dict down")

    backend = Flaky([calls.StillRunning(), {"ok": True, "x": 1}])
    ctx, _ = _ctx(tmp_path)
    assert calls.run_remote(backend, "m", {}, ctx, cap_s=100, environ=ON) == {"ok": True, "x": 1}


# ------------------------------------------------------------------ Modal errors -> existing codes
@pytest.mark.parametrize(("raised", "cls", "reason"), [
    (calls.RemoteTimedOut(), api.VideoTimeout, "remote_timeout"),
    (calls.RemoteUnavailable("modal_unreachable"), api.EngineUnavailable, "modal_unreachable"),
    (calls.RemoteUnavailable("remote_crashed"), api.EngineUnavailable, "remote_crashed"),
])
def test_wait_errors_map_to_retryable(tmp_path: Path, raised: Exception, cls: type, reason: str) -> None:
    backend = FakeBackend([raised])
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(cls) as ei:
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, environ=ON)
    assert ei.value.retryable and ei.value.reason == reason
    assert backend.cancelled == 0  # the call is already over


def test_spawn_error_is_engine_unavailable(tmp_path: Path) -> None:
    backend = FakeBackend([], spawn_error=calls.RemoteUnavailable("modal_app_missing"))
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(api.EngineUnavailable) as ei:
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, environ=ON)
    assert ei.value.reason == "modal_app_missing"


@pytest.mark.parametrize(("result", "cls", "code", "retryable"), [
    ({"ok": False, "code": "GPU_OUT_OF_MEMORY", "reason": "cuda_oom"}, api.GpuOutOfMemory, "GPU_OUT_OF_MEMORY", True),
    ({"ok": False, "code": "TIMEOUT", "reason": "remote_soft_deadline"}, api.VideoTimeout, "TIMEOUT", True),
    ({"ok": False, "code": "ENGINE_UNAVAILABLE", "reason": "weights_missing"}, api.EngineUnavailable,
     "ENGINE_UNAVAILABLE", True),
    ({"ok": False, "code": "VALIDATION_FAILED", "reason": "bad_size"}, api.EngineFailed, "INTERNAL", False),
    ({"ok": False, "code": "INTERNAL", "reason": "infer_failed:RuntimeError"}, api.EngineFailed, "INTERNAL", False),
    ({"ok": False}, api.EngineFailed, "INTERNAL", False),
    ("not a dict", api.EngineFailed, "INTERNAL", False),
])
def test_remote_error_codes(tmp_path: Path, result: Any, cls: type, code: str, retryable: bool) -> None:
    backend = FakeBackend([result])
    eng = _engine(backend)
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(cls) as ei:
        eng.make_video(_img(), "p", eng.plan(640, 480, VideoRequest("square", 3, 1, "auto")), tmp_path / "o.mp4", ctx)
    assert ei.value.code == code and ei.value.retryable is retryable
    assert not (tmp_path / "o.mp4").exists()


def test_remote_free_text_never_reaches_the_user_message(tmp_path: Path) -> None:
    backend = FakeBackend([{"ok": False, "code": "INTERNAL", "reason": "x" * 500, "detail": "secret prompt"}])
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(api.EngineFailed) as ei:
        calls.run_remote(backend, "generate", {}, ctx, cap_s=100, environ=ON)
    assert len(ei.value.reason) <= 80 and "secret" not in ei.value.message


@pytest.mark.parametrize("mp4", [b"", b"not an mp4" * 20, None, 123])
def test_unreadable_remote_video_is_final(tmp_path: Path, mp4: Any) -> None:
    backend = FakeBackend([{"ok": True, "mp4": mp4}])
    eng = _engine(backend)
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(api.EngineFailed) as ei:
        eng.make_video(_img(), "p", eng.plan(640, 480, VideoRequest("square", 3, 1, "auto")), tmp_path / "o.mp4", ctx)
    assert ei.value.reason == "bad_remote_video"


def test_oversized_remote_video_is_final(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("clipcart_core.video.ltx_modal.MAX_VIDEO_BYTES", 100)
    backend = FakeBackend([{"ok": True, "mp4": MP4}])
    eng = _engine(backend)
    ctx, _ = _ctx(tmp_path)
    with pytest.raises(api.EngineFailed) as ei:
        eng.make_video(_img(), "p", eng.plan(640, 480, VideoRequest("square", 3, 1, "auto")), tmp_path / "o.mp4", ctx)
    assert ei.value.reason == "video_too_large"


def test_ltx_13b_engine_is_the_same_engine_on_its_own_class():
    from clipcart_core.video import ltx_modal, registry

    class Backend:
        def __init__(self) -> None:
            self.checked = 0

        def check(self) -> None:
            self.checked += 1

    eng = ltx_modal.LtxModal13Engine(backend=Backend())
    assert (eng.name, eng.version, eng.cls_name) == ("ltx13_modal", "0.9.8-13b-distilled", "LtxVideo13B")
    assert eng.remote_cap_s == ltx_modal.REMOTE_CAP_13B_S == 1080.0
    assert eng.capabilities == ltx_modal.LtxModalEngine.capabilities and eng.needs_gpu is False
    assert registry.ENGINES["ltx13_modal"] == "clipcart_core.video.ltx_modal:LtxModal13Engine"
    assert ltx_modal.LtxModalEngine.cls_name == "LtxVideo" and ltx_modal.LtxModalEngine.remote_cap_s == 780.0


def test_ltx_2_5_engine_is_the_same_engine_on_its_own_class_start_frame_only():
    from clipcart_core.video import ltx_modal, registry

    class Backend:
        def check(self) -> None:
            pass

    eng = ltx_modal.LtxModal25Engine(backend=Backend())
    assert (eng.name, eng.version, eng.cls_name) == ("ltx25_modal", "2.5-22b-distilled", "LtxVideo25")
    assert eng.remote_cap_s == ltx_modal.REMOTE_CAP_25_S == 1680.0 and eng.needs_gpu is False
    assert eng.capabilities.end_frame is False and ltx_modal.LtxModalEngine.capabilities.end_frame is True
    assert eng.capabilities.cameras == ltx_modal.LtxModalEngine.capabilities.cameras
    assert registry.ENGINES["ltx25_modal"] == "clipcart_core.video.ltx_modal:LtxModal25Engine"
