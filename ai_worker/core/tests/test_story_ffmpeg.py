"""Story joins and frame sampling through a real ffmpeg (all `ffmpeg`-marked: skipped without ffmpeg unless
CLIPCART_REQUIRE_FFMPEG=1, which CI sets). Tiny synthetic clips (96x64, 24 fps, 30-60 frames) keep every test
to a few seconds: normalise -> dissolve -> concat -> final with exact frame counts, the audio rules, the lutrgb
clamp, and the shapes frames.py returns."""

from __future__ import annotations

import math
import struct
import subprocess
from pathlib import Path

import numpy as np
import pytest

from clipcart_core.talking import av
from clipcart_core.talking.wav import write_pcm16
from clipcart_core.timing import Deadline
from clipcart_core.video import api, coherency, ffmpeg, frames, joins

pytestmark = pytest.mark.ffmpeg

W, H, FPS = 96, 64, 24
TESTSRC = f"testsrc2=size={W}x{H}:rate={FPS}"


def _ctx(tmp: Path) -> api.RunContext:
    return api.RunContext(on_progress=lambda s, f: None, deadline=Deadline(120), should_stop=lambda: False,
                          tmp_dir=tmp)


@pytest.fixture
def tools() -> ffmpeg.Tools:
    return ffmpeg.find_tools()


@pytest.fixture
def encoder(tools: ffmpeg.Tools) -> str:
    return ffmpeg.check_ffmpeg(tools)


def _clip(tmp: Path, name: str, source: str, n: int, encoder: str, tools: ffmpeg.Tools) -> Path:
    out = tmp / name
    ffmpeg.run_ffmpeg(["-f", "lavfi", "-i", source, "-frames:v", str(n), "-c:v", encoder, "-pix_fmt", "yuv420p",
                       "-an", str(out)], n, _ctx(tmp), tools=tools)
    return out


def _color(c: str) -> str:
    return f"color=c={c}:size={W}x{H}:rate={FPS}"


def _sine(path: Path, seconds: float, rate: int = 22050) -> None:
    n = int(seconds * rate)
    pcm = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 220 * i / rate))) for i in range(n))
    write_pcm16(path, pcm, rate)


def _frames(path: Path, tools: ffmpeg.Tools) -> int | None:
    """The frames a player really gets: the container's count must equal the DECODED count (an mp4 edit list can
    mark the last frame "discard": the container then says 28 while a decoder shows 27)."""
    n = ffmpeg.probe(path, tools)["frames"]
    r = subprocess.run([tools.ffprobe, "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
                        "stream=nb_read_frames", "-of", "csv=p=0", str(path)], capture_output=True, text=True,
                       check=True, timeout=120)
    assert int(r.stdout.strip()) == n, (path.name, n, r.stdout)
    return n


def test_this_ffmpeg_has_every_filter_the_joins_use(tools):
    assert joins.REQUIRED_FILTERS <= ffmpeg.list_filters(tools)


