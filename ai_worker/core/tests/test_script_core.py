"""Story scripts (kind "script"), pure parts: clipcart_core.video.script (the stored plan, lengths, segments, the
12-minute cut, the audio timeline), the joins' max_s / max_bytes parameters and the voice catalogue mapping."""

from __future__ import annotations

import copy
import math
import uuid

import numpy as np
import pytest

from clipcart_core.talking import sapi, tones
from clipcart_core.talking import voices as V
from clipcart_core.video import joins, script

G1, G2, G3 = (str(uuid.UUID(int=i)) for i in (1, 2, 3))
IMG = str(uuid.UUID(int=10))
CHAR, PHOTO = str(uuid.UUID(int=20)), str(uuid.UUID(int=21))


def _settings(**over):
    s = {
        "v": 1, "aspect": "landscape", "style": " warm film ", "places": ["a kitchen", "a park"],
        "narrator": {"voice": "en_narrator"},
        "cast": [
            {"name": "Ann", "description": "a woman in a red coat", "gender": "female", "voice": "en_us_female",
             "image": {"kind": "generation_image", "generationId": G1, "imageId": IMG}},
            {"name": "Bob", "description": "", "gender": "male", "voice": "en_us_male",
             "image": {"kind": "character_photo", "characterId": CHAR, "photoId": PHOTO}},
        ],
        "setups": [
            {"generationId": G1, "shot": "single", "place": 0, "cast": [0]},
            {"generationId": G2, "shot": "wide", "place": 0, "cast": [0, 1]},
            {"generationId": G3, "shot": "wide", "place": 1, "cast": [0, 1]},
        ],
        "plannedCut": None,
    }
    s.update(over)
    return {"script": s}


def _scenes():
    return [
        {"line": 1, "kind": "dialogue", "speaker": 0, "text": "Hello there.", "direction": "smiling", "place": 0,
         "shot": "single", "setup": 0, "cast": [0]},
        {"line": 2, "kind": "dialogue", "speaker": 1, "text": "Hi.", "direction": "", "place": 0, "shot": "wide",
         "setup": 1, "cast": [0, 1]},
        {"line": 4, "kind": "action", "speaker": None, "text": "They walk to the park.", "direction": "",
         "place": 1, "shot": "wide", "setup": 2, "cast": [0, 1]},
        {"line": 5, "kind": "dialogue", "speaker": None, "text": "Somewhere a voice calls.", "direction": "",
         "place": 1, "shot": "wide", "setup": 2, "cast": [0, 1]},
    ]


# ------------------------------------------------------------------ parsing
def test_parse_script_happy_path():
    scenes, plan = script.parse_script(_scenes(), _settings())
    assert plan.aspect == "landscape" and plan.style == "warm film" and plan.narrator_voice == "en_narrator"
    assert plan.places == ("a kitchen", "a park")
    assert plan.cast[0].image == script.ImageRef("generation_image", generation_id=G1, image_id=IMG)
    assert plan.cast[1].image == script.ImageRef("character_photo", character_id=CHAR, photo_id=PHOTO)
    assert [s.setup for s in scenes] == [0, 1, 2, 2]
    assert scenes[2].speaker is None and scenes[1].cast == (0, 1)


def test_the_model_sets_the_longest_video():
    assert script.parse_plan(_settings()).model == "ltx_2b"  # rows from before models
    assert script.parse_plan(_settings()).max_s == script.SCRIPT_MAX_S == 720
    s = copy.deepcopy(_settings())
    s["script"]["model"] = "ltx_13b"
    plan = script.parse_plan(s)
    assert (plan.model, plan.max_s) == ("ltx_13b", 60)
    s["script"]["model"] = "ltx_2_5"
    plan = script.parse_plan(s)
    assert (plan.model, plan.max_s) == ("ltx_2_5", 60)


def test_no_places_means_one_unnamed_place():
    raw = _settings(places=[], setups=[{"generationId": G1, "shot": "wide", "place": 0, "cast": []}])
    plan = script.parse_plan(raw)
    assert plan.places == ("",)


