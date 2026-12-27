"""Story contract (long story): Python clipcart_core.video.story and clipcart_local.story_policy == the web's
story-schemas.ts / story-script.ts == docs/api/openapi.yaml == the migrations. 0017 (found by glob
`*_story_videos.sql`) added story mode; 0020 (glob `*_long_story.sql`) widened its CHECKs and added `coherency`."""

from __future__ import annotations

import math
import re
from pathlib import Path

from clipcart_core.video import story

REPO = Path(__file__).resolve().parents[3]
WEB = REPO / "apps" / "web"
STORY_TS = (WEB / "src" / "lib" / "story-schemas.ts").read_text(encoding="utf-8")
SCRIPT_TS = (WEB / "src" / "lib" / "story-script.ts").read_text(encoding="utf-8")
SCHEMA_TS = (WEB / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
POLICY_PY = (REPO / "ai_worker" / "local_gpu" / "src" / "clipcart_local" / "story_policy.py").read_text(encoding="utf-8")
MIGRATIONS = WEB / "src" / "db" / "migrations"
MIGRATION_0017 = next(MIGRATIONS.glob("*_story_videos.sql")).read_text(encoding="utf-8")
MIGRATION = next(MIGRATIONS.glob("*_long_story.sql")).read_text(encoding="utf-8")

# videos.coherency keys (PLAN section 2.6): the worker writes them, the web reads them, openapi documents them.
COHERENCY_KEYS = {"v", "score", "identity", "weak", "scenes"}
COHERENCY_SCENE_KEYS = {"status", "tries", "face", "flicker", "frozen", "black", "join", "seam"}


def _ts_num(name: str) -> float:
    m = re.search(rf"export const {name} = ([0-9.]+);", STORY_TS)
    assert m, name
    return float(m.group(1))


def _py_int(name: str) -> int:
    m = re.search(rf"^{name}: Final\[int\] = (\d+)", POLICY_PY, re.M)
    assert m, name
    return int(m.group(1))


def test_constants_match():
    assert _ts_num("STORY_MIN_SCENES") == story.MIN_SCENES == 2
    assert _ts_num("STORY_MAX_SCENES") == story.MAX_SCENES == 36
    assert _ts_num("STORY_CLIP_S") == story.CLIP_S == 5
    assert _ts_num("STORY_SEAM_S") == story.SEAM_S == 0.5
    assert _ts_num("STORY_MOTION_MAX") == story.MOTION_MAX == 200
    assert _ts_num("STORY_PLACE_MAX") == story.PLACE_MAX == 200
    assert _ts_num("STORY_LOOK_MAX") == story.LOOK_MAX == 200
    assert _ts_num("STORY_VOICEOVER_MAX") == story.VOICEOVER_MAX == 2500
    assert _ts_num("STORY_RENDER_START") == _py_int("RENDER_START")
    assert _ts_num("STORY_RENDER_END") == _py_int("RENDER_END")
    assert (story.MIN_DURATION_S, story.MAX_DURATION_S) == (2, 180)
    assert 'export const STORY_JOINS = ["cut", "dissolve", "continue"] as const;' in STORY_TS
    assert tuple(story.JOINS) == ("cut", "dissolve", "continue")
    assert "STORY_CROSSFADE_S" not in STORY_TS


def test_duration_rule_matches():
    """storyDurationS(n) == story.duration_s(n): the same formula, checked for every allowed scene count."""
    assert "Math.min(180, Math.max(2, Math.ceil(n * STORY_CLIP_S - (n - 1) * STORY_SEAM_S - 1e-9)))" in STORY_TS
    for n in range(story.MIN_SCENES, story.MAX_SCENES + 1):
        js = min(180, max(2, math.ceil(n * story.CLIP_S - (n - 1) * story.SEAM_S - 1e-9)))
        assert story.duration_s(n) == js, n
    assert [story.duration_s(n) for n in (2, 3, 6, 12, 36)] == [10, 14, 28, 55, 163]


def test_schema_and_migrations_match():
    kinds = re.findall(r'"([a-z_]+)"', re.search(r"export const VIDEO_KINDS = \[(.*?)\]", SCHEMA_TS).group(1))
    assert kinds[2] == "story"  # 0021 added "script" after it (test_script_contract.py)
    # 0017 keeps its original text (old DBs applied it as is).
    assert "'animate','talking','story'" in MIGRATION_0017
    assert ",'generate_story'));" in MIGRATION_0017
    assert "\"videos\".\"duration_s\" BETWEEN 2 AND 40)" in MIGRATION_0017
    assert "char_length(\"videos\".\"prompt\") BETWEEN 0 AND 500)" in MIGRATION_0017
    assert 'ADD COLUMN IF NOT EXISTS "scenes" jsonb' in MIGRATION_0017
    # 0020 widens the story branches to the long story's limits and adds the coherency column + CHECK.
    assert (
        f"(\"videos\".\"kind\" = 'story' AND \"videos\".\"duration_s\" BETWEEN {story.MIN_DURATION_S} AND {story.MAX_DURATION_S})"
        in MIGRATION
    )
    assert f"(\"videos\".\"kind\" = 'story' AND char_length(\"videos\".\"prompt\") BETWEEN 0 AND {story.VOICEOVER_MAX})" in MIGRATION
    assert 'ADD COLUMN IF NOT EXISTS "coherency" jsonb;' in MIGRATION
    assert (
        "CHECK (\"videos\".\"coherency\" IS NULL OR (\"videos\".\"kind\" = 'story' AND "
        "jsonb_typeof(\"videos\".\"coherency\") = 'object'))" in MIGRATION
    )
    # The drizzle schema says the same.
    assert f"${{t.kind}} = 'story' AND ${{t.durationS}} BETWEEN {story.MIN_DURATION_S} AND {story.MAX_DURATION_S})" in SCHEMA_TS
    assert f"${{t.kind}} = 'story' AND char_length(${{t.prompt}}) BETWEEN 0 AND {story.VOICEOVER_MAX})" in SCHEMA_TS
    assert 'coherency: jsonb("coherency").$type<StoryCoherencyJson | ScriptCoherency>(),' in SCHEMA_TS  # + 0021
    # The scene shape the web stores is the one parse_scenes reads (seq / join / place since 0020).
    assert 'join?: "cut" | "dissolve" | "continue";' in SCHEMA_TS
    assert "seq?: number;" in SCHEMA_TS and "place?: string;" in SCHEMA_TS
    new = [
        {"generationId": "9a9a9a9a-1111-4222-8333-444455556666", "imageId": "8b8b8b8b-1111-4222-8333-444455556666",
         "motion": "m", "camera": "auto", "seq": 0, "join": "cut", "place": "a kitchen"},
        {"generationId": "7a7a7a7a-1111-4222-8333-444455556666", "imageId": "6b6b6b6b-1111-4222-8333-444455556666",
         "motion": "n", "camera": "orbit_left", "seq": 1, "join": "dissolve", "place": ""},
        {"generationId": "7a7a7a7a-1111-4222-8333-444455556666", "imageId": "6b6b6b6b-1111-4222-8333-444455556666",
         "motion": "o", "camera": "auto", "seq": 1, "join": "continue", "place": ""},
    ]
    parsed = story.parse_scenes(new)
    assert [(s.camera, s.seq, s.join, s.place) for s in parsed] == [
        ("auto", 0, "cut", "a kitchen"), ("orbit_left", 1, "dissolve", ""), ("auto", 1, "continue", "")]
    # A row the old web wrote (no seq / join / place) still parses: one sequence, dissolves after scene 1.
    legacy = [{k: v for k, v in s.items() if k in ("generationId", "imageId", "motion", "camera")} for s in new[:2]]
    assert [(s.seq, s.join, s.place) for s in story.parse_scenes(legacy)] == [(0, "cut", ""), (0, "dissolve", "")]


def test_coherency_shape_matches():
    """The coherency keys the web types read == section 2.6 (the worker writes them through coherency.to_json)."""
    m = re.search(r"export type StoryCoherencySceneJson = \{(.*?)\};", SCHEMA_TS, re.S)
    assert m
    assert set(re.findall(r"^\s*([a-z]+):", m.group(1), re.M)) == COHERENCY_SCENE_KEYS
    m = re.search(r"export type StoryCoherencyJson = \{(.*?)\};", SCHEMA_TS, re.S)
    assert m
    assert set(re.findall(r"^\s*([a-z]+):", m.group(1), re.M)) == COHERENCY_KEYS


def test_worker_coherency_json_matches():
    """What the worker really writes has the same keys, version and statuses as the web reads."""
    from clipcart_core.video import coherency

    assert coherency.COHERENCY_VERSION == 1
    assert set(coherency.STATUSES) == set(re.findall(r'"(ok|weak|fallback)"', SCHEMA_TS))
    scene = coherency.SceneResult(status="ok", tries=1, face=0.6234, flicker=0.01, frozen=False, black=False, join="cut", seam=None)
    assert set(scene.to_json()) == COHERENCY_SCENE_KEYS
    out = coherency.coherency_json([scene], 0.7, final=True)
    assert set(out) == COHERENCY_KEYS
    assert out["v"] == 1
    assert [set(s) for s in out["scenes"]] == [COHERENCY_SCENE_KEYS]
    assert set(coherency.coherency_json([], None, final=False)) == COHERENCY_KEYS


def test_prompt_composition_matches():
    """The keyframe prompt (TS keyframePrompt) and the clip prompt (Python scene_prompt) add the same parts in the same
    order: [line or motion, place, outfit, style], blanks dropped, joined with ", "."""
    assert '[line, place, look.outfit ?? "", look.style ?? ""]' in SCRIPT_TS
    assert '.join(", ");' in SCRIPT_TS
    scene = story.parse_scenes([
        {"generationId": "9a9a9a9a-1111-4222-8333-444455556666", "imageId": "8b8b8b8b-1111-4222-8333-444455556666",
         "motion": "she smiles", "camera": "auto", "seq": 0, "join": "cut", "place": "a kitchen"},
        {"generationId": "9a9a9a9a-1111-4222-8333-444455556666", "imageId": "8b8b8b8b-1111-4222-8333-444455556666",
         "motion": "she waves", "camera": "auto", "seq": 0, "join": "cut", "place": ""},
    ])
    look = story.parse_look({"v": 1, "camera": "auto", "look": {"style": "cinematic", "outfit": "red coat"}})
    assert story.scene_prompt(scene[0], look) == "she smiles, a kitchen, red coat, cinematic"
    assert story.scene_prompt(scene[1], look) == "she waves, red coat, cinematic"
    assert story.scene_prompt(scene[1], story.parse_look({})) == "she waves"
    # settings.look as the story route stores it (blank keys dropped) is what parse_look reads.
    assert "...(Object.keys(body.look).length ? { look: body.look } : {})" in (
        WEB / "src" / "app" / "api" / "v1" / "videos" / "story" / "route.ts").read_text(encoding="utf-8")


def test_openapi_matches():
    import yaml

    spec = yaml.safe_load((REPO / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    s = spec["components"]["schemas"]
    assert "story" in s["VideoKind"]["enum"]
    req = s["CreateStoryVideoRequest"]
    scenes = req["properties"]["scenes"]
    assert (scenes["minItems"], scenes["maxItems"]) == (story.MIN_SCENES, story.MAX_SCENES)
    item = scenes["items"]["properties"]
    assert item["motion"]["maxLength"] == story.MOTION_MAX
    assert item["place"]["maxLength"] == story.PLACE_MAX
    assert item["join"]["$ref"] == "#/components/schemas/StoryJoin"
    assert s["StoryJoin"]["enum"] == list(story.JOINS)
    assert req["properties"]["script"]["maxLength"] == story.VOICEOVER_MAX
    look = req["properties"]["look"]["properties"]
    assert look["style"]["maxLength"] == look["outfit"]["maxLength"] == story.LOOK_MAX
    assert "story" in s["Video"]["required"] and "story" in s["Video"]["properties"]
    assert set(s["StoryCoherency"]["properties"]) == COHERENCY_KEYS
    assert set(s["StoryCoherency"]["properties"]["scenes"]["items"]["properties"]) == COHERENCY_SCENE_KEYS
    board = s["CreateStoryboardRequest"]["properties"]["scenes"]
    assert (board["minItems"], board["maxItems"]) == (story.MIN_SCENES, story.MAX_SCENES)
    assert "/api/v1/videos/story" in spec["paths"]
    assert "/api/v1/packs/storyboard" in spec["paths"]
