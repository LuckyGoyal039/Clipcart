"""Hostile story scripts (videos.kind "script"), core side, pure: the stored plan under tampering, the 12-minute cut,
the one voice track, the part names, the 12-minute encode and the multi-face scores. No ffmpeg, no I/O (one
subprocess for the cross-process part-name check).

A test marked xfail(strict=True, reason="REAL BUG: ...") encodes the behaviour the feature SHOULD have and fails on
the code it was written against; it turns red (XPASS) once the bug is fixed, so the marker must then be removed."""

from __future__ import annotations

import copy
import json
import math
import os
import random
import re
import subprocess
import sys
import uuid
from pathlib import Path

import numpy as np
import pytest
from test_script_core import _scenes, _settings

from clipcart_core.talking.voices import NARRATOR_VOICE, VOICES
from clipcart_core.video import coherency, joins, script

FPS = script.SCRIPT_FPS
MAX_FRAMES = script.SCRIPT_MAX_S * FPS  # 18000


def _uid(n: int) -> str:
    return str(uuid.UUID(int=n))


def _parse(scenes, settings):
    return script.parse_script(scenes, settings)


# ------------------------------------------------------------------ tampered videos.scenes
WEIRD = [None, True, False, -1, 1.5, float("nan"), float("inf"), "0", "", [], {}, [0, 0], 10**30, -(10**30), "\x00"]


@pytest.mark.parametrize(("field", "value"), [
    ("speaker", -1), ("speaker", 2), ("speaker", True), ("speaker", False), ("speaker", 1.0), ("speaker", "0"),
    ("speaker", 2**70), ("speaker", float("nan")),
    ("place", -1), ("place", 2), ("place", None), ("place", True), ("place", 0.0),
    ("setup", -1), ("setup", 3), ("setup", None), ("setup", True), ("setup", "1"),
    ("cast", [-1]), ("cast", [2]), ("cast", [True]), ("cast", [0.0]), ("cast", None), ("cast", {"0": 0}),
    ("cast", list(range(script.SCRIPT_MAX_CAST + 1))),
    ("line", float("nan")), ("line", 1.5), ("line", 1.0), ("line", "1"), ("line", None), ("line", -3),
    ("kind", None), ("kind", "Dialogue"), ("shot", "two"), ("shot", None),
    ("text", None), ("text", 123), ("text", ["hi"]), ("text", "x" * (script.SCRIPT_SCENE_TEXT_MAX + 1)),
    ("text", "\n\t "), ("direction", 5), ("direction", "d" * (script.SCRIPT_DESC_MAX + 1)),
])
def test_a_tampered_scene_field_is_a_value_error(field, value):
    """Every index is checked against the plan, bools are not ints, floats/NaN are not line numbers, and the only
    exception is ValueError (the job maps exactly that to a final 'bad payload' failure)."""
    raw = _scenes()
    raw[0][field] = value
    with pytest.raises(ValueError):
        _parse(raw, _settings())


@pytest.mark.parametrize("raw", [None, {}, "[]", [None], [[]], [1], [{}], {"0": _scenes()[0]}])
def test_scenes_that_are_not_a_list_of_objects_are_a_value_error(raw):
    with pytest.raises(ValueError):
        _parse(raw, _settings())


def test_scene_counts_and_text_at_the_exact_limits():
    one = dict(_scenes()[0], text="t" * script.SCRIPT_SCENE_TEXT_MAX,
               direction="d" * script.SCRIPT_DESC_MAX, line=script.SCRIPT_MAX_LINES)
    scenes, _ = _parse([dict(one) for _ in range(script.SCRIPT_MAX_SCENES)], _settings())
    assert len(scenes) == script.SCRIPT_MAX_SCENES and len(scenes[0].text) == script.SCRIPT_SCENE_TEXT_MAX
    with pytest.raises(ValueError):
        _parse([dict(one) for _ in range(script.SCRIPT_MAX_SCENES + 1)], _settings())
    # 600 code points of astral characters is still 600 (Python counts code points, like the web's cpLen)
    scenes, _ = _parse([dict(one, text="\U0001F600" * script.SCRIPT_SCENE_TEXT_MAX)], _settings())
    assert len(scenes[0].text) == script.SCRIPT_SCENE_TEXT_MAX


