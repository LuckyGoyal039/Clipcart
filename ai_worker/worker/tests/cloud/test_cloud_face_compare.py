"""face_compare (the Face match game) on the cloud worker: the analyze pool claims it, its finish charges the ledger in
the same transaction, the gates and the overdue rule fail its face_compares row, and the job type agrees across the
web schema, the migration, the Python worker and docs/api/openapi.yaml. Fakes only."""

from __future__ import annotations

import re
import uuid
from pathlib import Path

import pytest
import yaml
from cloud_helpers import FakeClock, FakeConn, FakeCursor

from clipcart_local import db as local_db
from clipcart_local.db import LostLock

from clipcart_worker.cloud import ledger_repo, queue_sql
from clipcart_worker.cloud.constants import ANALYZE_POOL, POOLS
from clipcart_worker.cloud.ledger_repo import CloudRepo

REPO = Path(__file__).resolve().parents[4]
SCHEMA_TS = REPO / "apps" / "web" / "src" / "db" / "schema.ts"
MIGRATION = REPO / "apps" / "web" / "src" / "db" / "migrations" / "0016_face_compare.sql"
OPENAPI = REPO / "docs" / "api" / "openapi.yaml"
STORAGE_TS = REPO / "apps" / "web" / "src" / "server" / "storage.ts"

FID = str(uuid.uuid4())
USER = "user-abc12345"


def _job() -> dict:
    return {"id": FID, "type": "face_compare", "status": "running", "attempts": 1, "max_attempts": 3,
            "payload": {"faceCompareId": FID, "userId": USER, "keyA": f"u/{USER}/fm/{FID}/a.png",
                        "keyB": f"u/{USER}/fm/{FID}/b.png"}}


def make(lost: bool = False):
    def script(sql, params):
        if sql is local_db.CLAIM_SQL:
            return FakeCursor([_job()])
        if lost and sql.lstrip().startswith("UPDATE jobs SET status = 'done'"):
            return FakeCursor([], rowcount=0)
        return None

    conn = FakeConn(script)
    return CloudRepo(conn, clock=FakeClock(100), pool=ANALYZE_POOL), conn


def test_the_analyze_pool_runs_face_compare_and_bills_it_as_photo_checks():
    assert ANALYZE_POOL.types == ("analyze_photos", "face_compare")
    assert ANALYZE_POOL.ledger_kind_of("face_compare") == "analyze_photos"  # allowed by usage_events_kind_check
    assert sum(1 for p in POOLS if "face_compare" in p.types) == 1


def test_finish_charges_the_attempt_in_the_same_transaction():
    repo, conn = make()
    job = repo.claim()
    repo.face_repo().finish(job, FID, 0.61, True, True, {"score": 0.61})
    done = [e for e in conn.log if e["sql"].lstrip().startswith("UPDATE jobs SET status = 'done'")]
    row = [e for e in conn.log if "UPDATE face_compares SET status = 'done'" in e["sql"]]
    usage = [e for e in conn.log if e["sql"] is ledger_repo.INSERT_USAGE_SQL]
    assert len(done) == len(row) == len(usage) == 1
    assert done[0]["tx"] == row[0]["tx"] == usage[0]["tx"] != 0
    assert usage[0]["params"]["fid"] == FID and usage[0]["params"]["kind"] == "analyze_photos"
    assert "FROM face_compares WHERE id = %(fid)s::uuid" in ledger_repo.INSERT_USAGE_SQL  # the user of the row


def test_a_lost_lock_writes_no_row_and_still_charges_the_attempt():
    repo, conn = make(lost=True)
    job = repo.claim()
    with pytest.raises(LostLock):
        repo.face_repo().finish(job, FID, 0.5, True, True, {})
    assert len([e for e in conn.log if e["sql"] is ledger_repo.INSERT_USAGE_SQL]) == 1
    assert [e for e in conn.log if "UPDATE face_compares" in e["sql"]] == []


def _rows_conn(rows: list[dict]) -> FakeConn:
    return FakeConn(lambda sql, params: FakeCursor(rows) if "FROM jobs" in sql else None)


