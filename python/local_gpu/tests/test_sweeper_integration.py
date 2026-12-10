"""Opt-in (`pytest -m integration -k sweeper_integration`): the sweeper's and heartbeat's REAL SQL against Postgres
(Neon dev) in a throwaway schema.

Every migration is applied in journal order with "public". rewritten to the throwaway schema, and the schema is
dropped in `finally`, so no real worker, user or badge ever sees these rows. Object storage is a fake that
records deletes (nothing real is listed or deleted). Heartbeat rows use `test:` worker ids as well.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

from clipcart_local import sweeper as S
from clipcart_local import sweeper_sql as Q
from clipcart_local.heartbeat import Heartbeat

pytestmark = [pytest.mark.integration, pytest.mark.timeout(300)]

MIGRATIONS = Path(__file__).resolve().parents[3] / "apps" / "web" / "src" / "db" / "migrations"
ME = "test:sweeper-me:1"


@pytest.fixture(scope="module")
def scratch():
    from clipcart_local import db
    from clipcart_local.config import Settings

    url = Settings.from_env().database_url.replace("-pooler.", ".")  # session search_path needs a direct connection
    schema = f"sweep_it_{uuid.uuid4().hex[:10]}"
    admin = db.connect(url)
    admin.execute(f'CREATE SCHEMA "{schema}"')
    try:
        admin.execute(f'SET search_path TO "{schema}", public')
        assert admin.execute("SELECT current_schema() AS s").fetchone()["s"] == schema
        journal = json.loads((MIGRATIONS / "meta" / "_journal.json").read_text(encoding="utf-8"))
        for entry in journal["entries"]:
            sql = (MIGRATIONS / f"{entry['tag']}.sql").read_text(encoding="utf-8").replace('"public".', f'"{schema}".')
            for stmt in sql.split("--> statement-breakpoint"):
                if stmt.strip():
                    admin.execute(stmt)
        assert admin.execute("SELECT to_regclass('worker_heartbeats') AS r").fetchone()["r"] is not None
        yield {"schema": schema, "connect": lambda: db.connect(url, schema)}
    finally:
        admin.execute("SET search_path TO public")
        admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        admin.close()


@pytest.fixture
def conn(scratch):
    c = scratch["connect"]()
    yield c
    c.close()


def ago(**kw: float) -> datetime:
    return datetime.now(timezone.utc) - timedelta(**kw)


def seed_user(conn: Any) -> tuple[str, str]:
    uid = f"it-{uuid.uuid4().hex[:10]}"
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)',
                 (uid, "it", f"e2e-sweep-it-{uid}@test.clipcart.local"))
    cid = conn.execute(
        "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s, 'it', 'v1', now()) RETURNING id",
        (uid,)).fetchone()["id"]
    return uid, str(cid)


def seed_job(conn: Any, *, status: str = "running", type_: str = "generate", locked_by: str | None = "test:dead:1",
             locked_min: float | None = 15, progress_min: float = 15, attempts: int = 1, max_attempts: int = 3,
             run_after_min: float = 0, gen_status: str | None = None) -> tuple[str, str]:
    uid, cid = seed_user(conn)
    gstatus = gen_status or ("running" if status == "running" else "queued")
    gid = conn.execute(
        """INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status,
                                    created_at, updated_at)
           VALUES (%s, %s, 'sdxl', 'instantid', 'portrait', 1, '{}'::jsonb, %s, %s, %s) RETURNING id""",
        (uid, cid, gstatus, ago(minutes=max(progress_min, run_after_min, 1) + 5), ago(minutes=progress_min)),
    ).fetchone()["id"]
    payload = {"characterId": cid} if type_ == "analyze_photos" else {"generationId": str(gid)}
    jid = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_by, locked_at, run_after)
           VALUES (%s, %s, %s::jsonb, %s, %s, %s, %s, %s) RETURNING id""",
        (type_, status, json.dumps(payload), attempts, max_attempts, locked_by,
         None if locked_min is None else ago(minutes=locked_min), ago(minutes=run_after_min)),
    ).fetchone()["id"]
    return str(jid), str(gid)


