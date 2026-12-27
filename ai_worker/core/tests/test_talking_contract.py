"""Talking contract: Python clipcart_core.talking == the web's TS lists and messages == the worker's job types.

The DB side: the talking migration's CHECKs for kind and voice (`*_talking_videos.sql`) and the 3-minute widening of
prompt, duration_s and audio_duration_ms (`*_talking_3min.sql`); found by glob, not by number.
"""

from __future__ import annotations

import re
from pathlib import Path

from clipcart_core.talking import api, script, voices

REPO = Path(__file__).resolve().parents[3]
LIB = REPO / "apps" / "web" / "src" / "lib"
VOICES_TS = (LIB / "voices.ts").read_text(encoding="utf-8")
TALKING_TS = (LIB / "talking-schemas.ts").read_text(encoding="utf-8")
SCHEMA_TS = (REPO / "apps" / "web" / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
DB_PY = (REPO / "ai_worker" / "local_gpu" / "src" / "clipcart_local" / "db.py").read_text(encoding="utf-8")


def _ts_list(src: str, name: str) -> list[str]:
    m = re.search(rf"export const {name}\s*=\s*\[(.*?)\]", src, re.S)
    assert m, name
    return re.findall(r'"([a-z_]+)"', m.group(1))


def test_voice_ids_match():
    assert re.findall(r'\{ id: "([a-z0-9_]+)"', VOICES_TS) == list(voices.VOICES)
    assert f'DEFAULT_VOICE: VoiceId = "{voices.DEFAULT_VOICE}"' in VOICES_TS
    for slot, label in voices.LABELS.items():
        assert f'{{ id: "{slot}", label: "{label}"' in VOICES_TS


def test_stages_match():
    assert _ts_list(TALKING_TS, "TALKING_STAGES") == list(api.STAGES)


def test_script_limit_and_messages_match():
    assert f"export const SCRIPT_MAX = {api.SCRIPT_MAX};" in TALKING_TS
    assert f"export const MAX_AUDIO_S = {api.MAX_AUDIO_MS // 1000};" in TALKING_TS
    for key, message in script.MESSAGES.items():
        if key == "length":
            assert "length: `Must be 1-${SCRIPT_MAX} characters`," in TALKING_TS
        else:
            assert f'{key}: "{message}",' in TALKING_TS, key


def test_video_kinds_and_job_types_match_the_worker():
    # Story mode (0017) adds the story kind and its generate_story job (test_story_contract.py checks the rest);
    # story scripts (0021) add the script kind, which reuses generate_story (test_script_contract.py).
    assert _ts_list(SCHEMA_TS, "VIDEO_KINDS") == ["animate", "talking", "story", "script"]
    assert _ts_list(SCHEMA_TS, "VIDEO_JOB_TYPES") == ["generate_video", "generate_talking", "generate_story"]
    assert 'VIDEO_JOB_TYPES = ("generate_video", "generate_talking", "generate_story")' in DB_PY


def test_openapi_matches():
    import yaml

    spec = yaml.safe_load((REPO / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    s = spec["components"]["schemas"]
    assert s["VoiceId"]["enum"] == list(voices.VOICES)
    assert s["VideoKind"]["enum"] == ["animate", "talking", "story", "script"]
    assert s["VideoStage"]["enum"] == list(api.STAGES)
    assert s["CreateTalkingVideoRequest"]["properties"]["script"]["maxLength"] == api.SCRIPT_MAX
    assert "/api/v1/videos/talking" in spec["paths"]


def test_the_migration_checks_match():
    migrations = REPO / "apps" / "web" / "src" / "db" / "migrations"
    mig = next(migrations.glob("*_talking_videos.sql")).read_text("utf-8")
    assert "'animate','talking'" in mig
    assert "'generate_video','generate_talking'" in mig
    widen = next(migrations.glob("*_talking_3min.sql")).read_text("utf-8")
    assert f"\"audio_duration_ms\" BETWEEN 1 AND {api.MAX_AUDIO_MS})" in widen
    assert f"'talking' AND \"videos\".\"duration_s\" BETWEEN 1 AND {api.MAX_AUDIO_MS // 1000})" in widen
    assert f"'talking' AND char_length(\"videos\".\"prompt\") BETWEEN 1 AND {api.SCRIPT_MAX})" in widen
    assert "'animate' AND char_length(\"videos\".\"prompt\") BETWEEN 1 AND 500)" in widen  # VIDEO_PROMPT_MAX


def test_the_drizzle_schema_matches():
    assert f"export const MAX_TALKING_S = {api.MAX_AUDIO_MS // 1000};" in SCHEMA_TS
    assert f"<> 'script' AND ${{t.audioDurationMs}} BETWEEN 1 AND {api.MAX_AUDIO_MS})" in SCHEMA_TS  # 0021 split it
    # story mode (0017) adds a story branch after the talking one
    assert f"${{t.kind}} = 'talking' AND ${{t.durationS}} BETWEEN 1 AND {api.MAX_AUDIO_MS // 1000})" in SCHEMA_TS
    assert f"${{t.kind}} = 'talking' AND char_length(${{t.prompt}}) BETWEEN 1 AND {api.SCRIPT_MAX})" in SCHEMA_TS
