"""generate_video SQL against the real dev Postgres (opt-in: `pytest -m db`), own tagged rows only.

Safety: every row hangs off one test user e2e-vdb-<ts>@test.clipcart.local and is deleted at the end. Claims always
pass `only_job` (this run's own job id); reset_stale uses a host prefix unique to this run; the global stuck-video
SQL runs inside a transaction that is rolled back. DATABASE_URL comes from CLIPCART_ENV_FILE and is never printed.
"""

from __future__ import annotations

import json
import time
import uuid
from datetime import timedelta
from pathlib import Path

import pytest

from clipcart_local import sweeper_sql as Q
from clipcart_local.db import LostLock, PgRepo
from clipcart_local.videos_db import VideoRepo

pytestmark = [pytest.mark.db, pytest.mark.timeout(300)]

RUN = uuid.uuid4().hex[:10]
WORKER = f"vdbtest-{RUN}:1"
HOST = f"vdbtest-{RUN}:"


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
    c = db.connect(url)
    if c.execute("SELECT to_regclass('videos') AS r").fetchone()["r"] is None:
        c.close()
        pytest.skip("the videos migration is not applied")
    yield c
    c.close()


@pytest.fixture(scope="module")
def owner(conn):
    ts = int(time.time() * 1000)
    uid = f"e2e-vdb-{ts}-{RUN[:6]}"
    email = f"e2e-vdb-{ts}-{RUN[:6]}@test.clipcart.local"
    jobs: list = []
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)', (uid, "video db test", email))
    try:
        cid = conn.execute(
            "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s,%s,'v',now()) RETURNING id",
            (uid, f"vdb-{ts}")).fetchone()["id"]
        yield {"uid": uid, "cid": cid, "email": email, "jobs": jobs}
    finally:
        if jobs:
            conn.execute("DELETE FROM jobs WHERE id = ANY(%s)", (jobs,))
        conn.execute('DELETE FROM "user" WHERE id = %s', (uid,))


