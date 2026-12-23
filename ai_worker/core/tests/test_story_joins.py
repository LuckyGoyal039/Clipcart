"""Story joins (clipcart_core.video.joins): the frame plan for cut/dissolve/continue seams, the argv builders and
the bitrate rule. Pure: nothing here runs ffmpeg (test_story_ffmpeg.py does, on CI)."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from clipcart_core.video import joins
from clipcart_core.video.coherency import IDENTITY, Gains

# Anything in argv that is not a path we passed must be a flag, a number or a filter graph made of these.
_ARG_CHARS = re.compile(r"^[A-Za-z0-9_:=,;\[\]\.\*\+\-/'() ]*\Z")


def _argv_is_clean(args: list[str], paths: list[Path]) -> None:
    allowed = {str(p) for p in paths}
    for a in args:
        assert isinstance(a, str)
        assert a in allowed or _ARG_CHARS.match(a), a


# ------------------------------------------------------------------ plan_clips
def test_seam_frames_at_24_fps():
    assert joins.seam_frames(24) == (6, 12)


def test_all_cuts_trim_six_frames_each_side():
    plans = joins.plan_clips([121, 121, 121], ["cut", "cut", "cut"], 24)
    assert [(p.head_trim, p.tail_trim, p.head_d, p.tail_d) for p in plans] == [(6, 6, 0, 0)] * 3
    assert [p.body for p in plans] == [109] * 3  # 4.54 s of each 5 s LTX clip
    assert joins.total_frames(plans) == 327
    assert [p.pieces() for p in plans] == [("body",)] * 3


def test_ken_burns_clips_are_120_frames():
    plans = joins.plan_clips([120, 120], ["cut", "cut"], 24)
    assert [p.body for p in plans] == [108, 108]


def test_a_dissolve_takes_twelve_frames_from_each_side_and_makes_twelve():
    plans = joins.plan_clips([121, 121, 120], ["cut", "dissolve", "cut"], 24)
    assert (plans[0].tail_d, plans[1].head_d, plans[1].tail_d, plans[2].head_d) == (12, 12, 0, 0)
    assert [p.body for p in plans] == [97, 97, 108]
    assert joins.total_frames(plans) == 97 + 12 + 97 + 108
    assert plans[0].pieces() == ("body", "tail") and plans[1].pieces() == ("head", "body")
    assert [p.join for p in plans] == ["cut", "dissolve", "cut"]


def test_continue_drops_only_the_duplicated_first_frame():
    plans = joins.plan_clips([121, 121], ["cut", "continue"], 24)
    assert (plans[0].head_trim, plans[0].tail_trim) == (6, 0)
    assert (plans[1].head_trim, plans[1].tail_trim) == (1, 6)
    assert plans[0].last_kept == 120 and plans[1].first_kept == 1  # the last frame is the next clip's start image
    assert joins.total_frames(plans) == 115 + 114


def test_36_continue_clips_fit_in_three_minutes():
    plans = joins.plan_clips([121] * 36, ["cut"] + ["continue"] * 35, 24)
    assert joins.total_frames(plans) == 115 + 34 * 120 + 114 == 4309
    assert joins.total_frames(plans) <= 180 * 24


def test_a_short_body_turns_its_dissolves_into_cuts():
    plans = joins.plan_clips([121, 40, 121], ["cut", "dissolve", "dissolve"], 24)
    assert [p.join for p in plans] == ["cut", "cut", "cut"]
    assert (plans[0].tail_d, plans[1].head_d, plans[1].tail_d, plans[2].head_d) == (0, 0, 0, 0)
    assert plans[1].body == 40 - 12


def test_only_the_short_clips_seams_degrade():
    plans = joins.plan_clips([121, 121, 40, 121, 121], ["cut", "dissolve", "dissolve", "cut", "dissolve"], 24)
    assert [p.join for p in plans] == ["cut", "dissolve", "cut", "cut", "dissolve"]


@pytest.mark.parametrize("frames, js, fps", [
    ([121, 12], ["cut", "cut"], 24),  # nothing left after the trims
    ([121, 121], ["dissolve", "cut"], 24),  # the first seam must be a cut
    ([121, 121], ["cut", "wipe"], 24),
    ([121, 121], ["cut"], 24),
    ([], [], 24),
    ([121, True], ["cut", "cut"], 24),
    ([121, 121], ["cut", "cut"], 0),
])
def test_plan_clips_refuses(frames, js, fps):
    with pytest.raises(ValueError):
        joins.plan_clips(frames, js, fps)


# ------------------------------------------------------------------ piece names and order
def test_piece_outs_and_concat_order(tmp_path):
    plans = joins.plan_clips([121, 121, 121], ["cut", "dissolve", "continue"], 24)
    outs = [joins.piece_outs(tmp_path, k, p) for k, p in enumerate(plans)]
    assert outs[0] == {"body": tmp_path / "c000-body.mp4", "tail": tmp_path / "c000-tail.mp4"}
    assert set(outs[1]) == {"head", "body"} and set(outs[2]) == {"body"}
    x1 = joins.dissolve_out(tmp_path, 1)
    assert x1 == tmp_path / "x001.mp4"
    assert joins.concat_order(plans, outs, {1: x1}) == [outs[0]["body"], x1, outs[1]["body"], outs[2]["body"]]
    with pytest.raises(ValueError):
        joins.concat_order(plans, outs, {})


# ------------------------------------------------------------------ normalise
def test_normalise_args_trim_scale_grade_and_split(tmp_path):
    plan = joins.plan_clips([121, 121, 121], ["cut", "dissolve", "dissolve"], 24)[1]
    outs = joins.piece_outs(tmp_path, 1, plan)
    src = tmp_path / "clip1.mp4"
    gains = Gains((1.12, 1.0, 0.9), (-4.5, 0.0, 12.25))
    args = joins.normalise_args(src, plan, 768, 448, 24, gains, outs, "libx264")
    graph = args[args.index("-filter_complex") + 1]
    assert graph.startswith("[0:v]trim=start_frame=6:end_frame=115,setpts=N/24/TB,")
    assert "scale=768:448:force_original_aspect_ratio=increase,crop=768:448,setsar=1" in graph
    assert "fps=" not in graph
    assert "format=rgb24,lutrgb=r=val*1.12-4.5:g=val*1+0:b=val*0.9+12.25,format=yuv420p,split=3" in graph
    assert "[shead]trim=start_frame=0:end_frame=12,setpts=PTS-STARTPTS[phead]" in graph
    assert "[sbody]trim=start_frame=12:end_frame=97,setpts=PTS-STARTPTS[pbody]" in graph
    assert "[stail]trim=start_frame=97:end_frame=109,setpts=PTS-STARTPTS[ptail]" in graph
    assert [args[i + 1] for i, a in enumerate(args) if a == "-map"] == ["[phead]", "[pbody]", "[ptail]"]
    assert [args[i + 1] for i, a in enumerate(args) if a == "-frames:v"] == ["12", "85", "12"]
    assert args.count("-an") == 3 and args.count("-bf") == 3
    assert args.count("-video_track_timescale") == 3 and "12288" in args
    assert args[-1] == str(outs["tail"]) and [args[i + 1] for i, a in enumerate(args) if a == "-i"] == [str(src)]
    _argv_is_clean(args, [src, *outs.values()])


def test_normalise_args_identity_gains_skip_the_lut_and_a_single_piece_needs_no_split(tmp_path):
    plan = joins.plan_clips([121, 121], ["cut", "cut"], 24)[0]
    outs = joins.piece_outs(tmp_path, 0, plan)
    args = joins.normalise_args(tmp_path / "c.mp4", plan, 768, 448, 24, IDENTITY, outs, "libx264")
    graph = args[args.index("-filter_complex") + 1]
    assert "lutrgb" not in graph and "rgb24" not in graph and "split" not in graph
    assert graph.endswith("format=yuv420p[pbody]")
    assert args[args.index("-frames:v") + 1] == "109"


def test_normalise_args_refuse_wrong_outs_and_sizes(tmp_path):
    plan = joins.plan_clips([121, 121], ["cut", "dissolve"], 24)[0]
    with pytest.raises(ValueError):
        joins.normalise_args(tmp_path / "c.mp4", plan, 768, 448, 24, IDENTITY, {"body": tmp_path / "b.mp4"},
                             "libx264")
    outs = joins.piece_outs(tmp_path, 0, plan)
    with pytest.raises(ValueError):
        joins.normalise_args(tmp_path / "c.mp4", plan, 0, 448, 24, IDENTITY, outs, "libx264")
    with pytest.raises(ValueError):
        joins.normalise_args(tmp_path / "c.mp4", plan, 768, 448, 24, IDENTITY, outs, "SENTINEL")


def test_piece_encoder_is_uniform_and_falls_back_without_libx264():
    x = joins.piece_encoder_args("libx264", 24)
    assert x[:6] == ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16"]
    assert x[x.index("-g") + 1] == "24" and x[x.index("-bf") + 1] == "0"
    o = joins.piece_encoder_args("libopenh264", 24)
    assert o[:4] == ["-c:v", "libopenh264", "-b:v", "8000k"] and "-crf" not in o and "-bf" in o


# ------------------------------------------------------------------ dissolve
def test_dissolve_args(tmp_path):
    t, h, o = tmp_path / "c000-tail.mp4", tmp_path / "c001-head.mp4", tmp_path / "x001.mp4"
    args = joins.dissolve_args(t, h, o, 768, 448, 24, 12, "libx264")
    graph = args[args.index("-filter_complex") + 1]
    assert "blend=all_expr=A*(1-(N+1)/13)+B*(N+1)/13:shortest=1" in graph
    assert graph.count("format=yuv420p,setpts=PTS-STARTPTS") == 2
    assert "xfade" not in graph and "fps=" not in graph
    assert [args[i + 1] for i, a in enumerate(args) if a == "-i"] == [str(t), str(h)]
    assert args[args.index("-frames:v") + 1] == "12" and "-an" in args and args[-1] == str(o)
    _argv_is_clean(args, [t, h, o])


# ------------------------------------------------------------------ concat list
def test_concat_list_holds_bare_names_only(tmp_path):
    pieces = [tmp_path / "c000-body.mp4", tmp_path / "x001.mp4", tmp_path / "c001-body.mp4"]
    text = joins.concat_list(pieces)
    assert text == "ffconcat version 1.0\nfile 'c000-body.mp4'\nfile 'x001.mp4'\nfile 'c001-body.mp4'\n"
    assert str(tmp_path) not in text and "\\" not in text


@pytest.mark.parametrize("names", [[], ["a/b.mp4", "c.mp4"], ["it's.mp4"], ["-x.mp4"], ["a b.mp4"]])
def test_concat_list_refuses(tmp_path, names):
    with pytest.raises(ValueError):
        joins.concat_list([tmp_path / n for n in names])


# ------------------------------------------------------------------ bitrate and final encode
@pytest.mark.parametrize("seconds, kbps", [(10, 6000), (60, 5813), (180, 1852), (100000, 800)])
def test_video_kbps(seconds, kbps):
    assert joins.video_kbps(seconds) == kbps


@pytest.mark.parametrize("bad", [0, -1, float("nan"), float("inf")])
def test_video_kbps_refuses(bad):
    with pytest.raises(ValueError):
        joins.video_kbps(bad)


def test_final_args_without_voice(tmp_path):
    lst, out = tmp_path / "list.txt", tmp_path / "story.mp4"
    args, n = joins.final_args(lst, None, out, 4309, 24, 1852, "libx264")
    assert n == 4309
    assert args[:6] == ["-f", "concat", "-safe", "0", "-i", str(lst)]
    graph = args[args.index("-filter_complex") + 1]
    assert graph == "[0:v]setpts=N/24/TB,format=yuv420p[v]"  # no grade, no grain (R9)
    assert "-an" in args and "aac" not in args
    assert args[args.index("-frames:v") + 1] == "4309" and args[args.index("-r") + 1] == "24"
    assert args[args.index("-maxrate") + 1] == "1852k" and args[args.index("-bufsize") + 1] == "1852k"
    assert "+faststart" in args and args[-1] == str(out)
    _argv_is_clean(args, [lst, out])


def test_final_args_with_voice_pads_or_cuts_it_to_the_video(tmp_path):
    lst, wav, out = tmp_path / "list.txt", tmp_path / "speech.wav", tmp_path / "story.mp4"
    args, n = joins.final_args(lst, wav, out, 240, 24, 6000, "libx264")
    graph = args[args.index("-filter_complex") + 1]
    assert "[1:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=mono,apad,atrim=0:10," in graph
    assert [args[i + 1] for i, a in enumerate(args) if a == "-map"] == ["[v]", "[a]"]
    assert args[args.index("-c:a") + 1] == "aac" and args[args.index("-ac") + 1] == "1" and "-an" not in args
    _argv_is_clean(args, [lst, wav, out])


def test_final_args_cap_at_three_minutes_and_refuse_grain(tmp_path):
    _, n = joins.final_args(tmp_path / "l.txt", None, tmp_path / "o.mp4", 5000, 24, 1800, "libx264")
    assert n == 180 * 24
    with pytest.raises(ValueError):
        joins.final_args(tmp_path / "l.txt", None, tmp_path / "o.mp4", 240, 24, 1800, "libx264", grain=3)


def test_final_args_fallback_encoder(tmp_path):
    args, _ = joins.final_args(tmp_path / "l.txt", None, tmp_path / "o.mp4", 240, 24, 2000, "libopenh264")
    assert args[args.index("-c:v") + 1] == "libopenh264" and args[args.index("-b:v") + 1] == "2000k"
    assert "-crf" not in args


def test_concat_list_writes_each_pieces_exact_duration(tmp_path):
    """A duration line per piece (rounded UP to the microsecond), so the demuxer never starts a piece on top of the
    previous piece's last frame (ffmpeg 7.1 dropped one frame per join without it)."""
    plans = joins.plan_clips([121, 121, 121], ["cut", "dissolve", "cut"], 24)
    frames = joins.concat_frames(plans)
    assert frames == [p for k, pl in enumerate(plans) for p in ([pl.head_d] if pl.head_d else []) + [pl.body]]
    assert sum(frames) == joins.total_frames(plans)
    pieces = [tmp_path / f"p{i:03d}.mp4" for i in range(len(frames))]
    lines = joins.concat_list(pieces, frames, 24).splitlines()
    durs = [float(x.split()[1]) for x in lines if x.startswith("duration ")]
    assert len(durs) == len(frames)
    assert all(0 <= d - f / 24 < 1e-6 for d, f in zip(durs, frames, strict=True))
    assert joins.concat_list(pieces[:1], None) == "ffconcat version 1.0\nfile 'p000.mp4'\n"


@pytest.mark.parametrize("frames", [[0], [1, 2], [True], [1.5]])
def test_concat_list_refuses_bad_frame_counts(tmp_path, frames):
    with pytest.raises(ValueError):
        joins.concat_list([tmp_path / "a.mp4"], frames, 24)
