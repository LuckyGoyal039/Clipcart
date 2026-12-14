"""Story mode core (clipcart_core.video.story): the scene parser, the length rules and the ffmpeg join command.
The `ffmpeg`-marked tests join two real Ken Burns clips (skipped without ffmpeg unless CLIPCART_REQUIRE_FFMPEG=1,
which CI sets)."""

from __future__ import annotations

import math
import struct
from pathlib import Path

import pytest
from PIL import Image

import imgutil
from clipcart_core.talking import av
from clipcart_core.talking.wav import write_pcm16
from clipcart_core.timing import Deadline
from clipcart_core.video import api, ffmpeg, story
from clipcart_core.video.kenburns import KenBurnsEngine

G1 = "11111111-1111-4111-8111-111111111111"
I1 = "22222222-2222-4222-8222-222222222222"
I2 = "33333333-3333-4333-8333-333333333333"


def _scene(image_id: str = I1, **kw) -> dict:
    return {"generationId": G1, "imageId": image_id, "motion": "SENTINEL she smiles", "camera": "zoom_in", **kw}


# ------------------------------------------------------------------ parse_scenes
def test_parse_scenes_reads_ids_motion_and_camera():
    out = story.parse_scenes([_scene(), _scene(I2, camera="orbit_left")])
    assert [s.image_id for s in out] == [I1, I2]
    assert out[1] == story.Scene(G1, I2, "SENTINEL she smiles", "orbit_left")
    assert story.parse_scenes([_scene(), {k: v for k, v in _scene(I2).items() if k != "camera"}])[1].camera == "auto"


@pytest.mark.parametrize("raw", [
    None, {}, "x", [], [_scene()], [_scene()] * 7,
    [_scene(), _scene(motion="")], [_scene(), _scene(motion="   ")], [_scene(), _scene(motion="a" * 201)],
    [_scene(), _scene(motion=5)], [_scene(), _scene(camera="spin")], [_scene(), _scene(imageId="nope")],
    [_scene(), _scene(generationId=None)], [_scene(), "scene"],
])
def test_parse_scenes_refuses_a_tampered_list(raw):
    with pytest.raises(ValueError):
        story.parse_scenes(raw)


def test_motion_limit_counts_code_points():
    story.parse_scenes([_scene(), _scene(motion="\U0001F600" * 200)])  # 200 code points, 400 UTF-16 units


# ------------------------------------------------------------------ lengths
@pytest.mark.parametrize("n, seconds, rounded", [(2, 7.6, 8), (3, 11.2, 12), (4, 14.8, 15), (6, 22.0, 22)])
def test_story_length(n, seconds, rounded):
    assert story.story_seconds(n) == pytest.approx(seconds)
    assert story.duration_s(n) == rounded
    assert story.MIN_DURATION_S <= rounded <= story.MAX_DURATION_S


def test_offsets_use_the_real_clip_lengths():
    assert story.offsets([4.0, 4.0, 4.0]) == [3.6, 7.2]
    assert story.offsets([3.958, 4.0]) == [3.558]
    assert story.joined_seconds([4.0, 4.0, 4.0]) == pytest.approx(11.2)


# ------------------------------------------------------------------ join command
def test_join_args_crossfade_every_pair_and_never_carry_text(tmp_path):
    clips = [tmp_path / f"c{i}.mp4" for i in range(3)]
    args, frames = story.join_args(clips, [4.0, 4.0, 4.0], 768, 432, 24, tmp_path / "o.mp4")
    assert frames == round(11.2 * 24)
    fc = args[args.index("-filter_complex") + 1]
    assert fc.count("xfade=transition=fade:duration=0.4") == 2
    assert "offset=3.6[x1]" in fc and "offset=7.2[x2]" in fc
    assert fc.count("scale=768:432,setsar=1,fps=24,format=yuv420p,settb=AVTB") == 3
    assert args[args.index("-map") + 1] == "[x2]"
    assert "-an" in args and "aac" not in args
    assert args[args.index("-frames:v") + 1] == str(frames)
    assert "+faststart" in args
    assert all("SENTINEL" not in a for a in args)
    assert [args[i + 1] for i, a in enumerate(args) if a == "-i"] == [str(c) for c in clips]


