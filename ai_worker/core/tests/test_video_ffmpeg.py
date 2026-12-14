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
from clipcart_core.video import kenburns as kb
from clipcart_core.video.kenburns import KenBurnsEngine

pytestmark = pytest.mark.ffmpeg


def _ctx(tmp: Path, seconds: float = 60.0, stop=lambda: False, seen: list[tuple[str, float]] | None = None):
    seen = seen if seen is not None else []
    return api.RunContext(on_progress=lambda s, f: seen.append((s, f)), deadline=Deadline(seconds),
                          should_stop=stop, tmp_dir=tmp)


def test_check_finds_an_h264_encoder() -> None:
    assert ffmpeg.check_ffmpeg() in ("libx264", "libopenh264")


def _req(camera: str, aspect: str = "square", duration: int = 3, intensity: int = 50, seed: int = 1,
         end: Image.Image | None = None) -> api.VideoRequest:
    return api.VideoRequest(aspect=aspect, duration_s=duration, seed=seed, camera=camera, intensity=intensity,
                            end_image=end)


def test_list_filters_has_what_kenburns_needs() -> None:
    names = ffmpeg.list_filters()
    assert "zoompan" in names and "setsar" in names
    eng = KenBurnsEngine()
    eng.check()
    assert eng.capabilities.cameras <= set(api.CAMERAS) and "auto" in eng.capabilities.cameras


def test_real_render_square_3s(tmp_path: Path) -> None:
    eng = KenBurnsEngine()
    eng.check()
    img = Image.fromarray(imgutil.face_like_rgb(900, 700))
    settings = eng.plan(900, 700, _req("zoom_out"))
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


@pytest.mark.parametrize("camera", api.CAMERAS)
def test_every_camera_renders_at_full_intensity(tmp_path: Path, camera: str) -> None:
    eng = KenBurnsEngine()
    eng.check()
    if camera not in eng.capabilities.cameras:
        pytest.skip(f"this ffmpeg cannot render {camera}")
    s = eng.plan(640, 360, _req(camera, "landscape", intensity=100, seed=123_456))
    out = tmp_path / "o.mp4"
    eng.make_video(Image.fromarray(imgutil.face_like_rgb(640, 360)), "", s, out, _ctx(tmp_path))
    info = ffmpeg.probe(out)
    assert (info["codec"], info["pix_fmt"]) == ("h264", "yuv420p")
    assert (info["width"], info["height"], info["frames"]) == (1024, 576, 72)
    assert abs(info["duration_s"] - 3.0) <= 0.05
    assert ffmpeg.moov_before_mdat(out)


def _mean_rgb(mp4: Path, last: bool) -> tuple[float, float, float]:
    """Mean RGB of the first or the last frame, decoded to 8x8 by ffmpeg."""
    tools = ffmpeg.find_tools()
    seek = ["-sseof", "-0.05"] if last else []
    r = subprocess.run([tools.ffmpeg, "-v", "error", *seek, "-i", str(mp4), "-frames:v", "1", "-f", "rawvideo",
                        "-pix_fmt", "rgb24", "-s", "8x8", "pipe:1"], capture_output=True, timeout=60, check=True)
    px = r.stdout
    assert len(px) == 8 * 8 * 3
    return tuple(sum(px[i::3]) / 64 for i in range(3))  # type: ignore[return-value]


@pytest.mark.parametrize(("duration", "frames"), [(3, 72), (4, 96), (5, 120)])
def test_end_frame_blends_into_the_end_image(tmp_path: Path, duration: int, frames: int) -> None:
    eng = KenBurnsEngine()
    eng.check()
    if not eng.capabilities.end_frame:
        pytest.skip("this ffmpeg has no xfade")
    red = Image.new("RGB", (512, 512), (255, 0, 0))
    s = eng.plan(700, 700, _req("dolly_in", "square", duration, intensity=70, end=red))
    seen: list[tuple[str, float]] = []
    out = tmp_path / "o.mp4"
    vf = eng.make_video(Image.fromarray(imgutil.face_like_rgb(700, 700)), "", s, out, _ctx(tmp_path, seen=seen))
    assert (vf.frames, vf.duration_ms) == (frames, duration * 1000)
    info = ffmpeg.probe(out)
    assert (info["codec"], info["pix_fmt"], info["width"], info["height"]) == ("h264", "yuv420p", 768, 768)
    assert info["frames"] == frames and abs(info["duration_s"] - duration) <= 0.05
    assert ffmpeg.moov_before_mdat(out)
    r, g, b = _mean_rgb(out, last=True)
    assert r > 200 and g < 60 and b < 60, (r, g, b)
    r0, g0, b0 = _mean_rgb(out, last=False)
    assert not (r0 > 200 and g0 < 60 and b0 < 60), (r0, g0, b0)
    fractions = [f for st, f in seen if st == "rendering"]
    assert fractions and fractions == sorted(fractions) and fractions[-1] == 1.0
    assert (tmp_path / "end.png").is_file()