@pytest.mark.parametrize("change", [
    lambda s: s["script"].update(v=2),
    lambda s: s["script"].update(v=True),
    lambda s: s["script"].update(aspect="source"),
    lambda s: s["script"].update(style="x" * (script.SCRIPT_STYLE_MAX + 1)),
    lambda s: s["script"].update(narrator={"voice": "nope"}),
    lambda s: s["script"]["cast"][0].update(voice="af_heart"),
    lambda s: s["script"]["cast"][0].update(gender="other"),
    lambda s: s["script"]["cast"][0].update(name=""),
    lambda s: s["script"]["cast"][0].update(name="x" * (script.SCRIPT_NAME_MAX + 1)),
    lambda s: s["script"]["cast"][0]["image"].update(imageId="../../etc"),
    lambda s: s["script"]["cast"][0]["image"].update(kind="url"),
    lambda s: s["script"].update(cast=[s["script"]["cast"][0]] * (script.SCRIPT_MAX_CAST + 1)),
    lambda s: s["script"].update(setups=[]),
    lambda s: s["script"]["setups"][0].update(shot="two"),
    lambda s: s["script"]["setups"][0].update(place=2),
    lambda s: s["script"]["setups"][1].update(cast=[0, 0]),
    lambda s: s["script"]["setups"][1].update(cast=[0, 5]),
    lambda s: s["script"].update(plannedCut={"line": 0, "lines": 3}),
    lambda s: s["script"].update(model="wan_14b"),
    lambda s: s["script"].update(model=None),
])
def test_parse_plan_rejects(change):
    s = copy.deepcopy(_settings())
    change(s)
    with pytest.raises(ValueError):
        script.parse_plan(s)


def test_parse_plan_rejects_non_objects():
    for bad in (None, [], {"script": None}, {"script": []}):
        with pytest.raises(ValueError):
            script.parse_plan(bad)


@pytest.mark.parametrize("change", [
    lambda s: s[1].update(line=0),
    lambda s: s[2].update(line=1),  # lines never go back
    lambda s: s[0].update(line=script.SCRIPT_MAX_LINES + 1),
    lambda s: s[0].update(line=True),
    lambda s: s[0].update(kind="song"),
    lambda s: s[0].update(shot="two"),
    lambda s: s[0].update(speaker=2),
    lambda s: s[0].update(text=""),
    lambda s: s[0].update(text="   "),
    lambda s: s[0].update(text="x" * (script.SCRIPT_SCENE_TEXT_MAX + 1)),
    lambda s: s[0].update(direction="x" * (script.SCRIPT_DESC_MAX + 1)),
    lambda s: s[0].update(place=2),
    lambda s: s[0].update(setup=3),
    lambda s: s[0].update(cast=[0, 0]),
    lambda s: s[0].update(cast="0"),
])
def test_parse_scenes_rejects(change):
    plan = script.parse_plan(_settings())
    raw = _scenes()
    change(raw)
    with pytest.raises(ValueError):
        script.parse_scenes(raw, plan)


def test_scene_text_limit_is_the_same_for_both_kinds():
    plan = script.parse_plan(_settings())
    raw = _scenes()
    raw[0]["text"] = "y" * script.SCRIPT_SCENE_TEXT_MAX
    raw[2]["text"] = "z" * script.SCRIPT_SCENE_TEXT_MAX
    assert len(script.parse_scenes(raw, plan)) == 4


def test_scene_count_limits():
    plan = script.parse_plan(_settings())
    with pytest.raises(ValueError):
        script.parse_scenes([], plan)
    one = _scenes()[0]
    many = [dict(one, line=1) for _ in range(script.SCRIPT_MAX_SCENES + 1)]
    with pytest.raises(ValueError):
        script.parse_scenes(many, plan)
    assert len(script.parse_scenes(many[:-1], plan)) == script.SCRIPT_MAX_SCENES


# ------------------------------------------------------------------ voices, prompt, fallback
def test_voice_of():
    scenes, plan = script.parse_script(_scenes(), _settings())
    assert [script.voice_of(s, plan) for s in scenes] == ["en_us_female", "en_us_male", "en_narrator", "en_narrator"]
    _, quiet = script.parse_script(_scenes(), _settings(narrator=None))
    assert script.voice_of(scenes[2], quiet) is None  # an action line with no narrator is silent
    assert script.voice_of(scenes[3], quiet) == V.NARRATOR_VOICE  # an off-screen voice still speaks


def test_on_screen_speaker():
    scenes, _ = script.parse_script(_scenes(), _settings())
    assert [script.on_screen_speaker(s) for s in scenes] == [0, 1, None, None]
    off = script.ScriptScene(1, "dialogue", 1, "Hi", "", 0, "single", 0, (0,))
    assert script.on_screen_speaker(off) is None  # the speaker is not in the shot