def beat(conn: Any, worker_id: str, *, age_s: float = 5, state: str = "busy") -> None:
    conn.execute(
        """INSERT INTO worker_heartbeats (worker_id, kind, host, job_types, state, last_seen_at)
           VALUES (%s, 'local', 'it', '{generate}', %s, %s)
           ON CONFLICT (worker_id) DO UPDATE SET state = EXCLUDED.state, last_seen_at = EXCLUDED.last_seen_at""",
        (worker_id, state, ago(seconds=age_s)))


def job(conn: Any, jid: str) -> dict[str, Any]:
    return conn.execute("SELECT * FROM jobs WHERE id = %s", (jid,)).fetchone()


def gen(conn: Any, gid: str) -> dict[str, Any]:
    return conn.execute("SELECT * FROM generations WHERE id = %s", (gid,)).fetchone()


# ---------------------------------------------------------------- stuck
def test_stuck_rules(conn):
    dead_id = f"test:dead:{uuid.uuid4().hex[:6]}"
    live_id = f"test:live:{uuid.uuid4().hex[:6]}"
    hung_id = f"test:hung:{uuid.uuid4().hex[:6]}"
    beat(conn, live_id)
    beat(conn, hung_id)
    no_hb, no_hb_gen = seed_job(conn, locked_by=dead_id)
    live, _ = seed_job(conn, locked_by=live_id)                                       # fresh heartbeat: kept
    progressing, _ = seed_job(conn, locked_by=dead_id, locked_min=95, progress_min=1)  # still progressing: kept
    hung, hung_gen = seed_job(conn, locked_by=hung_id, locked_min=95)                 # ceiling: reset
    out_of_tries, oot_gen = seed_job(conn, locked_by=dead_id, attempts=3, max_attempts=3)
    modal, _ = seed_job(conn, locked_by="modal:task:1", locked_min=95)
    mine, _ = seed_job(conn, locked_by=ME, locked_min=95)
    analyze, _ = seed_job(conn, type_="analyze_photos", locked_by=dead_id, locked_min=95)
    young, _ = seed_job(conn, locked_by=dead_id, locked_min=5, progress_min=5)

    repo = S.SweepRepo(conn, ME)
    dry = {str(r["id"]) for r in repo.reset_stuck(apply=False)}
    assert {no_hb, hung, out_of_tries} <= dry
    assert job(conn, no_hb)["status"] == "running"  # the dry run was rolled back

    reset = {str(r["id"]) for r in repo.reset_stuck(apply=True)}
    assert {no_hb, hung, out_of_tries} <= reset
    assert not reset & {live, progressing, modal, mine, analyze, young}
    j = job(conn, no_hb)
    assert j["status"] == "waiting" and j["locked_by"] is None and j["last_error"] == Q.WORKER_LOST_ERROR
    assert gen(conn, no_hb_gen)["status"] == "queued" and gen(conn, hung_gen)["status"] == "queued"
    assert job(conn, out_of_tries)["status"] == "failed"
    g = gen(conn, oot_gen)
    assert g["status"] == "failed" and g["error_code"] == "WORKER_CRASHED" and g["error_message"] == Q.WORKER_LOST_MESSAGE
    for kept in (live, progressing, modal, mine, analyze, young):
        assert job(conn, kept)["status"] == "running"


