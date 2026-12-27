"""Story mode core (clipcart_core.video.story): the scene and look parsers, the prompt rule, the join rules and the
length rules. Pure: no ffmpeg (the join pipeline is in test_story_joins.py / test_story_ffmpeg.py)."""

from __future__ import annotations

import pytest

from clipcart_core.video import story

G1 = "11111111-1111-4111-8111-111111111111"
I1 = "22222222-2222-4222-8222-222222222222"
I2 = "33333333-3333-4333-8333-333333333333"


def _scene(image_id: str = I1, **kw) -> dict:
    return {"generationId": G1, "imageId": image_id, "motion": "SENTINEL she smiles", "camera": "zoom_in", **kw}


def _legacy(n: int) -> list[dict]:
    return [_scene() for _ in range(n)]


# ------------------------------------------------------------------ parse_scenes
def test_parse_scenes_reads_ids_motion_camera_and_sequence_fields():
    out = story.parse_scenes([_scene(seq=0, join="cut", place="@ SENTINEL beach"),
                              _scene(I2, camera="orbit_left", seq=0, join="continue", place="")])
    assert [s.image_id for s in out] == [I1, I2]
    assert out[1] == story.Scene(G1, I2, "SENTINEL she smiles", "orbit_left", 0, "continue", "")
    assert out[0].place == "@ SENTINEL beach"
    assert story.parse_scenes([_scene(), {k: v for k, v in _scene(I2).items() if k != "camera"}])[1].camera == "auto"


def test_legacy_rows_without_seq_join_place_read_as_one_dissolved_sequence():
    out = story.parse_scenes(_legacy(6))
    assert [s.seq for s in out] == [0] * 6
    assert [s.join for s in out] == ["cut"] + ["dissolve"] * 5
    assert all(s.place == "" for s in out)


def test_missing_seq_inherits_the_previous_scene():
    out = story.parse_scenes([_scene(), _scene(seq=1, join="dissolve"), _scene(), _scene(seq=2)])
    assert [s.seq for s in out] == [0, 1, 1, 2]


def test_null_place_reads_as_empty():
    assert story.parse_scenes([_scene(place=None), _scene()])[0].place == ""


def test_scene_count_limits():
    assert len(story.parse_scenes(_legacy(story.MAX_SCENES))) == 36
    with pytest.raises(ValueError):
        story.parse_scenes(_legacy(story.MAX_SCENES + 1))


def test_continue_across_a_sequence_change_is_kept_by_the_parser():
    out = story.parse_scenes([_scene(), _scene(seq=1, join="continue")])
    assert out[1].join == "continue"
    assert story.planned_joins(out) == ["cut", "dissolve"]


@pytest.mark.parametrize("raw", [
    None, {}, "x", [], [_scene()],
    [_scene(), _scene(motion="")], [_scene(), _scene(motion="   ")], [_scene(), _scene(motion="a" * 201)],
    [_scene(), _scene(motion=5)], [_scene(), _scene(camera="spin")], [_scene(), _scene(imageId="nope")],
    [_scene(), _scene(generationId=None)], [_scene(), "scene"],
    # sequence rules
    [_scene(seq=1), _scene(seq=1)],  # scene 1 must be seq 0
    [_scene(), _scene(seq=2)],  # a jump of 2
    [_scene(seq=0), _scene(seq=1), _scene(seq=0)],  # going back
    [_scene(), _scene(seq=True)], [_scene(), _scene(seq=1.0)], [_scene(), _scene(seq="1")],
    # join rules
    [_scene(join="dissolve"), _scene()], [_scene(join="continue"), _scene()],
    [_scene(), _scene(join="wipe")], [_scene(), _scene(join=None)], [_scene(), _scene(join="CUT")],
    # place rules
    [_scene(), _scene(place="p" * 201)], [_scene(), _scene(place=7)],
])
def test_parse_scenes_refuses_a_tampered_list(raw):
    with pytest.raises(ValueError):
        story.parse_scenes(raw)


def test_text_limits_count_code_points():
    story.parse_scenes([_scene(), _scene(motion="\U0001F600" * 200, place="\U0001F600" * 200)])


# ------------------------------------------------------------------ look + prompt
@pytest.mark.parametrize("settings, look", [
    ({"v": 1, "camera": "auto", "look": {"style": " cinematic ", "outfit": "red coat"}},
     story.Look("cinematic", "red coat")),
    ({"look": {"style": "x"}}, story.Look("x", "")),
    ({"look": {"style": 5, "outfit": None}}, story.Look()),
    ({"look": {"style": "s" * 201, "outfit": "o" * 200}}, story.Look("", "o" * 200)),
    ({"look": "cinematic"}, story.Look()),
    ({}, story.Look()), (None, story.Look()), ([], story.Look()), ("x", story.Look()),
])
def test_parse_look_never_raises(settings, look):
    assert story.parse_look(settings) == look