# ------------------------------------------------------------------ tampered videos.settings.script
def _cast(i: int, **over):
    c = {"name": f"P{i}", "description": "", "gender": "female", "voice": "en_us_female",
         "image": {"kind": "generation_image", "generationId": _uid(100 + i), "imageId": _uid(200 + i)}}
    c.update(over)
    return c


@pytest.mark.parametrize("change", [
    lambda s: s.update(narrator={"voice": "bm_fable"}),  # a Kokoro id, not a catalogue id
    lambda s: s.update(narrator={"voice": None}),
    lambda s: s.update(narrator="en_narrator"),
    lambda s: s.update(narrator={"voice": ["en_narrator"]}),
    lambda s: s.update(cast=[_cast(i) for i in range(script.SCRIPT_MAX_CAST + 1)]),
    lambda s: s["cast"][0].update(voice=None),
    lambda s: s["cast"][0].update(voice="EN_US_FEMALE"),
    lambda s: s["cast"][0].update(name="   "),
    lambda s: s["cast"][0].update(name=7),
    lambda s: s["cast"][0].update(description="d" * (script.SCRIPT_DESC_MAX + 1)),
    lambda s: s["cast"][0].pop("image"),
    lambda s: s["cast"][0].update(image=None),
    lambda s: s["cast"][0]["image"].update(generationId=_uid(1) + "\n"),
    lambda s: s["cast"][0]["image"].update(generationId=_uid(1)[:-1]),
    lambda s: s["cast"][1]["image"].update(photoId=None),
    lambda s: s.update(setups=[dict(s["setups"][0]) for _ in range(script.SCRIPT_MAX_SETUPS + 1)]),
    lambda s: s["setups"][0].update(place=-1),
    lambda s: s["setups"][0].update(place=True),
    lambda s: s["setups"][0].update(cast=[-1]),
    lambda s: s["setups"][0].update(cast=[2]),
    lambda s: s["setups"][0].update(generationId=None),
    lambda s: s["setups"][0].update(shot=None),
    lambda s: s.update(places=["p"] * (script.SCRIPT_MAX_SCENES + 1)),
    lambda s: s.update(places=["p" * (script.SCRIPT_LINE_MAX + 1), "a park"]),
    lambda s: s.update(places="a kitchen"),
    lambda s: s.update(places=[1, 2]),
    lambda s: s.update(style=5),
    lambda s: s.update(style=["warm"]),
    lambda s: s.update(aspect=None),
    lambda s: s.update(v="1"),
    lambda s: s.update(plannedCut={"line": 1.0, "lines": 3}),
    lambda s: s.update(plannedCut={"line": True, "lines": 3}),
    lambda s: s.update(plannedCut={"line": 2}),
    lambda s: s.update(plannedCut=[2, 3]),
])
def test_a_tampered_setting_is_a_value_error(change):
    s = copy.deepcopy(_settings())
    change(s["script"])
    with pytest.raises(ValueError):
        script.parse_plan(s)


def test_settings_at_the_exact_limits_are_accepted():
    s = _settings(cast=[_cast(i, voice=VOICES[i % len(VOICES)], name="N" * script.SCRIPT_NAME_MAX,
                              description="d" * script.SCRIPT_DESC_MAX) for i in range(script.SCRIPT_MAX_CAST)],
                  setups=[{"generationId": _uid(300 + i), "shot": "wide", "place": i % 2,
                           "cast": list(range(script.SCRIPT_MAX_CAST))} for i in range(script.SCRIPT_MAX_SETUPS)],
                  style="s" * script.SCRIPT_STYLE_MAX, places=["p" * script.SCRIPT_LINE_MAX] * 2,
                  narrator={"voice": NARRATOR_VOICE})
    plan = script.parse_plan(s)
    assert len(plan.cast) == script.SCRIPT_MAX_CAST and len(plan.setups) == script.SCRIPT_MAX_SETUPS


