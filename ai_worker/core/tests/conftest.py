"""Core test fixtures. The socket guard, offline env and empty models dir come from ai_worker/conftest.py."""

from __future__ import annotations

from pathlib import Path

import pytest

import fakes
import imgutil


@pytest.fixture
def world() -> fakes.FakeWorld:
    return fakes.FakeWorld()


@pytest.fixture
def fake_faces(world: fakes.FakeWorld) -> fakes.FakeFaceAnalyzer:
    return fakes.FakeFaceAnalyzer(world)


@pytest.fixture
def fake_engine(world: fakes.FakeWorld) -> fakes.FakeEngine:
    return fakes.FakeEngine(world)


@pytest.fixture
def ref_png() -> bytes:
    return imgutil.face_png(512, 512, seed=1)


@pytest.fixture(scope="session")
def tiny_root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return tmp_path_factory.mktemp("tiny")


@pytest.fixture(scope="session")
def tiny_ip_checkpoint(tiny_root: Path) -> Path:
    import tiny_pipeline

    pipe = tiny_pipeline.build_instantid_pipeline(tiny_root / "ckpt-build")
    return tiny_pipeline.write_ip_checkpoint(tiny_root / "ip-adapter.bin", pipe.unet)


@pytest.fixture(scope="session")
def tiny_engine(tiny_root: Path, tiny_ip_checkpoint: Path):
    import tiny_pipeline

    from clipcart_core.engine import SdxlInstantIdEngine

    pipe = tiny_pipeline.build_instantid_pipeline(tiny_root / "engine")
    return SdxlInstantIdEngine.from_pipeline(pipe, tiny_ip_checkpoint, "cpu")


@pytest.fixture(autouse=True)
def _ffmpeg_gate(request):
    """`ffmpeg`-marked tests skip when ffmpeg/ffprobe are missing; CLIPCART_REQUIRE_FFMPEG=1 (CI) fails them instead."""
    if request.node.get_closest_marker("ffmpeg") is None:
        return
    import os
    import shutil

    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        return
    if os.environ.get("CLIPCART_REQUIRE_FFMPEG") == "1":
        pytest.fail("ffmpeg/ffprobe not on PATH and CLIPCART_REQUIRE_FFMPEG=1")
    pytest.skip("ffmpeg/ffprobe not on PATH")


@pytest.fixture(autouse=True)
def _sapi_gate(request):
    """`sapi`-marked tests need Windows, comtypes and the David/Zira desktop voices. They skip otherwise;
    CLIPCART_REQUIRE_SAPI=1 (the laptop run) fails them instead. CI never selects them."""
    if request.node.get_closest_marker("sapi") is None:
        return
    import os
    import sys

    why = None
    if sys.platform != "win32":
        why = "not Windows"
    else:
        try:
            import comtypes  # noqa: F401
        except ImportError:
            why = "comtypes is not installed"
    if why is None:
        return
    if os.environ.get("CLIPCART_REQUIRE_SAPI") == "1":
        pytest.fail(f"SAPI tests required but {why}")
    pytest.skip(why)