def test_the_gates_and_the_overdue_rule_fail_the_face_compares_row():
    rows = [{"id": FID, "type": "face_compare", "payload": _job()["payload"]},
            {"id": "x", "type": "face_compare", "payload": {"faceCompareId": "not-a-uuid"}}]
    conn = _rows_conn(rows)
    q = queue_sql.QueueOps(conn, pool=ANALYZE_POOL)
    assert q.fail_waiting(queue_sql.BUDGET_EXHAUSTED, ("face_compare",)) == [FID, "x"]
    fc = [e for e in conn.log if e["sql"] is queue_sql.FAIL_FACE_COMPARES_SQL]
    assert len(fc) == 1 and fc[0]["params"] == {"code": "BUDGET_EXHAUSTED", "ids": [FID]}

    conn = _rows_conn(rows[:1])
    q = queue_sql.QueueOps(conn, pool=ANALYZE_POOL)
    assert q.fail_overdue_analyze(30) == [FID]
    overdue = [e for e in conn.log if e["sql"] is queue_sql.FAIL_OVERDUE_ANALYZE_SQL][0]
    assert overdue["params"]["types"] == ["analyze_photos", "face_compare"]
    fc = [e for e in conn.log if e["sql"] is queue_sql.FAIL_FACE_COMPARES_SQL]
    assert fc[0]["params"] == {"code": "TIMEOUT", "ids": [FID]}
    assert [e for e in conn.log if e["sql"] is queue_sql.RESET_PHOTOS_SQL] == []  # no character to reset


def test_the_dev_claim_scope_knows_face_compares():
    assert "face_compares f WHERE f.id::text = jobs.payload->>'faceCompareId'" in queue_sql.SCOPE_SQL
    assert "face_compares f WHERE f.id::text = j.payload->>'faceCompareId'" in local_db.CLAIM_SQL


# ------------------------------------------------------------------- contracts
def _ts_tuple(name: str) -> list[str]:
    m = re.search(rf"export const {name} = \[([^\]]*)\] as const", SCHEMA_TS.read_text(encoding="utf-8"))
    assert m, name
    return re.findall(r'"([a-z_]+)"', m.group(1))


def _check_list(text: str) -> list[str]:
    m = re.search(r"jobs_type_check\" CHECK \(\"jobs\"\.\"type\" IN \(([^)]*)\)\)", text)
    assert m, "jobs_type_check not found"
    return re.findall(r"'([a-z_]+)'", m.group(1))


def test_job_types_agree_across_web_migration_and_worker():
    ts = _ts_tuple("JOB_TYPES")
    assert "face_compare" in ts
    # generate_story (story mode, 0017) runs on the Modal media pool only: the laptop's types never offer it, and
    # this 0016 migration predates it (0017 appends it; test_story_contract.py checks that file).
    assert set(local_db.JOB_TYPES) | {"train_lora", "generate_story"} == set(ts)
    assert {t for p in POOLS for t in p.types} <= set(ts)
    assert _check_list(MIGRATION.read_text(encoding="utf-8")) == [t for t in ts if t != "generate_story"]
    schema = SCHEMA_TS.read_text(encoding="utf-8")
    m = re.search(r'"jobs_type_check",\s*sql`\$\{t\.type\} IN \(([^)]*)\)`', schema)
    assert m and re.findall(r"'([a-z_]+)'", m.group(1)) == ts
    assert _ts_tuple("FACE_COMPARE_STATUSES") == ["waiting", "running", "done", "failed"]


def test_openapi_describes_the_face_compare_api():
    spec = yaml.safe_load(OPENAPI.read_text(encoding="utf-8"))
    paths = spec["paths"]
    assert "post" in paths["/api/v1/face-compares/uploads"]
    assert "post" in paths["/api/v1/face-compares"]
    assert "get" in paths["/api/v1/face-compares/{compareId}"]
    fc = spec["components"]["schemas"]["FaceCompare"]
    assert fc["properties"]["status"]["enum"] == _ts_tuple("FACE_COMPARE_STATUSES")
    assert set(fc["required"]) >= {"id", "status", "score", "faceA", "faceB", "error", "createdAt", "finishedAt"}
    req = spec["components"]["schemas"]["CreateFaceCompareRequest"]
    assert set(req["required"]) == {"keyA", "keyB", "consent"}


def test_the_web_key_layout_is_the_one_the_worker_checks():
    from clipcart_local.face_compare import KEY_PATTERN

    ts = STORAGE_TS.read_text(encoding="utf-8")
    assert "`u/${userId}/fm/${compareId}/${side}.${EXT_BY_TYPE[contentType]}`" in ts
    for ext in ("jpg", "png", "webp"):
        assert KEY_PATTERN.fullmatch(f"u/{USER}/fm/{FID}/a.{ext}")
