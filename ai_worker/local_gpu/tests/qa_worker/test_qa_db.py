"""QA (hostile round 4), opt-in `pytest -m db`: the new SQL paths against the real dev Postgres, own rows only.

- PgRepo.reset_own_orphans: only THIS worker id's running jobs, with the reset_stale writes;
- one malformed payload row never aborts the reset of the others;
- a non-uuid generation id never reaches a uuid comparison;
- db.connect with the keepalive settings works against Neon (the fixture connects with it).

Safety: the jobs are `train_lora` (no local worker claims that type, Modal is not running) and locked by a worker
id unique to this run; everything hangs off one e2e-qa4-<ts>@test.clipcart.local user and is deleted at the end.
DATABASE_URL comes from CLIPCART_ENV_FILE and is never printed.
"""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path

import pytest

from clipcart_local.db import PgRepo
from clipcart_local.policy import worker_failure

pytestmark = [pytest.mark.db, pytest.mark.timeout(300)]

WORKER = f"qa4test:{uuid.uuid4().hex[:12]}"
OTHER = f"qa4other:{uuid.uuid4().hex[:12]}"
TYPES = ("train_lora",)


def _db_url() -> str | None:
    from clipcart_local.config import default_env_file, load_env

    path = default_env_file()
    if not Path(path).is_file():
        return None
    return load_env(Path(path)).get("DATABASE_URL")


@pytest.fixture(scope="module")
def conn():
    from clipcart_local import db

    url = _db_url()
    if not url:
        pytest.skip("no DATABASE_URL in the env file")
    c = db.connect(url)  # with the keepalive settings
    yield c
    c.close()


@pytest.fixture(scope="module")
def owner(conn):
    ts = int(time.time() * 1000)
    uid = f"e2e-qa4-{ts}-{uuid.uuid4().hex[:6]}"
    email = f"e2e-qa4-{ts}@test.clipcart.local"
    job_ids: list = []
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)', (uid, "QA4 worker test", email))
    try:
        cid = conn.execute(
            "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s,%s,%s,now()) "
            "RETURNING id", (uid, f"qa4-{ts}", "qa4-test")).fetchone()["id"]
        yield {"uid": uid, "cid": cid, "jobs": job_ids}
    finally:
        if job_ids:
            conn.execute("DELETE FROM jobs WHERE id = ANY(%s)", (job_ids,))
        conn.execute('DELETE FROM "user" WHERE id = %s', (uid,))


def make(conn, owner, *, locked_by=WORKER, attempts=1, max_attempts=3, payload=None):
    g = conn.execute(
        """INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, num_images, seed, settings,
                                    status, stage, progress)
           VALUES (%s,%s,'sdxl','instantid','qa4',1,1,%s,'running','generating',40) RETURNING *""",
        (owner["uid"], owner["cid"], json.dumps({"steps": 2, "width": 768, "height": 768}))).fetchone()
    body = {"generationId": str(g["id"])} if payload is None else payload
    j = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_at, locked_by, request_id)
           VALUES ('train_lora', 'running', %s, %s, %s, now(), %s, 'qa4') RETURNING *""",
        (json.dumps(body), attempts, max_attempts, locked_by)).fetchone()
    owner["jobs"].append(j["id"])
    return g, j


def job(conn, jid):
    return conn.execute("SELECT * FROM jobs WHERE id=%s", (jid,)).fetchone()


def gen(conn, gid):
    return conn.execute("SELECT * FROM generations WHERE id=%s", (gid,)).fetchone()


def test_reset_own_orphans_touches_only_this_worker(conn, owner):
    g1, mine = make(conn, owner)
    g2, last = make(conn, owner, attempts=3, max_attempts=3)
    g3, other = make(conn, owner, locked_by=OTHER)
    _, bad = make(conn, owner, payload={"generationId": "not-a-uuid"})
    _, worse = make(conn, owner, payload=["not", "an", "object"])
    reset = PgRepo(conn, WORKER, types=TYPES).reset_own_orphans()
    assert {r["id"] for r in reset} == {mine["id"], last["id"], bad["id"], worse["id"]}
    assert (job(conn, mine["id"])["status"], gen(conn, g1["id"])["status"]) == ("waiting", "queued")
    assert job(conn, mine["id"])["locked_by"] is None
    assert (job(conn, last["id"])["status"], gen(conn, g2["id"])["status"]) == ("failed", "failed")
    assert gen(conn, g2["id"])["error_code"] == "WORKER_CRASHED"
    assert job(conn, other["id"])["status"] == "running" and gen(conn, g3["id"])["status"] == "running"
    assert job(conn, bad["id"])["status"] == "waiting" and job(conn, worse["id"])["status"] == "waiting"
    # parked again so nothing could ever pick them up
    conn.execute("UPDATE jobs SET status='failed' WHERE id = ANY(%s)", (owner["jobs"],))


def test_non_uuid_generation_ids_never_reach_sql(conn, owner):
    _, j = make(conn, owner, payload={"generationId": "not-a-uuid"})
    repo = PgRepo(conn, WORKER, types=TYPES)
    assert repo.load_generation("not-a-uuid") is None
    assert repo.finish_failure(j, "not-a-uuid", worker_failure(), None) == "failed"
    assert job(conn, j["id"])["status"] == "failed"
