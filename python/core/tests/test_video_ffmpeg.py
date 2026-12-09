"""Real ffmpeg runs of the Ken Burns placeholder (marker `ffmpeg`: skipped without ffmpeg unless
CLIPCART_REQUIRE_FFMPEG=1, which CI sets)."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

import imgutil
from clipcart_core.timing import Deadline
from clipcart_core.video import api, ffmpeg
from clipcart_core.video.kenburns import KenBurnsEngine

pytestmark = pytest.mark.ffmpeg


def _ctx(tmp: Path, seconds: float = 60.0, stop=lambda: False, seen: list[tuple[str, float]] | None = None):
    seen = seen if seen is not None else []
    return api.RunContext(on_progress=lambda s, f: seen.append((s, f)), deadline=Deadline(seconds),
                          should_stop=stop, tmp_dir=tmp)


def test_check_finds_an_h264_encoder() -> None:
    assert ffmpeg.check_ffmpeg() in ("libx264", "libopenh264")


def test_real_render_square_3s(tmp_path: Path) -> None:
    eng = KenBurnsEngine()
    eng.check()
    img = Image.fromarray(imgutil.face_like_rgb(900, 700))
    settings = eng.plan(900, 700, "square", 3, "zoom_out", 1)
    seen: list[tuple[str, float]] = []
    out = tmp_path / "out.mp4"
    vf = eng.make_video(img, "ignored prompt", settings, out, _ctx(tmp_path, seen=seen))
    assert (vf.width, vf.height, vf.fps, vf.frames, vf.duration_ms) == (768, 768, 24, 72, 3000)
    info = ffmpeg.probe(out)
    assert info["codec"] == "h264" and info["pix_fmt"] == "yuv420p"
    assert (info["width"], info["height"]) == (768, 768)
    assert info["frames"] == 72
    assert abs(info["duration_s"] - 3.0) <= 0.05
    assert ffmpeg.moov_before_mdat(out)
    assert out.stat().st_size < 2 * 1024 * 1024
    assert ffmpeg.first_box(out.read_bytes()[:8]) == b"ftyp"
    assert ffmpeg.output_problems(info, 768, 768, 24, 3, True, api.MAX_VIDEO_BYTES) == []
    fractions = [f for s, f in seen if s == "rendering"]
    assert fractions and fractions[-1] == 1.0
    assert fractions == sorted(fractions)
    poster = tmp_path / "poster.png"
    ffmpeg.extract_poster(out, poster)
    with Image.open(poster) as p:
        assert p.size == (768, 768)


@pytest.mark.parametrize("motion", ["zoom_in", "pan_left", "pan_right"])
def test_every_motion_renders(tmp_path: Path, motion: str) -> None:
    eng = KenBurnsEngine()
    eng.check()
    s = eng.plan(640, 480, "landscape", 3, motion, 1)
    out = tmp_path / "o.mp4"
    eng.make_video(Image.fromarray(imgutil.face_like_rgb(640, 480)), "", s, out, _ctx(tmp_path))
    info = ffmpeg.probe(out)
    assert (info["width"], info["height"], info["frames"]) == (1024, 576, 72)


class _Capture:
    def __init__(self) -> None:
        self.procs: list[Any] = []

    def __call__(self, *a: Any, **kw: Any) -> Any:
        p = subprocess.Popen(*a, **kw)
        self.procs.append(p)
        return p


SLOW_ARGS = ["-f", "lavfi", "-i", "testsrc2=duration=120:size=1280x720:rate=30", "-c:v", "libx264",
             "-preset", "veryslow", "-f", "mp4"]


def test_deadline_kills_ffmpeg(tmp_path: Path) -> None:
    cap = _Capture()
    with pytest.raises(api.VideoTimeout):
        ffmpeg.run_ffmpeg([*SLOW_ARGS, str(tmp_path / "slow.mp4")], 3600, _ctx(tmp_path, seconds=0.05), popen=cap)
    assert len(cap.procs) == 1 and cap.procs[0].poll() is not None


def test_should_stop_kills_ffmpeg(tmp_path: Path) -> None:
    cap = _Capture()
    calls = {"n": 0}

    def stop() -> bool:
        calls["n"] += 1
        return calls["n"] >= 2

    with pytest.raises(api.VideoStopped):
        ffmpeg.run_ffmpeg([*SLOW_ARGS, str(tmp_path / "slow.mp4")], 3600, _ctx(tmp_path, stop=stop), popen=cap)
    assert cap.procs[0].poll() is not None


def test_nonzero_exit_is_engine_failed(tmp_path: Path) -> None:
    with pytest.raises(api.EngineFailed) as ei:
        ffmpeg.run_ffmpeg(["-i", str(tmp_path / "missing.png"), str(tmp_path / "o.mp4")], 10, _ctx(tmp_path))
    assert ei.value.reason == "encode_failed" and not ei.value.retryable


def test_truncated_mp4_fails_probe(tmp_path: Path) -> None:
    eng = KenBurnsEngine()
    eng.check()
    out = tmp_path / "o.mp4"
    eng.make_video(Image.fromarray(imgutil.face_like_rgb(300, 300)), "", eng.plan(300, 300, "square", 3, "auto", 1),
                   out, _ctx(tmp_path))
    cut = tmp_path / "cut.mp4"
    cut.write_bytes(out.read_bytes()[:100])
    with pytest.raises(api.EngineFailed):
        ffmpeg.probe(cut)


@pytest.mark.parametrize("exc", [KeyboardInterrupt(), RuntimeError("progress callback bug")])
def test_any_exception_during_a_render_kills_ffmpeg(tmp_path: Path, exc: BaseException) -> None:
    """A second Ctrl-C (KeyboardInterrupt) or any error while ffmpeg runs must never leave ffmpeg behind."""
    cap = _Capture()

    def on_progress(stage: str, f: float) -> None:
        raise exc

    ctx = api.RunContext(on_progress=on_progress, deadline=Deadline(60), should_stop=lambda: False, tmp_dir=tmp_path)
    with pytest.raises(type(exc)):
        ffmpeg.run_ffmpeg([*SLOW_ARGS, str(tmp_path / "slow.mp4")], 3600, ctx, popen=cap)
    assert len(cap.procs) == 1 and cap.procs[0].poll() is not None


def test_kill_tree_ends_a_process_and_its_children(tmp_path: Path) -> None:
    import sys

    marker = tmp_path / "child.pid"
    code = (
        "import subprocess, sys, time, pathlib\n"
        f"c = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])\n"
        f"pathlib.Path(r'{marker}').write_text(str(c.pid))\n"
        "time.sleep(120)\n"
    )
    parent = subprocess.Popen([sys.executable, "-c", code])
    for _ in range(100):
        if marker.exists() and marker.read_text():
            break
        import time

        time.sleep(0.1)
    child_pid = int(marker.read_text())
    ffmpeg.kill_tree(parent)
    assert parent.poll() is not None
    psutil = pytest.importorskip("psutil")  # a transitive dependency; skipped without it

    for _ in range(50):
        if not psutil.pid_exists(child_pid) or psutil.Process(child_pid).status() == psutil.STATUS_ZOMBIE:
            break
        import time

        time.sleep(0.1)
    assert not psutil.pid_exists(child_pid) or psutil.Process(child_pid).status() == psutil.STATUS_ZOMBIE