def _mutate(rng: random.Random, doc):
    """Replace one random leaf (or container) of `doc` with a weird value."""
    node, path = doc, []
    while True:
        if isinstance(node, dict) and node:
            k = rng.choice(sorted(node))
        elif isinstance(node, list) and node:
            k = rng.randrange(len(node))
        else:
            break
        path.append((node, k))
        if rng.random() < 0.35:
            break
        node = node[k]
    if not path:
        return
    parent, k = path[-1]
    parent[k] = copy.deepcopy(rng.choice(WEIRD))


def test_fuzzed_scenes_and_settings_parse_or_raise_value_error_never_anything_else():
    """400 random one-leaf mutations of a valid stored plan: each one parses into in-range indices or raises
    ValueError. A TypeError/KeyError/IndexError here would escape the job's `except ValueError` and crash it."""
    rng = random.Random(20261226)
    for _ in range(400):
        scenes, settings = _scenes(), _settings()
        _mutate(rng, rng.choice([scenes, settings]))
        try:
            parsed, plan = _parse(scenes, settings)
        except ValueError:
            continue
        for sc in parsed:
            assert sc.speaker is None or (type(sc.speaker) is int and 0 <= sc.speaker < len(plan.cast))
            assert type(sc.setup) is int and 0 <= sc.setup < len(plan.setups)
            assert type(sc.place) is int and 0 <= sc.place < len(plan.places)
            assert all(type(i) is int and 0 <= i < len(plan.cast) for i in sc.cast)
            assert type(sc.line) is int and 1 <= sc.line <= script.SCRIPT_MAX_LINES
            assert 1 <= len(sc.text) <= script.SCRIPT_SCENE_TEXT_MAX and sc.text.strip()
        assert plan.narrator_voice is None or plan.narrator_voice in VOICES
        assert all(m.voice in VOICES for m in plan.cast)


# ------------------------------------------------------------------ keyframe fallback never points nowhere
def test_keyframe_fallback_always_points_at_a_ready_picture_or_a_real_portrait():
    rng = random.Random(7)
    for _ in range(300):
        n_cast = rng.randint(0, 3)
        n_places = rng.randint(1, 3)
        setups = [{"generationId": _uid(400 + i), "shot": rng.choice(script.SHOTS), "place": rng.randrange(n_places),
                   "cast": sorted(rng.sample(range(n_cast), rng.randint(0, n_cast)))} for i in range(rng.randint(1, 6))]
        plan = script.parse_plan(_settings(cast=[_cast(i) for i in range(n_cast)], setups=setups,
                                           places=[f"p{i}" for i in range(n_places)]))
        ready = {i: "img" for i in range(len(setups)) if rng.random() < 0.5}
        for k in range(len(setups)):
            st = plan.setups[k]
            sc = script.ScriptScene(1, "action", None, "x", "", st.place, st.shot, k, st.cast)
            fb = script.keyframe_fallback(sc, plan, ready)
            if fb is None:
                assert n_cast == 0
                continue
            kind, i = fb
            if kind == "setup":
                assert i in ready and i < k and plan.setups[i].place == st.place
            else:
                assert kind == "portrait" and 0 <= i < n_cast


# ------------------------------------------------------------------ the 12-minute cut
def _joined(frames):
    """Frames of the real joined timeline when every seam is a cut (the longest it can be; dissolves shorten it)."""
    return joins.total_frames(joins.plan_clips(frames, ["cut"] * len(frames), FPS))