def test_join_args_with_a_voiceover_pads_or_cuts_it_to_the_video(tmp_path):
    clips = [tmp_path / "a.mp4", tmp_path / "b.mp4"]
    args, _ = story.join_args(clips, [4.0, 4.0], 512, 512, 24, tmp_path / "o.mp4", audio=tmp_path / "v.wav")
    fc = args[args.index("-filter_complex") + 1]
    assert "[2:a]aresample=48000" in fc and "apad,atrim=0:7.6" in fc and "channel_layouts=mono" in fc
    maps = [args[i + 1] for i, a in enumerate(args) if a == "-map"]
    assert maps == ["[x1]", "[a]"]
    assert args[args.index("-c:a") + 1] == "aac" and args[args.index("-ar") + 1] == "48000"
    assert args[args.index("-ac") + 1] == "1" and "-an" not in args


@pytest.mark.parametrize("bad", [
    dict(durations=[4.0]),  # one duration for two clips
    dict(width=0), dict(fps=-1), dict(durations=[4.0, 0.3]),  # a clip shorter than the crossfade
])
def test_join_args_refuses_bad_input(tmp_path, bad):
    kw = dict(durations=[4.0, 4.0], width=512, height=512, fps=24)
    kw.update(bad)
    with pytest.raises(ValueError):
        story.join_args([tmp_path / "a.mp4", tmp_path / "b.mp4"], kw["durations"], kw["width"], kw["height"],
                        kw["fps"], tmp_path / "o.mp4")


def test_encoder_args_cap_the_bitrate_and_skip_the_still_tune():
    a = story.encoder_args("libx264", 24)
    assert "stillimage" not in a and a[a.index("-maxrate") + 1] == story.VIDEO_MAXRATE
    assert story.encoder_args("libopenh264", 24)[:2] == ["-c:v", "libopenh264"]


# ------------------------------------------------------------------ real ffmpeg: two Ken Burns clips joined
def _ctx(tmp: Path) -> api.RunContext:
    return api.RunContext(on_progress=lambda s, f: None, deadline=Deadline(120), should_stop=lambda: False, tmp_dir=tmp)


def _clip(tmp: Path, name: str, camera: str, seed: int) -> tuple[Path, float]:
    eng = KenBurnsEngine()
    eng.check()
    req = api.VideoRequest(aspect="landscape", duration_s=3, seed=seed, camera=camera)
    img = Image.fromarray(imgutil.face_like_rgb(640, 360, seed=seed))
    s = eng.plan(img.width, img.height, req)
    sub = tmp / name
    sub.mkdir()
    vf = eng.make_video(img, "", s, sub / "clip.mp4", _ctx(sub))
    return vf.path, ffmpeg.probe(vf.path)["duration_s"]


def _sine(path: Path, seconds: float, rate: int = 22050) -> None:
    n = int(seconds * rate)
    pcm = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 220 * i / rate))) for i in range(n))
    write_pcm16(path, pcm, rate)


@pytest.mark.ffmpeg
@pytest.mark.parametrize("voice_s", [None, 2.0, 9.0])  # none, shorter than the video (padded), longer (cut)
def test_real_join_of_two_clips(tmp_path: Path, voice_s: float | None) -> None:
    a, da = _clip(tmp_path, "a", "zoom_in", 1)
    b, db = _clip(tmp_path, "b", "pan_left", 2)
    info_a = ffmpeg.probe(a)
    w, h, fps = info_a["width"], info_a["height"], 24
    wav = None
    if voice_s is not None:
        wav = tmp_path / "v.wav"
        _sine(wav, voice_s)
    out = tmp_path / "story.mp4"
    tools = ffmpeg.find_tools()
    assert "xfade" in ffmpeg.list_filters(tools)
    args, frames = story.join_args([a, b], [da, db], w, h, fps, out, audio=wav, encoder=ffmpeg.check_ffmpeg(tools))
    join_dir = tmp_path / "join"
    join_dir.mkdir()
    ffmpeg.run_ffmpeg(args, frames, _ctx(join_dir), tools=tools)
    info = ffmpeg.probe(out)
    total = story.joined_seconds([da, db])
    assert total == pytest.approx(5.6, abs=0.05)
    assert ffmpeg.output_problems(info, w, h, fps, frames / fps, ffmpeg.moov_before_mdat(out), api.MAX_VIDEO_BYTES) == []
    ainfo = av.probe_audio(out)
    if voice_s is None:
        assert ainfo is None
    else:
        assert av.audio_problems(ainfo, frames / fps) == []