@pytest.mark.parametrize("voice_s", [None, 2.0, 9.0])  # none, shorter than the video (padded), longer (cut)
def test_three_clips_cut_dissolve_continue_into_one_story(tmp_path, tools, encoder, voice_s):
    work = tmp_path / "work"
    work.mkdir()
    srcs = [_clip(tmp_path, "a.mp4", TESTSRC, 60, encoder, tools),
            _clip(tmp_path, "b.mp4", _color("0x406080"), 60, encoder, tools),
            _clip(tmp_path, "c.mp4", TESTSRC, 60, encoder, tools)]
    plans = joins.plan_clips([60, 60, 60], ["cut", "dissolve", "continue"], FPS)
    assert [p.body for p in plans] == [36, 42, 53]
    gains = [coherency.IDENTITY, coherency.Gains((1.1, 0.95, 1.0), (-6.0, 4.0, 0.0)), coherency.IDENTITY]
    ctx = _ctx(work)
    outs = []
    for k, (src, plan) in enumerate(zip(srcs, plans, strict=True)):
        o = joins.piece_outs(work, k, plan)
        ffmpeg.run_ffmpeg(joins.normalise_args(src, plan, W, H, FPS, gains[k], o, encoder), plan.kept, ctx,
                          tools=tools)
        sizes = {"head": plan.head_d, "body": plan.body, "tail": plan.tail_d}
        assert {p: _frames(path, tools) for p, path in o.items()} == {p: sizes[p] for p in o}
        outs.append(o)
    x1 = joins.dissolve_out(work, 1)
    ffmpeg.run_ffmpeg(joins.dissolve_args(outs[0]["tail"], outs[1]["head"], x1, W, H, FPS, 12, encoder), 12, ctx,
                      tools=tools)
    assert _frames(x1, tools) == 12
    order = joins.concat_order(plans, outs, {1: x1})
    lst = work / "list.txt"
    lst.write_bytes(joins.concat_list(order, joins.concat_frames(plans), FPS).encode("ascii"))
    wav = None
    if voice_s is not None:
        wav = tmp_path / "v.wav"
        _sine(wav, voice_s)
    out = tmp_path / "story.mp4"
    total = joins.total_frames(plans)
    assert total == 36 + 12 + 42 + 53
    args, n = joins.final_args(lst, wav, out, total, FPS, joins.video_kbps(total / FPS), encoder)
    ffmpeg.run_ffmpeg(args, n, ctx, tools=tools)
    info = ffmpeg.probe(out, tools)
    assert info["frames"] == n == total
    assert ffmpeg.output_problems(info, W, H, FPS, n / FPS, ffmpeg.moov_before_mdat(out), api.MAX_VIDEO_BYTES) == []
    ainfo = av.probe_audio(out)
    if voice_s is None:
        assert ainfo is None
    else:
        assert av.audio_problems(ainfo, n / FPS) == []


def test_lutrgb_clamps_instead_of_wrapping(tmp_path, tools, encoder):
    ctx = _ctx(tmp_path)
    plan = joins.plan_clips([30], ["cut"], FPS)[0]
    for colour, gains, check in (
        ("white", coherency.Gains((1.25, 1.25, 1.25), (0.0, 0.0, 0.0)), lambda px: px.min() >= 245),
        ("black", coherency.Gains((1.0, 1.0, 1.0), (-30.0, -30.0, -30.0)), lambda px: px.max() <= 10),
    ):
        src = _clip(tmp_path, f"{colour}.mp4", _color(colour), 30, encoder, tools)
        o = {"body": tmp_path / f"{colour}-body.mp4"}
        ffmpeg.run_ffmpeg(joins.normalise_args(src, plan, W, H, FPS, gains, o, encoder), plan.kept, ctx, tools=tools)
        (px,) = frames.sample_rgb(o["body"], [5], ctx, tools=tools)
        assert check(px), (colour, int(px.min()), int(px.max()))


def test_sample_helpers_shapes_and_motion(tmp_path, tools, encoder):
    ctx = _ctx(tmp_path)
    moving = _clip(tmp_path, "moving.mp4", TESTSRC, 30, encoder, tools)
    still = _clip(tmp_path, "still.mp4", _color("gray"), 30, encoder, tools)
    grey = frames.sample_grey(moving, ctx, tools=tools)
    assert grey.dtype == np.uint8 and grey.shape == (30, round(160 * H / W), 160)
    assert not coherency.motion_stats(grey).frozen
    assert coherency.motion_stats(frames.sample_grey(still, ctx, tools=tools)).frozen
    rgb = frames.sample_rgb(moving, [15, 0, 99], ctx, tools=tools)
    assert [f.shape for f in rgb] == [(H, W, 3)] * 3 and all(f.dtype == np.uint8 for f in rgb)
    assert not np.array_equal(rgb[0], rgb[1])
    (last,) = frames.sample_rgb(moving, [29], ctx, tools=tools)
    assert np.array_equal(rgb[2], last)  # an index past the end reads the last frame
    img = frames.last_frame(moving, 30, ctx, tools=tools)
    assert img.mode == "RGB" and img.size == (W, H)
    assert np.array_equal(np.asarray(img), last)