def test_real_cut_boundary_exactly_720_kept_one_frame_more_cut():
    # two scenes: (9000 - 12) + (9024 - 12) = 18000 frames on the joined timeline (720.00 s) -> both kept
    # (expectation moved one frame from the first hostile round, which charged the buggy 0.5 s per seam)
    assert _joined([9000, 9024]) == MAX_FRAMES
    assert script.real_cut([9000, 9024]) == 2
    assert script.real_cut([9000, 9025]) == 1  # one frame (0.04 s) over -> the second is cut
    assert script.real_cut([MAX_FRAMES * 3]) == 1  # never zero scenes


def test_real_cut_only_drops_a_suffix_and_never_grows_when_scenes_get_longer():
    rng = random.Random(11)
    for _ in range(300):
        frames = [script.scene_frames(rng.choice([0, 0, rng.randint(0, 45_000)])) for _ in range(rng.randint(1, 160))]
        keep = script.real_cut(frames)
        assert 1 <= keep <= len(frames)
        assert keep == 1 or _joined(frames[:keep]) <= MAX_FRAMES
        if keep < len(frames):  # the next scene really did not fit
            assert _joined(frames[:keep + 1]) > MAX_FRAMES
        j = rng.randrange(len(frames))
        longer = list(frames)
        longer[j] += rng.randint(1, 400)
        assert script.real_cut(longer) <= keep  # measured speech longer than planned: the cut only moves earlier


# Was a real bug: real_cut charged SCRIPT_SEAM_S = 0.5 s per scene while the joins trim 2 x 6 frames = 0.48 s at 25 fps,
# so the kept scenes could run past 720 s; it now counts the joins' own frames.
@pytest.mark.parametrize("frames", [
    [script.scene_frames(0)] * script.SCRIPT_MAX_SCENES,  # 160 short scenes, one place: keeps 154 = 720.72 s
    [133] + [132] * 149,  # 150 scenes whose real timeline is 18001 frames: one frame over must be cut
], ids=["160-short-scenes", "one-frame-over"])
def test_the_kept_scenes_fit_in_720_s_on_the_real_joined_timeline(frames):
    keep = script.real_cut(frames)
    plans = joins.plan_clips(frames[:keep], ["cut"] * keep, FPS)  # one place: every seam is a cut
    assert joins.total_frames(plans) <= MAX_FRAMES


# ------------------------------------------------------------------ the one voice track
def test_timeline_audio_never_overlaps_and_keeps_each_line_inside_its_own_scene():
    """Random scenes (lengths from real speech, places that change -> dissolves): every line lies inside its own
    clip's kept frames, lines never overlap and come in scene order, and the track is exactly the video's length."""
    rng = random.Random(3)
    rate = 8000
    off = script.speech_offset_s(FPS)
    for _ in range(60):
        n = rng.randint(1, 14)
        ms = [rng.choice([0, rng.randint(200, 40_000)]) for _ in range(n)]
        places = [0]
        for _k in range(n - 1):
            places.append(places[-1] if rng.random() < 0.5 else places[-1] + 1)
        frames = [script.scene_frames(m) for m in ms]
        plans = joins.plan_clips(frames, ["cut"] + ["cut" if places[k] == places[k - 1] else "dissolve"
                                                    for k in range(1, n)], FPS)
        total = joins.total_frames(plans)
        speech = [None if m == 0 else np.full(round(m / 1000 * rate), 0.25, dtype=np.float32) for m in ms]
        track = script.timeline_audio(plans, speech, FPS, total, off, rate)
        assert track.size == round(total / FPS * rate)
        assert float(track.max(initial=0.0)) <= 0.25 + 1e-6  # nothing was summed on top of another line
        starts = script.clip_starts(plans)
        prev_end = -1
        for k, (p, sp) in enumerate(zip(plans, speech, strict=True)):
            if sp is None:
                continue
            at = round((starts[k] / FPS + off) * rate)
            lo = (starts[k] + p.head_trim) / FPS * rate
            hi = (starts[k] + p.frames - p.tail_trim) / FPS * rate
            assert at >= lo - 1 and at + sp.size <= hi + 1, (k, at, sp.size, lo, hi)
            assert at > prev_end  # in scene order, never overlapping the line before
            prev_end = at + sp.size
        assert float(track.sum()) == pytest.approx(0.25 * sum(s.size for s in speech if s is not None), rel=1e-4)