def test_scene_prompt_never_holds_the_spoken_words():
    scenes, plan = script.parse_script(_scenes(), _settings())
    p0 = script.scene_prompt(scenes[0], plan)
    assert "Hello there" not in p0
    assert "a woman in a red coat" in p0 and "talking" in p0 and "a kitchen" in p0 and "warm film" in p0
    p1 = script.scene_prompt(scenes[1], plan)
    assert "a person" in p1 and "talking" in p1  # Bob has no description
    p2 = script.scene_prompt(scenes[2], plan)
    assert "They walk to the park" in p2 and "a park" in p2  # an action line is what happens
    p3 = script.scene_prompt(scenes[3], plan)
    assert "Somewhere a voice calls" not in p3 and "listening" in p3


def test_keyframe_fallback():
    scenes, plan = script.parse_script(_scenes(), _settings())
    assert script.keyframe_fallback(scenes[0], plan, {}) == ("portrait", 0)  # single shot -> that member
    assert script.keyframe_fallback(scenes[1], plan, {0: "img"}) == ("setup", 0)  # earlier setup, same place
    assert script.keyframe_fallback(scenes[2], plan, {0: "img", 1: "img"}) == ("portrait", 0)  # other place
    empty = script.parse_plan(_settings(cast=[], setups=[{"generationId": G1, "shot": "wide", "place": 0,
                                                          "cast": []}]))
    s = script.ScriptScene(1, "action", None, "rain", "", 0, "wide", 0, ())
    assert script.keyframe_fallback(s, empty, {}) is None


# ------------------------------------------------------------------ lengths, segments, the cut
def test_scene_seconds():
    assert script.scene_seconds(0) == script.SCRIPT_MIN_SCENE_S == 5.0
    assert script.scene_seconds(10_000) == pytest.approx(0.35 + 10 + 0.45 + 0.5)
    with pytest.raises(ValueError):
        script.scene_seconds(-1)
    with pytest.raises(ValueError):
        script.scene_seconds(1.5)  # type: ignore[arg-type]


def test_trim_and_speech_offset():
    assert script.trim_s(25) == pytest.approx(0.24)  # 6 frames, what the joins really cut
    assert script.speech_offset_s(25) == pytest.approx(0.24 + 0.35)


@pytest.mark.parametrize("ms", [0, 3000, 4999, 5800, 6000, 10_000, 20_000, 43_000, 60_000])
def test_segments_cover_the_scene(ms):
    segs = script.segment_frames(ms)
    assert all(f <= script.SEGMENT_FRAMES and f % 8 == 1 for f in segs)
    assert len(set(segs)) == 1
    total = script.scene_frames(ms)
    assert total == sum(segs) - (len(segs) - 1)
    assert total / script.SCRIPT_FPS >= script.scene_seconds(ms) - 1e-9
    need = math.ceil(script.scene_seconds(ms) * script.SCRIPT_FPS - 1e-9)
    assert len(segs) == max(1, math.ceil((need - 1) / (script.SEGMENT_FRAMES - 1)))  # as few as possible


def test_segment_examples():
    assert script.segment_frames(0) == [129] and script.scene_frames(0) == 129
    assert script.segment_frames(10_000) == [145, 145]
    assert script.segment_frames(43_000) == [161] * 7


def test_real_cut():
    fps = 25
    assert script.real_cut([125] * 4, fps) == 4
    # 5 s each keeps 125 - 2 x 6 trimmed = 113 frames on the joined timeline: 159 scenes are 17967 frames, a 160th of
    # 45 frames makes 18000 (720 s exactly), one frame more pushes it out
    assert script.real_cut([125] * 160, fps) == 159
    assert script.real_cut([125] * 159 + [45], fps) == 160
    assert script.real_cut([125] * 159 + [46], fps) == 159
    assert script.real_cut([fps * 800], fps) == 1  # never zero scenes
    assert script.real_cut([125] * 10, fps, max_s=10) == 2


def test_planned_joins():
    scenes, _ = script.parse_script(_scenes(), _settings())
    assert script.planned_joins(scenes) == ["cut", "cut", "dissolve", "cut"]


