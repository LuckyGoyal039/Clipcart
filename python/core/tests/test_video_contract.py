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


def test_statuses_match() -> None:
    assert "VIDEO_STATUSES = GENERATION_STATUSES" in SCHEMA_TS
    assert _ts_tuple("GENERATION_STATUSES") == list(api.STATUSES) == _check_values("status")


def test_job_type_and_size_cap() -> None:
    assert "generate_video" in _ts_tuple("JOB_TYPES")
    assert "'generate_video'" in MIGRATION
    assert f"BETWEEN 1 AND {api.MAX_VIDEO_BYTES}" in MIGRATION
    assert re.search(rf"MAX_VIDEO_BYTES = {api.MAX_VIDEO_BYTES:_}", SCHEMA_TS)