def test_timeline_audio_of_an_all_silent_script_is_silence_of_the_exact_length():
    plans = joins.plan_clips([129, 129, 145], ["cut", "dissolve", "cut"], FPS)
    total = joins.total_frames(plans)
    track = script.timeline_audio(plans, [None, np.zeros(0, dtype=np.float32), None], FPS, total,
                                  script.speech_offset_s(FPS))
    assert track.size == round(total / FPS * script.AUDIO_RATE)
    assert not track.any()


# ------------------------------------------------------------------ part names
def _spec(k: int = 0, **over):
    """The shape script_job._render_scene hashes (see its `spec`)."""
    s = {"v": 1, "k": k, "kind": "dialogue", "speaker": 0, "shot": "single", "cast": [0], "text": "Hello there.",
         "direction": "", "place": "a kitchen", "style": "warm film", "people": ["a woman"],
         "start": "k:" + _uid(9), "seed": 7, "voice": "en_us_female", "speechMs": 1234, "frames": 129,
         "size": [768, 432], "engine": "ltx_modal@1", "tts": "kokoro_modal@1", "lipsync": "latentsync_modal@1.5"}
    s.update(over)
    return s


@pytest.mark.parametrize(("field", "value"), [
    ("text", "Hello there!"), ("voice", "en_us_female_2"), ("seed", 8), ("start", "k:" + _uid(10)),
    ("start", "p:" + _uid(9)), ("engine", "ltx_modal@2"), ("tts", "kokoro_modal@2"),
    ("lipsync", "latentsync_modal@1.6"), ("speechMs", 1235), ("frames", 137), ("size", [432, 768]), ("k", 1),
    ("speaker", None), ("cast", [0, 1]), ("direction", "angrily"), ("style", ""), ("people", ["a man"]),
])
def test_the_part_name_changes_with_everything_that_shapes_the_clip(field, value):
    assert script.part_hash(_spec(**{field: value})) != script.part_hash(_spec())


def test_part_names_never_collide_across_160_identical_scenes():
    names = {script.part_hash(_spec(k)) for k in range(script.SCRIPT_MAX_SCENES)}
    assert len(names) == script.SCRIPT_MAX_SCENES
    for k in range(3):
        assert re.fullmatch(r"[0-9a-f]{16}", script.part_hash(_spec(k)))


@pytest.mark.parametrize("text", ["\ud800 lone surrogate", "caf\u00e9 \U0001F600", "nul\x00byte", "\u202eRTL"])
def test_part_hash_takes_any_text(text):
    assert re.fullmatch(r"[0-9a-f]{16}", script.part_hash(_spec(text=text)))


def test_part_names_are_the_same_in_another_process_with_another_hash_seed():
    """Resume happens in a new process (a retry, a stale reset): the name must not depend on hash(), dict order or
    randomness."""
    spec = _spec(text="caf\u00e9 \U0001F600", cast=[2, 0, 1])
    here = script.part_hash(spec)
    reordered = json.dumps(dict(reversed(list(spec.items()))))
    code = ("import json, sys; from clipcart_core.video import script; "
            "print(script.part_hash(json.loads(sys.stdin.read())))")
    src = str(Path(script.__file__).resolve().parents[2])
    for seed in ("1", "4242"):
        env = {**os.environ, "PYTHONHASHSEED": seed,
               "PYTHONPATH": os.pathsep.join([src, os.environ.get("PYTHONPATH", "")])}
        out = subprocess.run([sys.executable, "-c", code], input=reordered, capture_output=True, text=True,
                             timeout=60, env=env)
        assert out.returncode == 0, out.stderr
        assert out.stdout.strip() == here


