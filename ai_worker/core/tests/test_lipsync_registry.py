"""The lip-sync interface and registry: no setting of its own (it follows the video engine), "none" is a free
pass-through for CI and Ken Burns workers, and every engine has the contract's shape."""

from __future__ import annotations

import inspect

import pytest

from clipcart_core.lipsync import api, registry
from clipcart_core.lipsync.latentsync_modal import LatentSyncModal
from fake_remote import FakeBackend

MP4 = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 200


@pytest.mark.parametrize(("video", "lipsync"), [
    ("ltx_modal", "latentsync_modal"), (" ltx_modal ", "latentsync_modal"), ("kenburns", "none"), ("", "none"),
    (None, "none"), ("something_else", "none"),
])
def test_the_lipsync_engine_follows_the_video_engine(video, lipsync) -> None:
    assert registry.engine_for_video_engine(video) == lipsync
    assert lipsync in registry.ENGINES


def test_none_is_a_pass_through() -> None:
    eng = registry.load_engine("none")
    assert eng.name == "none"
    eng.check()
    res = eng.sync(MP4, b"RIFF" + b"\x00" * 60, speaker_embedding=None, fps=25, seed=1, should_stop=lambda: False)
    assert res == api.LipSyncResult(video_mp4=MP4, face_found=False, match=None)


def test_unknown_engine_names_the_known_ones() -> None:
    with pytest.raises(ValueError, match="latentsync_modal"):
        registry.load_engine("wav2lip")


def test_loading_latentsync_modal_never_imports_torch_or_modal() -> None:
    import subprocess
    import sys

    code = ("import sys; from clipcart_core.lipsync import registry; e = registry.load_engine('latentsync_modal'); "
            "print(e.name, 'torch' in sys.modules, 'modal' in sys.modules)")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, timeout=60, text=True)
    assert out.returncode == 0, out.stderr
    assert out.stdout.split() == ["latentsync_modal", "False", "False"]


def test_errors_carry_a_contract_code() -> None:
    assert api.CODES == ("no_face", "validation_failed", "gpu_oom", "timeout", "engine_unavailable", "modal_limit",
                         "stopped")
    e = api.LipSyncError("no_face", "face_lost")
    assert (e.code, e.reason) == ("no_face", "face_lost")
    assert api.LipSyncError("bogus").code == "engine_unavailable"  # never an unknown code
    assert api.LipSyncError("timeout").reason == "timeout"


@pytest.mark.parametrize("engine", [registry.NoLipSync(), LatentSyncModal(backend=FakeBackend([]), environ={})])
def test_every_engine_has_the_contract_signature(engine) -> None:
    want = inspect.signature(api.LipSyncEngine.sync)
    got = inspect.signature(type(engine).sync)
    assert list(got.parameters) == list(want.parameters)
    for name, p in want.parameters.items():
        assert got.parameters[name].kind == p.kind, name
    assert got.parameters["on_progress"].default is None
    assert isinstance(engine.name, str) and callable(engine.check)


def test_ltx_13b_gets_the_same_lip_sync():
    from clipcart_core.lipsync import registry as lr

    assert lr.engine_for_video_engine("ltx13_modal") == "latentsync_modal"


def test_ltx_2_5_gets_the_same_lip_sync():
    from clipcart_core.lipsync import registry as lr

    assert lr.engine_for_video_engine("ltx25_modal") == "latentsync_modal"
