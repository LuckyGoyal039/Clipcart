"""latentsync_modal against a fake Modal backend (no network, no money).

Covers: the opt-in guard, input checks before any spawn, the remote call's arguments, progress, stop (cancels
the remote call), every Modal error and remote error code mapped to the lip-sync contract's codes, and the
returned mp4 / face checks.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import pytest

from clipcart_core.lipsync import latentsync_modal as ls
from clipcart_core.lipsync.api import LipSyncError
from clipcart_core.remote import calls
from fake_remote import FakeBackend

ON = {"CLIPCART_REAL_MODELS": "1"}
MP4 = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 200
OUT = b"\x00\x00\x00\x18ftypisom" + b"\x01" * 300
WAV = b"RIFF" + b"\x00" * 100
EMB = [0.01] * 512


def _engine(backend: Any, env: Mapping[str, str] = ON) -> ls.LatentSyncModal:
    return ls.LatentSyncModal(backend=backend, environ=env)


def _sync(backend: Any, env: Mapping[str, str] = ON, stop=lambda: False, **kw: Any):
    seen: list[float] = []
    args = {"video_mp4": MP4, "wav": WAV, "speaker_embedding": EMB, "fps": 25, "seed": 7}
    args.update(kw)
    video, wav = args.pop("video_mp4"), args.pop("wav")
    res = _engine(backend, env).sync(video, wav, should_stop=stop, on_progress=seen.append, **args)
    return res, seen


def _code(fn) -> tuple[str, str]:
    with pytest.raises(LipSyncError) as ei:
        fn()
    return ei.value.code, ei.value.reason


# ------------------------------------------------------------------ opt-in and check
@pytest.mark.parametrize("env", [{}, {"CLIPCART_REAL_MODELS": "0"}, {"CLIPCART_ALLOW_PAID": "1"}])
def test_without_opt_in_nothing_is_spawned(env: dict) -> None:
    backend = FakeBackend([{"ok": True, "mp4": OUT}])
    assert _code(lambda: _engine(backend, env).check()) == ("engine_unavailable", "real_models_disabled")
    assert _code(lambda: _sync(backend, env)) == ("engine_unavailable", "real_models_disabled")
    assert backend.spawned == []


@pytest.mark.parametrize(("reason", "code"), [("modal_app_missing", "engine_unavailable"),
                                              ("modal_limit", "modal_limit")])
def test_check_maps_modal_trouble(reason: str, code: str) -> None:
    backend = FakeBackend([], check_error=calls.RemoteUnavailable(reason))
    assert _code(lambda: _engine(backend).check()) == (code, reason)


def test_check_ok_with_opt_in() -> None:
    _engine(FakeBackend([])).check()


# ------------------------------------------------------------------ inputs
@pytest.mark.parametrize("kw", [
    {"video_mp4": b"not an mp4" * 20}, {"video_mp4": b""}, {"wav": b"RIFF"}, {"wav": b"OggS" + b"\x00" * 100},
    {"fps": 24}, {"speaker_embedding": [0.1] * 511}, {"speaker_embedding": [float("nan")] * 512},
    {"speaker_embedding": ["x"] * 512},
])
def test_bad_inputs_are_refused_before_any_spawn(kw: dict) -> None:
    backend = FakeBackend([{"ok": True, "mp4": OUT}])
    assert _code(lambda: _sync(backend, **kw))[0] == "validation_failed"
    assert backend.spawned == []


# ------------------------------------------------------------------ success
def test_success_returns_the_synced_clip_and_the_match() -> None:
    backend = FakeBackend([calls.StillRunning(), calls.StillRunning(),
                           {"ok": True, "mp4": OUT, "frames": 161, "face": {"found": True, "match": 0.61,
                                                                            "box": [1, 2, 3, 4]},
                            "timings": {"infer_ms": 9}}],
                          notes={0: {"stage": "rendering", "p": 0.1}, 1: {"stage": "rendering", "p": 0.5}})
    res, seen = _sync(backend)
    assert res.video_mp4 == OUT and res.face_found is True and res.match == pytest.approx(0.61)
    method, kw = backend.spawned[0]
    assert method == "sync" and kw["video_mp4"] == MP4 and kw["wav"] == WAV and kw["fps"] == 25 and kw["seed"] == 7
    assert kw["speaker_emb"] == EMB and isinstance(kw["progress_token"], str)
    assert seen == [0.1, 0.5, 1.0]
    assert backend.cancelled == 0 and len(backend.forgotten) == 1


def test_no_embedding_and_an_odd_match_value() -> None:
    backend = FakeBackend([{"ok": True, "mp4": OUT, "face": {"found": True, "match": "n/a"}}])
    res, _ = _sync(backend, speaker_embedding=None)
    assert backend.spawned[0][1]["speaker_emb"] is None and res.match is None


def test_a_bad_remote_video_is_validation_failed() -> None:
    assert _code(lambda: _sync(FakeBackend([{"ok": True, "mp4": b"junk"}])))[0] == "validation_failed"
    assert _code(lambda: _sync(FakeBackend([{"ok": True}])))[0] == "validation_failed"


# ------------------------------------------------------------------ errors
@pytest.mark.parametrize(("remote", "code"), [
    ("NO_FACE", "no_face"), ("VALIDATION_FAILED", "validation_failed"), ("GPU_OUT_OF_MEMORY", "gpu_oom"),
    ("TIMEOUT", "timeout"), ("ENGINE_UNAVAILABLE", "engine_unavailable"), ("INTERNAL", "validation_failed"),
])
def test_remote_codes_map_to_contract_codes(remote: str, code: str) -> None:
    backend = FakeBackend([{"ok": False, "code": remote, "reason": "face_lost"}])
    assert _code(lambda: _sync(backend)) == (code, "face_lost")


@pytest.mark.parametrize(("step", "code"), [
    (calls.RemoteTimedOut(), "timeout"),
    (calls.RemoteUnavailable("modal_limit"), "modal_limit"),
    (calls.RemoteUnavailable("remote_crashed"), "engine_unavailable"),
])
def test_modal_errors_map_to_contract_codes(step: Exception, code: str) -> None:
    assert _code(lambda: _sync(FakeBackend([step])))[0] == code


def test_spawn_refused_is_engine_unavailable() -> None:
    backend = FakeBackend([], spawn_error=calls.RemoteUnavailable("modal_unreachable"))
    assert _code(lambda: _sync(backend)) == ("engine_unavailable", "modal_unreachable")


def test_stop_cancels_the_remote_call() -> None:
    backend = FakeBackend([calls.StillRunning()])
    assert _code(lambda: _sync(backend, stop=lambda: True))[0] == "stopped"
    assert backend.cancelled == 1


def test_remote_cap_is_startup_plus_timeout_plus_slack() -> None:
    assert ls.REMOTE_CAP_S == 300.0 + 600.0 + 60.0
    assert ls.FPS == 25 and ls.CLS_NAME == "LipSync"
