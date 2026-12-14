"""Story contract: Python clipcart_core.video.story and clipcart_local.story_policy == the web's story-schemas.ts ==
docs/api/openapi.yaml == the 0017 migration (found by glob `*_story_videos.sql`, not by number)."""

from __future__ import annotations

import re
from pathlib import Path

from clipcart_core.video import story

REPO = Path(__file__).resolve().parents[3]
WEB = REPO / "apps" / "web"
STORY_TS = (WEB / "src" / "lib" / "story-schemas.ts").read_text(encoding="utf-8")
SCHEMA_TS = (WEB / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
POLICY_PY = (REPO / "ai_worker" / "local_gpu" / "src" / "clipcart_local" / "story_policy.py").read_text(encoding="utf-8")
MIGRATION = next((WEB / "src" / "db" / "migrations").glob("*_story_videos.sql")).read_text(encoding="utf-8")


def _ts_num(name: str) -> float:
    m = re.search(rf"export const {name} = ([0-9.]+);", STORY_TS)
    assert m, name
    return float(m.group(1))


def _py_int(name: str) -> int:
    m = re.search(rf"^{name}: Final\[int\] = (\d+)", POLICY_PY, re.M)
    assert m, name
    return int(m.group(1))


def test_constants_match():
    assert _ts_num("STORY_MIN_SCENES") == story.MIN_SCENES
    assert _ts_num("STORY_MAX_SCENES") == story.MAX_SCENES
    assert _ts_num("STORY_CLIP_S") == story.CLIP_S
    assert _ts_num("STORY_CROSSFADE_S") == story.CROSSFADE_S
    assert _ts_num("STORY_MOTION_MAX") == story.MOTION_MAX
    assert _ts_num("STORY_VOICEOVER_MAX") == story.VOICEOVER_MAX
    assert _ts_num("STORY_RENDER_START") == _py_int("RENDER_START")
    assert _ts_num("STORY_RENDER_END") == _py_int("RENDER_END")


def test_duration_rule_matches():
    """storyDurationS(n) == story.duration_s(n): the same formula, checked for every allowed scene count."""
    assert "Math.min(40, Math.max(2, Math.ceil(n * STORY_CLIP_S - (n - 1) * STORY_CROSSFADE_S" in STORY_TS
    import math

    for n in range(story.MIN_SCENES, story.MAX_SCENES + 1):
        js = min(40, max(2, math.ceil(n * story.CLIP_S - (n - 1) * story.CROSSFADE_S - 1e-9)))
        assert story.duration_s(n) == js, n
    assert [story.duration_s(n) for n in range(2, 7)] == [8, 12, 15, 19, 22]


def test_schema_and_migration_match():
    assert re.findall(r'"([a-z_]+)"', re.search(r"export const VIDEO_KINDS = \[(.*?)\]", SCHEMA_TS).group(1))[-1] == "story"
    assert "'animate','talking','story'" in MIGRATION
    assert ",'generate_story'));" in MIGRATION  # appended to every type the earlier migrations allow
    assert f"\"videos\".\"duration_s\" BETWEEN {story.MIN_DURATION_S} AND {story.MAX_DURATION_S}" in MIGRATION
    assert f"char_length(\"videos\".\"prompt\") BETWEEN 0 AND {story.VOICEOVER_MAX}" in MIGRATION
    assert 'ADD COLUMN IF NOT EXISTS "scenes" jsonb' in MIGRATION
    # The scene shape the web stores is the one parse_scenes reads.
    assert "export type StorySceneJson = { generationId: string; imageId: string; motion: string; camera: string };" in SCHEMA_TS
    scenes = [
        {"generationId": "9a9a9a9a-1111-4222-8333-444455556666", "imageId": "8b8b8b8b-1111-4222-8333-444455556666", "motion": "m", "camera": "auto"},
        {"generationId": "7a7a7a7a-1111-4222-8333-444455556666", "imageId": "6b6b6b6b-1111-4222-8333-444455556666", "motion": "n", "camera": "orbit_left"},
    ]
    assert [s.camera for s in story.parse_scenes(scenes)] == ["auto", "orbit_left"]


def test_openapi_matches():
    import yaml

    spec = yaml.safe_load((REPO / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    s = spec["components"]["schemas"]
    assert "story" in s["VideoKind"]["enum"]
    req = s["CreateStoryVideoRequest"]
    assert (req["properties"]["scenes"]["minItems"], req["properties"]["scenes"]["maxItems"]) == (story.MIN_SCENES, story.MAX_SCENES)
    assert req["properties"]["scenes"]["items"]["properties"]["motion"]["maxLength"] == story.MOTION_MAX
    assert req["properties"]["script"]["maxLength"] == story.VOICEOVER_MAX
    assert "story" in s["Video"]["required"] and "story" in s["Video"]["properties"]
    assert "/api/v1/videos/story" in spec["paths"]
