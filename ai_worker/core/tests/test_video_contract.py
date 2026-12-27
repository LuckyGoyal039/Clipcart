"""Video enum contract: clipcart_core.video.api == apps/web/src/db/schema.ts == the 0007 migration CHECKs."""

from __future__ import annotations

import re
from pathlib import Path

from clipcart_core.video import api

REPO = Path(__file__).resolve().parents[3]
WEB = REPO / "apps" / "web"
SCHEMA_TS = (WEB / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
MIGRATION = next((WEB / "src" / "db" / "migrations").glob("0007_*.sql")).read_text(encoding="utf-8")


def _ts_tuple(name: str) -> list[str]:
    m = re.search(rf"export const {name}\s*=\s*\[(.*?)\]", SCHEMA_TS, re.S)
    assert m, name
    return re.findall(r'"([a-z_]+)"', m.group(1))


def _check_values(column: str) -> list[str]:
    m = re.search(rf'"videos"\."{column}" IN \((.*?)\)', MIGRATION)
    assert m, column
    return re.findall(r"'([a-z_]+)'", m.group(1))


def test_motions_and_aspects_match_schema_and_migration() -> None:
    assert _ts_tuple("VIDEO_MOTIONS") == list(api.MOTIONS) == _check_values("motion")
    assert _ts_tuple("VIDEO_ASPECTS") == list(api.ASPECTS) == _check_values("aspect")


def _ts_object(name: str) -> dict[str, str]:
    m = re.search(rf"export const {name}\s*=\s*\{{(.*?)\}}", SCHEMA_TS, re.S)
    assert m, name
    return dict(re.findall(r'(\w+):\s*"?(\w+)"?', m.group(1)))


def test_cameras_match_schema_and_start_with_the_motions() -> None:
    assert _ts_tuple("VIDEO_CAMERAS") == list(api.CAMERAS)
    assert len(api.CAMERAS) == 18 and len(set(api.CAMERAS)) == 18
    assert api.CAMERAS[:5] == api.MOTIONS
    # the motion CHECK is unchanged: V3 adds no migration
    assert _check_values("motion") == list(api.MOTIONS)


def test_camera_to_motion_mapping_matches() -> None:
    assert _ts_object("VIDEO_CAMERA_MOTION") == dict(api.CAMERA_TO_MOTION)
    assert set(api.CAMERA_TO_MOTION) == set(api.CAMERAS)
    assert set(api.CAMERA_TO_MOTION.values()) <= set(api.MOTIONS)
    assert all(api.CAMERA_TO_MOTION[m] == m for m in api.MOTIONS)


def test_intensity_bounds_match() -> None:
    assert _ts_object("VIDEO_INTENSITY") == {"min": "0", "max": "100", "default": "50"}
    assert (api.INTENSITY_MIN, api.INTENSITY_MAX, api.DEFAULT_INTENSITY) == (0, 100, 50)


def test_heartbeat_capabilities_shape_matches_the_web_schema() -> None:
    caps_ts = (WEB / "src" / "lib" / "video-capabilities.ts").read_text(encoding="utf-8")
    m = re.search(r"export const heartbeatVideoEngineSchema = z\.object\(\{(.*?)\n\}\);", caps_ts, re.S)
    assert m
    ts_keys = re.findall(r"^\s{2}(\w+):", m.group(1), re.M)
    assert sorted(ts_keys) == sorted([*api.FULL_CAPABILITIES.to_json(), "engine"])
    import yaml

    spec = yaml.safe_load((REPO / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    vc = spec["components"]["schemas"]["VideoCapabilities"]["properties"]
    assert set(vc) == {*api.FULL_CAPABILITIES.to_json(), "engine", "source"}
    assert vc["cameras"]["items"]["$ref"].endswith("/VideoCamera")


def test_statuses_match() -> None:
    assert "VIDEO_STATUSES = GENERATION_STATUSES" in SCHEMA_TS
    assert _ts_tuple("GENERATION_STATUSES") == list(api.STATUSES) == _check_values("status")


def test_job_type_and_size_cap() -> None:
    assert "generate_video" in _ts_tuple("JOB_TYPES")
    assert "'generate_video'" in MIGRATION
    assert f"BETWEEN 1 AND {api.MAX_VIDEO_BYTES}" in MIGRATION
    assert re.search(rf"MAX_VIDEO_BYTES = {api.MAX_VIDEO_BYTES:_}", SCHEMA_TS)


def test_openapi_matches() -> None:
    import yaml

    spec = yaml.safe_load((REPO / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    s = spec["components"]["schemas"]
    assert s["VideoMotion"]["enum"] == list(api.MOTIONS)
    assert s["VideoCamera"]["enum"] == list(api.CAMERAS)
    vi = s["VideoIntensity"]
    assert (vi["minimum"], vi["maximum"], vi["default"]) == (api.INTENSITY_MIN, api.INTENSITY_MAX, api.DEFAULT_INTENSITY)
    assert s["VideoAspect"]["enum"] == list(api.ASPECTS)
    assert s["VideoStatus"]["enum"] == list(api.STATUSES)
    from clipcart_core.talking import api as tapi

    assert s["VideoStage"]["enum"] == list(tapi.STAGES)  # V4: talking adds `speaking`
    req = s["CreateVideoRequest"]["properties"]
    assert req["durationS"]["enum"] == list(api.DURATIONS)
    assert req["prompt"]["maxLength"] == 500
    # The Video schema covers every kind: its bound is the biggest cap (a story script's), and its description
    # names both caps (every other kind stays at MAX_VIDEO_BYTES).
    size = s["Video"]["properties"]["video"]["properties"]["sizeBytes"]
    assert size["maximum"] == api.SCRIPT_MAX_VIDEO_BYTES > api.MAX_VIDEO_BYTES
    assert str(api.MAX_VIDEO_BYTES) in size["description"] and str(api.SCRIPT_MAX_VIDEO_BYTES) in size["description"]


def test_ts_stage_list_matches() -> None:
    types_ts = (WEB / "src" / "lib" / "video-types.ts").read_text(encoding="utf-8")
    m = re.search(r"export const VIDEO_STAGES = \[(.*?)\]", types_ts, re.S)
    # V4: VIDEO_STAGES lists every stage (talking adds `speaking`); an animate video skips `speaking`.
    from clipcart_core.talking import api as tapi

    assert m and re.findall(r'"([a-z_]+)"', m.group(1)) == list(tapi.STAGES)
    assert [s for s in tapi.STAGES if s != "speaking"] == list(api.STAGES)
    schemas_ts = (WEB / "src" / "lib" / "video-schemas.ts").read_text(encoding="utf-8")
    assert "export const VIDEO_DURATIONS = [3, 4, 5] as const;" in schemas_ts and api.DURATIONS == (3, 4, 5)
    assert "export const VIDEO_PROMPT_MAX = 500;" in schemas_ts


def test_key_layout_matches_storage_ts() -> None:
    storage_ts = (WEB / "src" / "server" / "storage.ts").read_text(encoding="utf-8")
    # A video with a character keeps u/{userId}/c/{characterId}/vid/{videoId}/; one with no character (a story
    # script) drops the c/{characterId}/ part, like a generation with no character.
    assert (
        "videoPrefix: (userId: string, characterId: string | null, videoId: string) =>\n"
        "    characterId ? `u/${userId}/c/${characterId}/vid/${videoId}/` : `u/${userId}/vid/${videoId}/`"
    ) in storage_ts
    policy = (REPO / "ai_worker" / "local_gpu" / "src" / "clipcart_local" / "policy.py").read_text(encoding="utf-8")
    assert 'return f"u/{user_id}/c/{character_id}/vid/{video_id}/"' in policy
    assert 'if character_id is None:\n        return f"u/{user_id}/vid/{video_id}/"' in policy
