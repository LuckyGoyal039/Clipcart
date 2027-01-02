"""Story-script contract (kind "script"): Python clipcart_core.video.script == the web's script-schemas.ts == the
0021 migration (glob `*_script_videos.sql`) == the drizzle schema. The numbers are read from the TS file, so the two
sides cannot drift."""

from __future__ import annotations

import re
from pathlib import Path

from clipcart_core.talking import voices
from clipcart_core.video import api, script

REPO = Path(__file__).resolve().parents[3]
WEB = REPO / "apps" / "web"
TS = (WEB / "src" / "lib" / "script-schemas.ts").read_text(encoding="utf-8")
SCHEMA_TS = (WEB / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
MIGRATION = next((WEB / "src" / "db" / "migrations").glob("*_script_videos.sql")).read_text(encoding="utf-8")


def _ts_num(name: str) -> float:
    m = re.search(rf"export const {name} = ([0-9_.]+);", TS)
    assert m, name
    return float(m.group(1).replace("_", ""))


def _ts_str(name: str) -> str:
    m = re.search(rf'export const {name} = "([^"]*)";', TS)
    assert m, name
    return m.group(1)


def _ts_list(name: str) -> list[str]:
    m = re.search(rf"export const {name} = \[(.*?)\] as const;", TS)
    assert m, name
    return re.findall(r'"([a-z_]+)"', m.group(1))


NUMBERS = [
    "SCRIPT_MAX_S", "SCRIPT_MAX_SCENES", "SCRIPT_MAX_SETUPS", "SCRIPT_MAX_CAST", "SCRIPT_TEXT_MAX", "SCRIPT_MAX_LINES",
    "SCRIPT_LINE_MAX", "SCRIPT_DESC_MAX", "SCRIPT_NAME_MAX", "SCRIPT_MAX_VIDEO_BYTES", "SCRIPT_FPS", "SEGMENT_FRAMES",
    "SCENE_PARALLEL", "LEAD_S", "TAIL_S", "SCRIPT_SCENE_TEXT_MAX", "SCRIPT_STYLE_MAX", "SCRIPT_MIN_SCENE_S",
    "SCRIPT_SEAM_S", "SCRIPT_PAD_S",
]


def test_numbers_match():
    for name in NUMBERS:
        assert _ts_num(name) == getattr(script, name), name
    assert script.SCRIPT_MAX_VIDEO_BYTES == api.SCRIPT_MAX_VIDEO_BYTES == 200 * 2**20
    assert script.SCRIPT_MAX_SETUPS == 36 and script.SCRIPT_MAX_S == 720
    assert (script.SEGMENT_FRAMES - 1) % 8 == 0  # LTX takes 8k+1 frames


def test_strings_and_lists_match():
    assert _ts_str("SCRIPT_KEYFRAME_PACK") == script.SCRIPT_KEYFRAME_PACK
    assert _ts_str("SCRIPT_CAST_PACK") == script.SCRIPT_CAST_PACK
    assert _ts_list("SCRIPT_GENDERS") == list(script.GENDERS)
    assert _ts_list("SCRIPT_SHOTS") == list(script.SHOTS)
    assert _ts_list("SCRIPT_SCENE_KINDS") == list(script.KINDS)
    assert _ts_list("SCRIPT_ASPECTS") == list(script.ASPECTS)


def test_scene_length_rule_matches():
    """The web estimates a scene as max(MIN, chars/14 + LEAD + TAIL + 2*PAD); the worker measures the speech and
    uses the same formula (scene_seconds)."""
    assert "SCRIPT_CHARS_PER_SECOND" in TS and "2 * SCRIPT_PAD_S" in (WEB / "src" / "lib" / "script-plan.ts").read_text(
        encoding="utf-8")
    for ms in (0, 1000, 4199, 4200, 10_000, 20_000):
        assert script.scene_seconds(ms) == max(5, 0.35 + ms / 1000 + 0.45 + 2 * 0.25)


def test_the_migration_checks_match():
    assert "'animate','talking','story','script'" in MIGRATION
    assert f"'script' AND char_length(\"videos\".\"prompt\") BETWEEN 1 AND {script.SCRIPT_TEXT_MAX})" in MIGRATION
    assert f"'script' AND \"videos\".\"duration_s\" BETWEEN 2 AND {script.SCRIPT_MAX_S})" in MIGRATION
    assert f"\"audio_duration_ms\" BETWEEN 1 AND {script.SCRIPT_MAX_S * 1000})" in MIGRATION
    assert f"\"size_bytes\" BETWEEN 1 AND {script.SCRIPT_MAX_VIDEO_BYTES})" in MIGRATION
    assert f"\"size_bytes\" BETWEEN 1 AND {api.MAX_VIDEO_BYTES})" in MIGRATION  # other kinds keep 50 MiB


def test_schema_and_voices():
    assert 'export const VIDEO_KINDS = ["animate", "talking", "story", "script"] as const;' in SCHEMA_TS
    assert voices.NARRATOR_VOICE in voices.VOICES


def test_video_models_match_the_web():
    m = re.search(r"export const SCRIPT_MODELS = \[(.*?)\] as const;", TS)
    assert m
    assert tuple(re.findall(r'"([a-z0-9_]+)"', m.group(1))) == script.MODELS == ("ltx_2b", "ltx_13b", "ltx_2_5")
    assert re.search(r'export const SCRIPT_DEFAULT_MODEL: ScriptModel = "ltx_2b";', TS)
    assert script.DEFAULT_MODEL == "ltx_2b"
    assert _ts_num("SCRIPT_13B_MAX_S") == script.SCRIPT_13B_MAX_S == script.MODEL_MAX_S["ltx_13b"] == 60
    assert script.MODEL_MAX_S["ltx_2b"] == script.SCRIPT_MAX_S
    assert _ts_num("SCRIPT_25_MAX_S") == script.SCRIPT_25_MAX_S == script.MODEL_MAX_S["ltx_2_5"] == 60
    assert script.MODEL_ENGINE == {"ltx_13b": "ltx13_modal", "ltx_2_5": "ltx25_modal"}