def test_scene_prompt_order_is_motion_place_outfit_style():
    s = story.Scene(G1, I1, " she walks ", place="a beach at dusk")
    assert story.scene_prompt(s, story.Look("cinematic, natural light", "red coat")) == \
        "she walks, a beach at dusk, red coat, cinematic, natural light"


def test_scene_prompt_drops_blank_parts():
    s = story.Scene(G1, I1, "she walks", place="   ")
    assert story.scene_prompt(s, story.Look("", "")) == "she walks"
    assert story.scene_prompt(s, story.Look("film look", "")) == "she walks, film look"
    assert story.compose(["a", "", " ", "b"]) == "a, b"


# ------------------------------------------------------------------ joins
def _scenes(*specs: tuple[int, str]) -> list[story.Scene]:
    return [story.Scene(G1, I1, "m", seq=seq, join=join) for seq, join in specs]


def test_planned_joins_keep_valid_joins_and_fix_continue_across_sequences():
    s = _scenes((0, "cut"), (0, "continue"), (0, "dissolve"), (1, "continue"), (1, "cut"), (2, "dissolve"))
    assert story.planned_joins(s) == ["cut", "continue", "dissolve", "dissolve", "cut", "dissolve"]


@pytest.mark.parametrize("planned, end_frame, prev_ok, this_fallback, want", [
    ("continue", True, True, False, "continue"),
    ("continue", False, True, False, "cut"),  # the engine has no end frame
    ("continue", True, False, False, "cut"),  # the previous clip did not pass
    ("continue", True, True, True, "cut"),  # this clip is a Ken Burns fallback
    ("cut", False, False, True, "cut"),
    ("dissolve", False, False, True, "dissolve"),
])
def test_effective_join(planned, end_frame, prev_ok, this_fallback, want):
    assert story.effective_join(planned, end_frame=end_frame, prev_ok=prev_ok, this_fallback=this_fallback) == want


def test_effective_join_refuses_unknown():
    with pytest.raises(ValueError):
        story.effective_join("wipe", end_frame=True, prev_ok=True, this_fallback=False)


# ------------------------------------------------------------------ lengths
@pytest.mark.parametrize("n, seconds, rounded", [(2, 9.5, 10), (3, 14.0, 14), (6, 27.5, 28), (12, 54.5, 55),
                                                 (36, 162.5, 163)])
def test_story_length(n, seconds, rounded):
    assert story.story_seconds(n) == pytest.approx(seconds)
    assert story.duration_s(n) == rounded
    assert story.MIN_DURATION_S <= rounded <= story.MAX_DURATION_S


def test_duration_is_clamped_to_2_and_180():
    assert story.duration_s(0) == 2 and story.duration_s(1) == 5
    assert story.duration_s(100) == story.MAX_DURATION_S == 180


def test_contract_constants():
    assert (story.MIN_SCENES, story.MAX_SCENES, story.CLIP_S, story.SEAM_S) == (2, 36, 5, 0.5)
    assert (story.MOTION_MAX, story.PLACE_MAX, story.LOOK_MAX, story.VOICEOVER_MAX) == (200, 200, 200, 2500)
    assert story.JOINS == ("cut", "dissolve", "continue")
    assert (story.DISSOLVE_S, story.TRIM_S) == (0.5, 0.25)


# ------------------------------------------------------------------ number formatting (the only argv numbers)
@pytest.mark.parametrize("x, s", [(0, "0"), (1.0, "1"), (0.5, "0.5"), (12.3456, "12.346"), (1e-9, "0")])
def test_fmt(x, s):
    assert story._fmt(x) == s


@pytest.mark.parametrize("x, s", [(-12.5, "-12.5"), (3, "3"), (-0.0001, "0"), (0, "0"), (-1e-9, "0"),
                                  (-0.0006, "-0.001")])
def test_sfmt(x, s):
    assert story._sfmt(x) == s


@pytest.mark.parametrize("x", [float("nan"), float("inf"), -1.0])
def test_fmt_refuses(x):
    with pytest.raises(ValueError):
        story._fmt(x)


@pytest.mark.parametrize("x", [float("nan"), float("-inf")])
def test_sfmt_refuses(x):
    with pytest.raises(ValueError):
        story._sfmt(x)
