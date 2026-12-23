"""Hostile long story (core) through a real ffmpeg, on tiny 96x64 clips: a 4-clip chain with every seam kind, the
continue seam frame by frame, the dissolve really blending, odd source sizes, the voiceover pad/cut edges and the
3-minute cap. `ffmpeg`-marked (CI sets CLIPCART_REQUIRE_FFMPEG=1)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from clipcart_core.talking import av
from clipcart_core.talking.wav import write_pcm16
from clipcart_core.timing import Deadline
from clipcart_core.video import api, coherency, ffmpeg, frames, joins

pytestmark = pytest.mark.ffmpeg

W, H, FPS = 96, 64, 24


def _ctx(tmp: Path) -> api.RunContext:
    tmp.mkdir(parents=True, exist_ok=True)
    return api.RunContext(on_progress=lambda s, f: None, deadline=Deadline(120), should_stop=lambda: False,
                          tmp_dir=tmp)


@pytest.fixture
def tools() -> ffmpeg.Tools:
    return ffmpeg.find_tools()


@pytest.fixture
def encoder(tools: ffmpeg.Tools) -> str:
    return ffmpeg.check_ffmpeg(tools)


def _clip(tmp: Path, name: str, source: str, n: int, encoder: str, tools: ffmpeg.Tools, *, start: int = 0,
          size: tuple[int, int] = (W, H)) -> Path:
    """n frames of a lavfi source (from its frame `start`), near-lossless so frame comparisons mean something."""
    out = tmp / name
    vf = f"trim=start_frame={start},setpts=PTS-STARTPTS" if start else "null"
    q = ["-qp", "0"] if encoder == "libx264" else ["-b:v", "4M"]
    sep = ":" if "=" in source else "="
    ffmpeg.run_ffmpeg(["-f", "lavfi", "-i", f"{source}{sep}size={size[0]}x{size[1]}:rate={FPS}", "-vf", vf,
                       "-frames:v", str(n), "-c:v", encoder, *q, "-pix_fmt", "yuv420p", "-an", str(out)], n,
                      _ctx(tmp / f"mk-{name}"), tools=tools)
    return out


def _story(tmp: Path, srcs: list[Path], counts: list[int], js: list[str], encoder: str, tools: ffmpeg.Tools,
           *, gains: list[coherency.Gains] | None = None, wav: Path | None = None) -> tuple[Path, list, int]:
    work = tmp / "work"
    work.mkdir(exist_ok=True)
    plans = joins.plan_clips(counts, js, FPS)
    gains = gains or [coherency.IDENTITY] * len(srcs)
    outs = []
    for k, (src, plan) in enumerate(zip(srcs, plans, strict=True)):
        o = joins.piece_outs(work, k, plan)
        ffmpeg.run_ffmpeg(joins.normalise_args(src, plan, W, H, FPS, gains[k], o, encoder), plan.kept,
                          _ctx(tmp / f"n{k}"), tools=tools)
        want = {"head": plan.head_d, "body": plan.body, "tail": plan.tail_d}
        got = {p: ffmpeg.probe(path, tools)["frames"] for p, path in o.items()}
        assert got == {p: want[p] for p in o}, (k, got)
        outs.append(o)
    dissolves = {}
    for k, plan in enumerate(plans):
        if plan.head_d:
            dissolves[k] = joins.dissolve_out(work, k)
            ffmpeg.run_ffmpeg(joins.dissolve_args(outs[k - 1]["tail"], outs[k]["head"], dissolves[k], W, H, FPS,
                                                  plan.head_d, encoder), plan.head_d, _ctx(tmp / f"x{k}"), tools=tools)
            assert ffmpeg.probe(dissolves[k], tools)["frames"] == plan.head_d
    lst = work / "list.txt"
    lst.write_bytes(joins.concat_list(joins.concat_order(plans, outs, dissolves), joins.concat_frames(plans), FPS)
                    .encode("ascii"))
    out = tmp / "story.mp4"
    total = joins.total_frames(plans)
    args, n = joins.final_args(lst, wav, out, total, FPS, joins.video_kbps(total / FPS), encoder)
    ffmpeg.run_ffmpeg(args, n, _ctx(tmp / "final"), tools=tools)
    return out, plans, n


def _grey(path: Path, tmp: Path, tools: ffmpeg.Tools) -> np.ndarray:
    return frames.sample_grey(path, _ctx(tmp / "grey"), width=W, tools=tools).astype(np.float64)


def test_four_clip_chain_with_every_seam_kind_has_the_exact_frame_count(tmp_path, tools, encoder):
    srcs = [_clip(tmp_path, f"c{k}.mp4", "testsrc2", 60, encoder, tools, start=60 * k) for k in range(4)]
    out, plans, n = _story(tmp_path, srcs, [60] * 4, ["cut", "dissolve", "continue", "dissolve"], encoder, tools)
    assert [p.body for p in plans] == [36, 42, 41, 36]
    assert n == 36 + 12 + 42 + 41 + 12 + 36
    info = ffmpeg.probe(out, tools)
    assert info["frames"] == n
    assert ffmpeg.output_problems(info, W, H, FPS, n / FPS, ffmpeg.moov_before_mdat(out), api.MAX_VIDEO_BYTES) == []
    assert av.probe_audio(out) is None  # no voiceover: no audio stream at all (clip audio is never mapped)


def test_a_continue_seam_drops_the_duplicated_frame_and_keeps_the_take_moving(tmp_path, tools, encoder):
    """Clip 2 starts ON clip 1's last frame (testsrc2 frames 0..59, then 59..118). The story must show frame 59 once:
    ... 58, 59, 60, 61 ... with no repeat at the seam."""
    a = _clip(tmp_path, "a.mp4", "testsrc2", 60, encoder, tools)
    b = _clip(tmp_path, "b.mp4", "testsrc2", 60, encoder, tools, start=59)
    ref = _clip(tmp_path, "ref.mp4", "testsrc2", 120, encoder, tools)
    out, plans, n = _story(tmp_path, [a, b], [60, 60], ["cut", "continue"], encoder, tools)
    assert n == (60 - 6 - 0) + (60 - 1 - 6) == 107
    g = _grey(out, tmp_path / "o", tools)
    r = _grey(ref, tmp_path / "r", tools)
    seam = plans[0].body  # the first frame of clip 2 on the timeline (clip 1 keeps frames 6..59)
    assert seam == 54
    for t, want in ((seam - 2, 58), (seam - 1, 59), (seam, 60), (seam + 1, 61)):
        dist = [np.abs(g[t] - r[j]).mean() for j in range(r.shape[0])]
        assert int(np.argmin(dist)) == want, (t, int(np.argmin(dist)), want)


def test_a_dissolve_really_blends_from_one_clip_into_the_next(tmp_path, tools, encoder):
    black = _clip(tmp_path, "k.mp4", "color=c=black", 60, encoder, tools)
    white = _clip(tmp_path, "w.mp4", "color=c=white", 60, encoder, tools)
    out, plans, n = _story(tmp_path, [black, white], [60, 60], ["cut", "dissolve"], encoder, tools)
    g = _grey(out, tmp_path / "o", tools).mean(axis=(1, 2))
    start = plans[0].body
    ramp = g[start:start + joins.seam_frames(FPS)[1]]
    assert g[start - 1] < 40 and g[start + 12] > 215
    assert all(b >= a - 1.0 for a, b in zip(ramp, ramp[1:], strict=False)), ramp.round(1).tolist()
    assert 40 < ramp[len(ramp) // 2] < 215, ramp.round(1).tolist()  # a mid-dissolve frame is a real mix


def test_an_all_dissolve_chain_with_head_and_tail_pieces_on_the_middle_clips(tmp_path, tools, encoder):
    srcs = [_clip(tmp_path, f"c{k}.mp4", "testsrc2", 72, encoder, tools, start=72 * k) for k in range(4)]
    gains = [coherency.IDENTITY, coherency.Gains((1.2, 0.9, 1.0), (-10.0, 5.0, 0.0)),
             coherency.Gains((0.8, 1.25, 1.1), (30.0, -30.0, 0.5)), coherency.IDENTITY]
    out, plans, n = _story(tmp_path, srcs, [72] * 4, ["cut", "dissolve", "dissolve", "dissolve"], encoder, tools,
                           gains=gains)
    assert [p.pieces() for p in plans] == [("body", "tail"), ("head", "body", "tail"), ("head", "body", "tail"),
                                           ("head", "body")]
    assert ffmpeg.probe(out, tools)["frames"] == n == joins.total_frames(plans)


def test_sources_of_other_sizes_are_fill_cropped_to_the_story_size(tmp_path, tools, encoder):
    a = _clip(tmp_path, "sq.mp4", "testsrc2", 40, encoder, tools, size=(128, 128))
    b = _clip(tmp_path, "tall.mp4", "testsrc2", 40, encoder, tools, size=(64, 112))
    out, plans, n = _story(tmp_path, [a, b], [40, 40], ["cut", "cut"], encoder, tools)
    info = ffmpeg.probe(out, tools)
    assert (info["width"], info["height"], info["frames"]) == (W, H, n)


def _pcm(path: Path, seconds: float, rate: int) -> None:
    t = np.arange(int(seconds * rate)) / rate
    write_pcm16(path, (6000 * np.sin(2 * np.pi * 330 * t)).astype("<i2").tobytes(), rate)


@pytest.mark.parametrize("voice_s, rate", [(0.3, 24000), (4.0, 24000), (60.0, 22050)])
def test_the_voiceover_always_ends_exactly_with_the_video(tmp_path, tools, encoder, voice_s, rate):
    srcs = [_clip(tmp_path, f"c{k}.mp4", "testsrc2", 50, encoder, tools) for k in range(2)]
    wav = tmp_path / "v.wav"
    _pcm(wav, voice_s, rate)
    out, plans, n = _story(tmp_path, srcs, [50, 50], ["cut", "cut"], encoder, tools, wav=wav)
    assert ffmpeg.probe(out, tools)["frames"] == n
    assert av.audio_problems(av.probe_audio(out), n / FPS) == []


def test_the_final_encode_caps_a_too_long_timeline_at_three_minutes_with_its_audio(tmp_path, tools, encoder):
    """final_args' guard: a timeline over 4320 frames (cannot happen with 36 x 121 frames, but the guard must work)
    ends at exactly 180 s, and a longer voiceover is cut there."""
    work = tmp_path / "work"
    work.mkdir()
    body = work / "c000-body.mp4"
    ffmpeg.run_ffmpeg(["-f", "lavfi", "-i", f"color=c=gray:size={W}x{H}:rate={FPS}", "-frames:v", "4330",
                       *joins.piece_encoder_args(encoder, FPS), str(body)], 4330, _ctx(tmp_path / "mk"), tools=tools)
    lst = work / "list.txt"
    lst.write_bytes(joins.concat_list([body], [4330], FPS).encode("ascii"))
    wav = tmp_path / "v.wav"
    _pcm(wav, 185.0, 8000)
    out = tmp_path / "story.mp4"
    args, n = joins.final_args(lst, wav, out, 4330, FPS, joins.video_kbps(180.0), encoder)
    ffmpeg.run_ffmpeg(args, n, _ctx(tmp_path / "final"), tools=tools)
    assert n == 4320
    assert ffmpeg.probe(out, tools)["frames"] == 4320
    assert av.audio_problems(av.probe_audio(out), 180.0) == []


@pytest.mark.parametrize("colour, black", [("black", True), ("0x0a0a0a", True), ("0x303030", False)])
def test_black_is_measured_on_full_range_grey_after_a_real_decode(tmp_path, tools, encoder, colour, black):
    """yuv420p is limited range (black = Y 16): the grey sample must be full range or a black render reads as
    luma 16 and slips past BLACK_LUMA. Pins the real decode path the checks use."""
    clip = _clip(tmp_path, "c.mp4", f"color=c={colour}", 24, encoder, tools)
    stats = coherency.motion_stats(frames.sample_grey(clip, _ctx(tmp_path / "g"), tools=tools))
    assert stats.black is black