def test_one_malformed_generation_id_does_not_block_other_stuck_jobs(conn):
    """A stuck job whose payload generationId is not a UUID is still reset; it must not roll back the whole step."""
    dead = f"test:dead:{uuid.uuid4().hex[:6]}"
    bad = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_by, locked_at)
           VALUES ('generate', 'running', %s::jsonb, 1, 3, %s, %s) RETURNING id""",
        (json.dumps({"generationId": "not-a-uuid"}), dead, ago(minutes=30))).fetchone()["id"]
    good, good_gen = seed_job(conn, locked_by=dead, locked_min=20)
    res = S.sweep(lambda: conn, None, me=ME, steps=("stuck",), apply=True,
                  repo_factory=lambda c, me: _NoClose(c, me))
    assert res.errors == {}
    assert job(conn, str(bad))["status"] == "waiting"
    assert job(conn, good)["status"] == "waiting" and gen(conn, good_gen)["status"] == "queued"


class _NoClose(S.SweepRepo):
    """SweepRepo on the test's shared connection (the fixture closes it)."""

    def close(self) -> None:
        pass


def test_stuck_without_the_heartbeat_table_uses_only_the_ceiling(conn):
    a, _ = seed_job(conn, locked_by="test:x:1", locked_min=15)
    b, _ = seed_job(conn, locked_by="test:x:2", locked_min=95)
    repo = S.SweepRepo(conn, ME)
    repo.has_heartbeats = lambda: False  # type: ignore[method-assign]
    ids = {str(r["id"]) for r in repo.reset_stuck(apply=False)}
    assert b in ids and a not in ids


# ---------------------------------------------------------------- overdue
def test_overdue_rule(conn):
    old, old_gen = seed_job(conn, status="waiting", locked_by=None, locked_min=None, run_after_min=31)
    fresh, fresh_gen = seed_job(conn, status="waiting", locked_by=None, locked_min=None, run_after_min=29)
    backoff, _ = seed_job(conn, status="waiting", locked_by=None, locked_min=None, run_after_min=-5)
    analyze, _ = seed_job(conn, status="waiting", type_="analyze_photos", locked_by=None, locked_min=None, run_after_min=90)
    ids = set(S.SweepRepo(conn, ME).fail_overdue(apply=True))
    assert old in ids and not ids & {fresh, backoff, analyze}
    j = job(conn, old)
    assert j["status"] == "failed" and j["last_error"] == f"TIMEOUT/queue_timeout: {Q.QUEUE_TIMEOUT_MESSAGE}"
    assert j["result"] == {"error": {"code": "TIMEOUT", "reason": "queue_timeout"}}
    g = gen(conn, old_gen)
    assert g["status"] == "failed" and g["error_code"] == "TIMEOUT" and g["error_message"] == Q.QUEUE_TIMEOUT_MESSAGE
    assert gen(conn, fresh_gen)["status"] == "queued"


# ---------------------------------------------------------------- pending uploads
class RecStorage:
    def __init__(self, fail: set[str] | None = None) -> None:
        self.deleted: list[str] = []
        self.fail = fail or set()

    def delete(self, key: str) -> None:
        if key in self.fail:
            raise RuntimeError("storage down")
        self.deleted.append(key)


def seed_photo(conn: Any, cid: str, uid: str, *, status: str, hours: float) -> tuple[str, str]:
    pid = str(uuid.uuid4())
    key = f"u/{uid}/c/{cid}/photos/{pid}.png"
    conn.execute(
        """INSERT INTO character_photos (id, character_id, storage_key, content_type, size_bytes, status, created_at)
           VALUES (%s, %s, %s, 'image/png', 10, %s, %s)""", (pid, cid, key, status, ago(hours=hours)))
    return pid, key


def test_pending_uploads(conn):
    uid, cid = seed_user(conn)
    old, old_key = seed_photo(conn, cid, uid, status="pending_upload", hours=25)
    stuck, stuck_key = seed_photo(conn, cid, uid, status="pending_upload", hours=26)
    young, _ = seed_photo(conn, cid, uid, status="pending_upload", hours=23)
    done, _ = seed_photo(conn, cid, uid, status="uploaded", hours=48)
    st = RecStorage(fail={stuck_key})
    sample: list[str] = []
    out = S.SweepRepo(conn, ME).sweep_pending_uploads(st, True, sample)
    assert out["storageErrors"] == 1 and out["deleted"] >= 1
    left = {r["id"] for r in conn.execute("SELECT id::text AS id FROM character_photos WHERE character_id = %s", (cid,))}
    assert old not in left and {stuck, young, done} <= left  # a failed object delete keeps the row
    assert old_key in st.deleted