def make(conn, owner, *, job_status="waiting", video_status="queued", locked_by=None, locked_ago_min=0, attempts=0,
         max_attempts=3, run_after_ago_min=0, updated_ago_min=0):
    v = conn.execute(
        """INSERT INTO videos (user_id, character_id, source_kind, source_storage_key, prompt, duration_s, motion, aspect,
                               seed, status, stage, updated_at)
           VALUES (%s,%s,'character_photo','k','vdb',3,'auto','square',1,%s,%s, now() - make_interval(mins => %s))
           RETURNING *""",
        (owner["uid"], owner["cid"], video_status, "rendering" if video_status == "running" else "queued",
         updated_ago_min)).fetchone()
    j = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_at, locked_by, run_after)
           VALUES ('generate_video', %s, %s, %s, %s,
                   CASE WHEN %s::text IS NULL THEN NULL ELSE now() - make_interval(mins => %s) END, %s,
                   now() - make_interval(mins => %s))
           RETURNING *""",
        (job_status, json.dumps({"videoId": str(v["id"]), "characterId": str(owner["cid"])}), attempts, max_attempts,
         locked_by, locked_ago_min, locked_by, run_after_ago_min)).fetchone()
    owner["jobs"].append(j["id"])
    return v, j


def status(conn, table: str, id_) -> str:
    return conn.execute(f"SELECT status FROM {table} WHERE id = %s", (id_,)).fetchone()["status"]


def test_claim_is_by_type_and_the_email_filter_works_through_character_id(conn, owner):
    v, j = make(conn, owner)
    jid = str(j["id"])
    assert PgRepo(conn, WORKER, only_job=jid, types=("generate", "analyze_photos")).claim() is None
    assert PgRepo(conn, WORKER, only_job=jid, types=("generate_video",), email_like="nobody-%@x.invalid").claim() is None
    got = PgRepo(conn, WORKER, only_job=jid, types=("generate_video",), email_like=owner["email"]).claim()
    assert got is not None and str(got["id"]) == jid and got["locked_by"] == WORKER and got["attempts"] == 1
    # and the release puts the video back to queued, attempt restored
    conn.execute("UPDATE videos SET status='running' WHERE id=%s", (v["id"],))
    PgRepo(conn, WORKER).release(got)
    assert status(conn, "jobs", j["id"]) == "waiting" and status(conn, "videos", v["id"]) == "queued"
    assert conn.execute("SELECT attempts FROM jobs WHERE id=%s", (j["id"],)).fetchone()["attempts"] == 0
    conn.execute("UPDATE jobs SET status='failed' WHERE id=%s", (j["id"],))  # never claimable again


def test_reset_stale_requeues_or_fails_the_video(conn, owner):
    v1, j1 = make(conn, owner, job_status="running", video_status="running", locked_by=WORKER, locked_ago_min=20, attempts=1)
    v2, j2 = make(conn, owner, job_status="running", video_status="running", locked_by=WORKER, locked_ago_min=20, attempts=3)
    rows = PgRepo(conn, WORKER, types=("generate_video",)).reset_stale(HOST, timedelta(minutes=10))
    assert {str(r["id"]) for r in rows} == {str(j1["id"]), str(j2["id"])}
    assert status(conn, "jobs", j1["id"]) == "waiting" and status(conn, "videos", v1["id"]) == "queued"
    assert status(conn, "jobs", j2["id"]) == "failed" and status(conn, "videos", v2["id"]) == "failed"
    assert conn.execute("SELECT error_code FROM videos WHERE id=%s", (v2["id"],)).fetchone()["error_code"] == "WORKER_CRASHED"
    conn.execute("UPDATE jobs SET status='failed' WHERE id=%s", (j1["id"],))


CANCEL_SQL = """select id from jobs
      where status = 'waiting' and type = 'generate_video' and payload->>'videoId' = %s
      for update skip locked"""  # the cancel route's lookup, verbatim apart from the placeholder


def _web_cancel(conn, vid) -> bool:
    with conn.transaction():
        rows = conn.execute(CANCEL_SQL, (str(vid),)).fetchall()
        if not rows:
            return False
        conn.execute("UPDATE jobs SET status='failed', last_error='canceled by user', finished_at=now() WHERE id=%s", (rows[0]["id"],))
        conn.execute("UPDATE videos SET status='canceled', completed_at=now() WHERE id=%s AND status='queued'", (vid,))
        return True


def test_cancel_and_claim_never_both_win(conn, owner):
    # cancel first: the worker claims nothing
    v, j = make(conn, owner)
    assert _web_cancel(conn, v["id"]) is True
    assert PgRepo(conn, WORKER, only_job=str(j["id"]), types=("generate_video",)).claim() is None
    assert status(conn, "videos", v["id"]) == "canceled"
    # claim first: the cancel finds no waiting job (NOT_CANCELLABLE)
    v2, j2 = make(conn, owner)
    got = PgRepo(conn, WORKER, only_job=str(j2["id"]), types=("generate_video",)).claim()
    assert got is not None
    assert _web_cancel(conn, v2["id"]) is False
    conn.execute("UPDATE jobs SET status='failed' WHERE id=%s", (j2["id"],))


def test_video_repo_finish_and_lost_lock(conn, owner):
    repo = VideoRepo(conn, WORKER)
    v, j = make(conn, owner, job_status="running", locked_by=WORKER, attempts=1)
    repo.mark_started(v["id"], "preparing", 2, "kenburns@1", "test")
    repo.write_progress(v["id"], "rendering", 50)
    row = conn.execute("SELECT status, stage, progress, engine, queue_ms FROM videos WHERE id=%s", (v["id"],)).fetchone()
    assert (row["status"], row["stage"], row["progress"], row["engine"]) == ("running", "rendering", 50, "kenburns@1")
    assert row["queue_ms"] is not None
    repo.touch(j, v["id"])
    prefix = f"u/{owner['uid']}/c/{owner['cid']}/vid/{v['id']}/"
    stats = {"jobResult": {"videoId": str(v["id"])},
             "video": {"storage_key": prefix + "video.mp4", "poster_key": prefix + "poster.webp",
                       "thumb_key": prefix + "poster-thumb.webp", "width": 768, "height": 768, "fps": 24, "frames": 72,
                       "duration_ms": 3000, "size_bytes": 1000, "run_ms": 900, "engine": "kenburns@1", "gpu_type": "test"}}
    repo.finish_success(j, v["id"], stats)
    assert status(conn, "jobs", j["id"]) == "done" and status(conn, "videos", v["id"]) == "succeeded"

    # the video row is deleted (a character delete cascades it) while the job still runs: touch and finish both lose
    v2, j2 = make(conn, owner, job_status="running", video_status="running", locked_by=WORKER, attempts=1)
    conn.execute("DELETE FROM videos WHERE id=%s", (v2["id"],))
    with pytest.raises(LostLock):
        repo.touch(j2, v2["id"])
    with pytest.raises(LostLock):
        repo.finish_success(j2, v2["id"], stats | {"video": {**stats["video"], "storage_key": prefix + "x.mp4"}})
    assert status(conn, "jobs", j2["id"]) == "running"  # the job update was rolled back with the miss
    assert repo.finish_failure(j2, v2["id"], Q_failure(), None) == "failed"


def Q_failure():
    from clipcart_local.policy import worker_failure

    return worker_failure()


def test_stuck_video_sql_leaves_an_updating_video_alone(conn, owner):
    dead = f"vdbdead-{RUN}:9"
    # updated_at is set at INSERT (the trigger only fires on UPDATE): one video quiet for 20 min, one just updated
    v_old, j_old = make(conn, owner, job_status="running", video_status="running", locked_by=dead, locked_ago_min=30,
                        attempts=1, updated_ago_min=20)
    v_live, j_live = make(conn, owner, job_status="running", video_status="running", locked_by=dead, locked_ago_min=30,
                          attempts=1)
    out: dict = {}

    class Rollback(Exception):
        pass

    try:
        with conn.transaction():
            rows = conn.execute(Q.STUCK_VIDEO_SQL, {"me": WORKER}).fetchall()
            out["ids"] = {str(r["id"]) for r in rows}
            raise Rollback
    except Rollback:
        pass
    assert str(j_old["id"]) in out["ids"]  # quiet + dead worker: reset
    assert str(j_live["id"]) not in out["ids"]  # still updating: left alone
    assert status(conn, "jobs", j_live["id"]) == "running" and status(conn, "jobs", j_old["id"]) == "running"  # rolled back
    for j in (j_old, j_live):
        conn.execute("UPDATE jobs SET status='failed' WHERE id=%s", (j["id"],))
