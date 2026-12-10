"""Talking contract: Python clipcart_core.talking == the web's TS lists and messages == the worker's job types.

The DB side (the migration's CHECKs for kind, voice, duration and audio_duration_ms) joins this test with the
talking migration in V4 phase B (find it by glob `*_talking_videos.sql`, not by number).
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
DB_PY = (REPO / "python" / "local_gpu" / "src" / "clipcart_local" / "db.py").read_text(encoding="utf-8")


def _ts_list(src: str, name: str) -> list[str]:
    m = re.search(rf"export const {name}\s*=\s*\[(.*?)\]", src, re.S)
    assert m, name
    return re.findall(r'"([a-z_]+)"', m.group(1))


def test_voice_ids_match():
    assert re.findall(r'\{ id: "([a-z_]+)"', VOICES_TS) == list(voices.VOICES)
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
    assert _ts_list(SCHEMA_TS, "VIDEO_KINDS") == ["animate", "talking"]
    assert _ts_list(SCHEMA_TS, "VIDEO_JOB_TYPES") == ["generate_video", "generate_talking"]
    assert 'VIDEO_JOB_TYPES = ("generate_video", "generate_talking")' in DB_PY


def test_openapi_matches():
    import yaml

    spec = yaml.safe_load((REPO / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    s = spec["components"]["schemas"]
    assert s["VoiceId"]["enum"] == list(voices.VOICES)
    assert s["VideoKind"]["enum"] == ["animate", "talking"]
    assert s["VideoStage"]["enum"] == list(api.STAGES)
    assert s["CreateTalkingVideoRequest"]["properties"]["script"]["maxLength"] == api.SCRIPT_MAX
    assert "/api/v1/videos/talking" in spec["paths"]


def test_the_migration_checks_match():
    mig = next((REPO / "apps" / "web" / "src" / "db" / "migrations").glob("*_talking_videos.sql")).read_text("utf-8")
    assert "'animate','talking'" in mig
    assert "'generate_video','generate_talking'" in mig
    assert f"BETWEEN 1 AND {api.MAX_AUDIO_MS}" in mig
    assert f"\"duration_s\" BETWEEN 1 AND {api.MAX_AUDIO_MS // 1000}" in mig