# ---------------------------------------------------------------- heartbeats
def test_heartbeat_upsert_and_prune(scratch, conn):
    wid = f"test:hb:{uuid.uuid4().hex[:6]}"
    hb = Heartbeat(scratch["connect"], wid, "it-host", ("generate",), info={"offload": "group", "secret": "x"})
    hb.set("idle")
    hb.set("busy", str(uuid.uuid4()))
    row = conn.execute("SELECT * FROM worker_heartbeats WHERE worker_id = %s", (wid,)).fetchone()
    assert row["state"] == "busy" and row["job_types"] == ["generate"] and row["info"] == {"offload": "group"}
    hb.stop()
    assert conn.execute("SELECT state FROM worker_heartbeats WHERE worker_id = %s", (wid,)).fetchone()["state"] == "stopped"
    beat(conn, "test:ancient:1", age_s=8 * 86400, state="stopped")
    assert S.SweepRepo(conn, ME).prune_heartbeats(apply=True) >= 1
    assert conn.execute("SELECT count(*)::int AS n FROM worker_heartbeats WHERE worker_id = 'test:ancient:1'").fetchone()["n"] == 0
    assert conn.execute("SELECT count(*)::int AS n FROM worker_heartbeats WHERE worker_id = %s", (wid,)).fetchone()["n"] == 1


def test_heartbeat_video_engine_round_trip(scratch, conn):
    """V3: info.videoEngine (the engine's capabilities) is written and read back as jsonb, unknown keys dropped."""
    from clipcart_core.video import api

    wid = f"test:hbv:{uuid.uuid4().hex[:6]}"
    ve = {"engine": "kenburns@2", **api.FULL_CAPABILITIES.to_json()}
    hb = Heartbeat(scratch["connect"], wid, "it-host", ("generate_video",), info={"videoEngine": ve, "token": "x"})
    hb.set("idle")
    row = conn.execute("SELECT info, job_types FROM worker_heartbeats WHERE worker_id = %s", (wid,)).fetchone()
    assert row["info"] == {"videoEngine": ve} and row["job_types"] == ["generate_video"]
    hb.stop()


# ---------------------------------------------------------------- orphans (real lookups, fake listing)
class ListStorage(RecStorage):
    def __init__(self, keys: list[str]) -> None:
        super().__init__()
        self.keys = keys

    def list_prefix(self, prefix: str, max_keys: int):
        for k in self.keys:
            if k.startswith(prefix):
                yield {"key": k, "last_modified": ago(hours=30), "size": 1}


def test_orphan_lookups_against_real_tables(conn):
    uid, cid = seed_user(conn)
    pid, pkey = seed_photo(conn, cid, uid, status="accepted", hours=30)
    jid, gid = seed_job(conn, status="done", locked_by=None, locked_min=None, gen_status="succeeded")
    owner = conn.execute("SELECT user_id, character_id::text AS c FROM generations WHERE id = %s", (gid,)).fetchone()
    alive_gen = f"u/{owner['user_id']}/c/{owner['c']}/gen/{gid}/0.webp"
    orphan_photo = f"u/{uid}/c/{cid}/photos/{uuid.uuid4()}.png"
    gone = f"u/goneUser{uuid.uuid4().hex[:6]}/c/{cid}/gen/{uuid.uuid4()}/0.webp"
    st = ListStorage([pkey, alive_gen, orphan_photo, gone])
    rep = S.sweep_orphans(S.SweepRepo(conn, ME), st, delete=True, mode="timer")
    assert (rep.alive, rep.orphan, rep.user_gone) == (2, 1, 1)
    assert st.deleted == [gone]  # timer mode: only users that are gone