# ------------------------------------------------------------------ the 12-minute encode (B1)
def test_a_720_s_script_encodes_18000_frames_and_fits_its_200_mib():
    for frames in (MAX_FRAMES, MAX_FRAMES + 1, MAX_FRAMES + 80):
        kbps = joins.video_kbps(frames / FPS, script.SCRIPT_MAX_VIDEO_BYTES)
        args, n = joins.final_args(Path("l.txt"), Path("a.wav"), Path("o.mp4"), frames, FPS, kbps, "libx264",
                                   max_s=script.SCRIPT_MAX_S)
        assert n == MAX_FRAMES and args[args.index("-frames:v") + 1] == str(MAX_FRAMES)
        graph = args[args.index("-filter_complex") + 1]
        assert re.search(r"atrim=0:720(,|$)", graph), graph  # the voice is cut at the video's end too
    for seconds in (2, 10, 60, 180, 181, 300, 600, 719.96, 720):
        kbps = joins.video_kbps(seconds, script.SCRIPT_MAX_VIDEO_BYTES)
        assert joins.MIN_KBPS <= kbps <= joins.MAX_KBPS
        planned_bytes = (kbps + joins.AUDIO_KBPS) * 1000 / 8 * seconds
        assert planned_bytes <= script.SCRIPT_MAX_VIDEO_BYTES * joins.SIZE_HEADROOM + 1
    # the story default is untouched: 180 s / 50 MiB
    _, n = joins.final_args(Path("l.txt"), None, Path("o.mp4"), MAX_FRAMES, FPS, 1000, "libx264")
    assert n == 180 * FPS


def test_segments_cover_every_measured_length_with_valid_ltx_sizes():
    for ms in range(0, 61_000, 97):
        segs = script.segment_frames(ms)
        assert all(f % 8 == 1 and 9 <= f <= script.SEGMENT_FRAMES for f in segs)
        total = script.scene_frames(ms)
        assert total / FPS >= script.scene_seconds(ms) - 1e-9
        # the speech (after its lead) ends before the clip's tail trim: the joins never cut a word
        trim, _d = joins.seam_frames(FPS)
        end = script.speech_offset_s(FPS) + ms / 1000
        assert end <= (total - trim) / FPS + 1e-9, ms


# ------------------------------------------------------------------ several faces in one shot
class ListFaces:
    """A "frame" is the list of face embeddings in it."""

    def __init__(self) -> None:
        self.detects = 0

    def detect(self, frame):
        self.detects += 1
        return list(range(len(frame)))

    def score_embedding_norm(self, frame, face):
        return frame[face]


A = np.array([1.0, 0.0, 0.0], dtype=np.float32)
B = np.array([0.0, 1.0, 0.0], dtype=np.float32)


def test_multiface_with_no_face_detected_anywhere_scores_none_not_zero():
    faces = ListFaces()
    assert coherency.cast_face_scores([[], [], []], {0: A, 1: B}, faces) == {0: None, 1: None}
    assert coherency.identity_by_cast([{0: None, 1: None}]) is None


def test_multiface_with_no_reference_never_runs_the_detector():
    faces = ListFaces()
    assert coherency.cast_face_scores([[A], [B]], {}, faces) == {}
    assert coherency.cast_face_scores([[A], [B]], {0: None, 3: None}, faces) == {0: None, 3: None}
    assert faces.detects == 0


def test_multiface_a_speaker_missing_from_the_shot_scores_low_and_marks_the_scene_weak():
    """Only the listener (B) is on screen: the speaker (A) must not borrow B's face."""
    scores = coherency.cast_face_scores([[B], [B], [B]], {0: A, 1: B}, ListFaces())
    assert scores[1] == pytest.approx(1.0)
    assert scores[0] is not None and scores[0] < coherency.FACE_WEAK
    assert math.isfinite(coherency.identity_by_cast([scores]))