def test_end_image_too_small_for_the_aspect(tmp_path: Path) -> None:
    eng = KenBurnsEngine()
    eng.check()
    s = eng.plan(700, 700, _req("auto", "landscape", end=Image.new("RGB", (1, 10000))))
    with pytest.raises(api.SourceInvalid) as ei:
        eng.make_video(Image.fromarray(imgutil.face_like_rgb(700, 700)), "", s, tmp_path / "o.mp4", _ctx(tmp_path))
    assert (ei.value.reason, ei.value.code, ei.value.retryable) == ("end_source_too_small", "VALIDATION_FAILED", False)


def test_deadline_kills_the_two_input_graph(tmp_path: Path) -> None:
    eng = KenBurnsEngine()
    eng.check()
    cap = _Capture()
    real = ffmpeg.run_ffmpeg
    s = eng.plan(700, 700, _req("handheld", "landscape", 5, end=Image.new("RGB", (900, 900), (0, 0, 255))))

    class Expiring:  # time is left when ffmpeg starts, then the deadline passes at the first poll
        def remaining(self) -> float:
            return 60.0

        def expired(self) -> bool:
            return True

    ctx = api.RunContext(on_progress=lambda s_, f_: None, deadline=Expiring(), should_stop=lambda: False,  # type: ignore[arg-type]
                         tmp_dir=tmp_path)
    import unittest.mock as um

    with um.patch.object(ffmpeg, "run_ffmpeg", lambda a, n, c, tools=None: real(a, n, c, tools=tools, popen=cap)):
        with pytest.raises(api.VideoTimeout):
            eng.make_video(Image.fromarray(imgutil.face_like_rgb(700, 700)), "", s, tmp_path / "o.mp4", ctx)
    assert len(cap.procs) == 1 and cap.procs[0].poll() is not None
    assert "-filter_complex" in cap.procs[0].args


def test_a_v2_settings_object_still_renders(tmp_path: Path) -> None:
    """VideoSettings built the V2 way (motion only, no camera): the engine falls back to the motion."""
    eng = KenBurnsEngine()
    eng.check()
    s = api.VideoSettings(width=512, height=512, fps=24, frames=48, duration_s=2, motion="pan_left", seed=1)
    out = tmp_path / "o.mp4"
    eng.make_video(Image.fromarray(imgutil.face_like_rgb(600, 600)), "", s, out, _ctx(tmp_path))
    assert ffmpeg.probe(out)["frames"] == 48


class _Record:
    """A fake popen that records argv and writes a tiny file (no ffmpeg run)."""

    def __init__(self) -> None:
        self.argv: list[str] = []

    def __call__(self, argv, **kw):  # noqa: ANN001
        self.argv = list(argv)
        Path(argv[-1]).write_bytes(b"x")
        return type("P", (), {"wait": lambda self, timeout=None: 0, "poll": lambda self: 0, "kill": lambda self: None,
                              "pid": 0})()


@pytest.mark.parametrize("camera", ["handheld", "orbit_left", "crash_zoom"])
def test_prompt_and_extra_never_reach_argv(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, camera: str) -> None:
    rec = _Record()
    real = ffmpeg.run_ffmpeg
    monkeypatch.setattr(ffmpeg, "run_ffmpeg", lambda args, n, ctx, tools=None: real(args, n, ctx, tools=tools, popen=rec))
    eng = KenBurnsEngine()
    eng.check()
    s = eng.plan(600, 600, _req(camera, intensity=90, seed=77))
    s = api.VideoSettings(**{**s.__dict__, "extra": {"x": "y;z", "camera": "';[0:v]drawtext"}})
    prompt = "';[0:v]drawtext=text=x"
    eng.make_video(Image.fromarray(imgutil.face_like_rgb(600, 600)), prompt, s, tmp_path / "o.mp4", _ctx(tmp_path))
    joined = "\n".join(rec.argv)
    assert "drawtext" not in joined and "y;z" not in joined and camera not in joined
    assert rec.argv[rec.argv.index("-vf") + 1] == kb.build_filter(camera, s.width, s.height, 24, 72, intensity=90, seed=77)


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
    eng.make_video(Image.fromarray(imgutil.face_like_rgb(300, 300)), "", eng.plan(300, 300, _req("auto")),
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