def test_segments_args():
    args, total = script.segments_args(["/t/a.mp4", "/t/b.mp4"], [145, 145], 25, "/t/out.mp4", "libx264")
    assert total == 289
    graph = args[args.index("-filter_complex") + 1]
    assert "[0:v]setpts=PTS-STARTPTS[s0]" in graph and "[1:v]trim=start_frame=1,setpts=PTS-STARTPTS[s1]" in graph
    assert "concat=n=2:v=1:a=0" in graph
    assert args[args.index("-frames:v") + 1] == "289" and args[-1] == "/t/out.mp4"
    for bad in ((["/t/a"], [145]), (["/t/a", "/t/b"], [145]), (["/t/a", "/t/b"], [145, 1])):
        with pytest.raises(ValueError):
            script.segments_args(bad[0], bad[1], 25, "/t/o", "libx264")


def test_part_hash():
    a = script.part_hash({"scene": 1, "text": "secret words", "seed": 7})
    assert len(a) == 16 and int(a, 16) >= 0
    assert a == script.part_hash({"seed": 7, "text": "secret words", "scene": 1})  # key order does not matter
    assert a != script.part_hash({"scene": 1, "text": "secret words", "seed": 8})
    assert "secret" not in a


def test_required_filters():
    assert "concat" in script.REQUIRED_FILTERS and joins.REQUIRED_FILTERS <= script.REQUIRED_FILTERS


# ------------------------------------------------------------------ audio
def test_wav_roundtrip_and_resample():
    x = (np.sin(np.linspace(0, 20, 2400)) * 0.5).astype(np.float32)
    back, rate = script.read_wav(script.wav_bytes(x, 24000))
    assert rate == 24000 and back.size == x.size and np.allclose(back, x, atol=1e-3)
    up = script.resample(back, 24000, 48000)
    assert up.size == 4800
    with pytest.raises(ValueError):
        script.read_wav(b"not a wav")


def test_padded():
    speech = np.ones(100, dtype=np.float32)
    out = script.padded(speech, 1000, 0.5, 1.0)
    assert out.size == 1000 and out[:500].sum() == 0 and out[500:600].sum() == 100 and out[600:].sum() == 0
    cut = script.padded(np.ones(1000, dtype=np.float32), 1000, 0.5, 1.0)
    assert cut.sum() == 500  # speech past the clip's end is cut


def test_timeline_audio_places_each_speech_after_its_clip_start():
    fps, rate = 25, 1000
    frames = [125, 125, 125]
    plans = joins.plan_clips(frames, ["cut", "dissolve", "cut"], fps)
    total = joins.total_frames(plans)
    starts = script.clip_starts(plans)
    assert starts[0] < 0  # the first clip's head is trimmed
    beep = np.ones(50, dtype=np.float32)
    off = script.speech_offset_s(fps)
    track = script.timeline_audio(plans, [beep, None, beep], fps, total, off, rate)
    assert track.size == round(total / fps * rate)
    for k in (0, 2):
        at = round((starts[k] / fps + off) * rate)
        assert track[at:at + 50].sum() == 50
    assert track.sum() == 100  # the silent clip adds nothing
    with pytest.raises(ValueError):
        script.timeline_audio(plans, [beep], fps, total, off, rate)


# ------------------------------------------------------------------ joins: a script's length and size (B1)
def test_final_args_caps_at_max_s():
    _, n = joins.final_args("/t/l.txt", None, "/t/o.mp4", 30_000, 25, 2000, "libx264", max_s=720)
    assert n == 18_000
    _, n = joins.final_args("/t/l.txt", None, "/t/o.mp4", 30_000, 25, 2000, "libx264")
    assert n == 180 * 25  # a story's cap by default


def test_video_kbps_with_the_script_limit():
    assert joins.video_kbps(720, script.SCRIPT_MAX_VIDEO_BYTES) == 1852
    assert joins.video_kbps(180) == 1852
    with pytest.raises(ValueError):
        joins.video_kbps(10, 0)


# ------------------------------------------------------------------ voice catalogue
def test_voice_catalogue():
    assert len(V.VOICES) == 11 and V.VOICES[:2] == ("en_us_female", "en_us_male")
    assert V.NARRATOR_VOICE in V.VOICES and set(V.LABELS) == set(V.VOICES)
    assert V.GENDERS["en_narrator"] == "male" and V.GENDERS["en_gb_female_2"] == "female"


def test_every_voice_has_a_tone_and_a_sapi_slot():
    assert set(tones._BASE_HZ) == set(V.VOICES)
    assert len(set(tones._BASE_HZ.values())) == len(V.VOICES)  # each slot sounds different
    for v in V.VOICES:
        assert sapi.SLOT_NATIVE[v] == ("Zira" if V.GENDERS[v] == "female" else "David")
