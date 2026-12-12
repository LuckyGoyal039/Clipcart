"""The audiopulse talking placeholder: pure filter and plan rules, then real ffmpeg renders (marker `ffmpeg`)."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest
from PIL import Image

import imgutil
from clipcart_core.talking import animate_registry, av
from clipcart_core.talking.api import RunContext, TtsSettings
from clipcart_core.talking.audiopulse import MAX_TALK_FRAMES, AudioPulseEngine, build_talking_filter
from clipcart_core.talking.tones import TonesTts
from clipcart_core.timing import Deadline
from clipcart_core.video import api, ffmpeg
from clipcart_core.video.api import EngineUnavailable


def _ctx(tmp: Path, seen: list | None = None) -> RunContext:
    seen = seen if seen is not None else []
    return RunContext(on_progress=lambda s, f: seen.append((s, f)), deadline=Deadline(120), should_stop=lambda: False,
                      tmp_dir=tmp)


# ---------------------------------------------------------------------------- pure
def test_filter_exact_string():
    e = "((on/84)*(on/84)*(3-2*(on/84)))"
    assert build_talking_filter(768, 768, 25, 85) == (
        f"[0:v]zoompan=z='1+0.04*{e}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=85:s=768x768:fps=25,setsar=1[bg];"
        "[1:a]aresample=48000,aformat=channel_layouts=mono,apad=whole_dur=3.400,asplit=2[a][aw];"
        "[aw]showwaves=s=768x96:mode=cline:rate=25:colors=white@0.6,format=yuva420p[wave];"
        "[bg][wave]overlay=x=0:y=H-h-32:shortest=1,format=yuv420p[v]"
    )


def test_filter_uses_integer_division_for_heights_not_divisible_by_24():
    g = build_talking_filter(432, 784, 25, 50)
    assert "showwaves=s=432x98:" in g and "y=H-h-32:" in g  # 784/8 = 98, 784//24 = 32 (784/24 = 32.67)


@pytest.mark.parametrize("bad", [dict(w=768.0), dict(h="768"), dict(fps=True), dict(frames=1), dict(frames=0)])
def test_filter_takes_ints_only(bad):
    kw = dict(w=768, h=768, fps=25, frames=85) | bad
    with pytest.raises(ValueError):
        build_talking_filter(**kw)


def test_filter_names_no_file():
    g = build_talking_filter(768, 432, 25, 1500)
    for word in ("movie", "sendcmd", "file", "drawtext", ".png", ".wav", ".txt", ":/", "\\"):  # "/" alone is division
        assert word not in g


@pytest.mark.parametrize(("aspect", "src", "size"), [
    ("square", (900, 700), (576, 576)),
    ("landscape", (900, 700), (768, 432)),
    ("portrait", (900, 700), (432, 768)),
    ("source", (900, 700), (768, 592)),
    ("source", (700, 900), (592, 768)),
])
def test_plan_sizes_are_multiples_of_16(aspect, src, size):
    s = AudioPulseEngine().plan(*src, aspect, 3370, 1)
    assert (s.width, s.height) == size and s.width % 16 == 0 and s.height % 16 == 0
    assert (s.fps, s.frames, s.audio_ms) == (25, 85, 3370)  # ceil(3370 * 25 / 1000) = 85


def test_plan_frame_limits():
    eng = AudioPulseEngine()
    assert eng.plan(800, 800, "square", 1, 0).frames == 2
    assert eng.plan(800, 800, "square", 180_000, 0).frames == MAX_TALK_FRAMES == 4500
    with pytest.raises(ValueError):
        eng.plan(800, 800, "square", 180_041, 0)
    with pytest.raises(ValueError):
        eng.plan(800, 800, "wide", 1000, 0)


def test_audio_problems():
    ok = {"codec": "aac", "channels": 1, "sample_rate": 48000, "duration_s": 3.38}
    assert av.audio_problems(ok, 3.4) == []
    assert av.audio_problems(None, 3.4) == ["no_audio"]
    bad = av.audio_problems({"codec": "mp3", "channels": 2, "sample_rate": 44100, "duration_s": 2.0}, 3.4)
    assert bad == ["audio_codec=mp3", "audio_channels=2", "audio_rate=44100", "audio_duration=2.0"]


def test_registry():
    assert animate_registry.engine_name(None, {}) == "audiopulse"
    assert animate_registry.engine_name(None, {"CLIPCART_TALKING_ENGINE": "x"}) == "x"
    assert animate_registry.engine_name("audiopulse", {"CLIPCART_TALKING_ENGINE": "x"}) == "audiopulse"
    with pytest.raises(ValueError, match="known: \\['audiopulse', 'ditto_modal'\\]"):
        animate_registry.load_engine("nope")
    assert animate_registry.ENGINES["ditto_modal"] == "clipcart_core.realtalk.ditto_modal:DittoModalTalker"
    eng = animate_registry.load_engine("audiopulse")
    assert (eng.name, eng.version, eng.needs_gpu) == ("audiopulse", "1", False)


# ---------------------------------------------------------------------------- real ffmpeg
@pytest.mark.ffmpeg
def test_check_passes_and_a_missing_filter_fails():
    AudioPulseEngine().check()
    with pytest.raises(EngineUnavailable) as e:
        av.check_filters(ffmpeg.find_tools(), ("showwaves", "no_such_filter_xyz"))
    assert e.value.reason == "ffmpeg_missing_filter" and "no_such_filter_xyz" in e.value.message


@pytest.mark.ffmpeg
def test_real_render_with_a_tones_voice(tmp_path):
    wav = tmp_path / "speech.wav"
    audio = TonesTts().speak("Hello there, this is a short test of the talking placeholder", "en_us_female",
                             TtsSettings(), wav, _ctx(tmp_path))
    eng = AudioPulseEngine()
    eng.check()
    s = eng.plan(900, 700, "square", audio.duration_ms, 1)
    seen: list = []
    out = tmp_path / "video.mp4"
    vf = eng.animate_talking(Image.fromarray(imgutil.face_like_rgb(900, 700)), wav, s, out, _ctx(tmp_path, seen))
    assert (vf.width, vf.height, vf.fps, vf.frames) == (576, 576, 25, s.frames)
    info = ffmpeg.probe(out)
    assert ffmpeg.output_problems(info, 576, 576, 25, s.frames / 25, ffmpeg.moov_before_mdat(out),
                                  api.MAX_VIDEO_BYTES) == []
    assert info["frames"] == s.frames
    ainfo = av.probe_audio(out)
    assert av.audio_problems(ainfo, s.frames / 25) == []
    assert abs(ainfo["duration_s"] - audio.duration_ms / 1000) <= 0.1
    fractions = [f for st, f in seen if st == "rendering"]
    assert fractions and fractions[-1] == 1.0
    r = subprocess.run([ffmpeg.find_tools().ffmpeg, "-hide_banner", "-nostdin", "-i", str(out), "-map", "0:a",
                        "-af", "volumedetect", "-f", "null", "-"], capture_output=True, timeout=60, check=False)
    mean = float(re.search(r"mean_volume: (-?[\d.]+) dB", r.stderr.decode("utf-8", "replace")).group(1))
    assert mean > -45


@pytest.mark.ffmpeg
def test_probe_audio_on_a_video_without_audio(tmp_path):
    out = tmp_path / "silent.mp4"
    subprocess.run([ffmpeg.find_tools().ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi",
                    "-i", "color=c=gray:s=64x64:d=1", "-c:v", "libx264", "-an", str(out)], check=True, timeout=60)
    assert av.probe_audio(out) is None
    assert av.audio_problems(av.probe_audio(out), 1.0) == ["no_audio"]


@pytest.mark.ffmpeg
def test_probe_audio_on_a_non_video(tmp_path):
    bad = tmp_path / "x.mp4"
    bad.write_bytes(b"not a video")
    with pytest.raises(api.EngineFailed, match="probe_failed"):
        av.probe_audio(bad)
