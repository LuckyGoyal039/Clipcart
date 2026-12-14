"""Hostile, opt-in integration: the sweeper's and heartbeat's REAL SQL in THROWAWAY Postgres schemas (dev Neon).

Pattern of ai_worker/local_gpu/tests/test_sweeper_integration.py: every migration in journal order with "public."
rewritten, a session search_path on a direct connection, and DROP SCHEMA ... CASCADE in `finally`. The live worker
reads public.jobs and never sees these rows. Storage is always a fake (nothing real is listed or deleted).
Plan refs: P1 §1.2 (STUCK_SQL, overdue, pending_uploads, heartbeats), §1.4 (CLI dry run), §5 python opt-in, §7."""

from __future__ import annotations

import json
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

from clipcart_local import sweeper as S
from clipcart_local import sweeper_sql as Q
from clipcart_local.heartbeat import Heartbeat

pytestmark = [pytest.mark.integration, pytest.mark.timeout(600)]

MIGRATIONS = Path(__file__).resolve().parents[4] / "apps" / "web" / "src" / "db" / "migrations"
ME = "test:h1-me:1"
TABLES = ("jobs", "generations", "generation_images", "characters", "character_photos", "user", "worker_heartbeats")


def _url() -> str:
    from clipcart_local.config import Settings

    return Settings.from_env().database_url.replace("-pooler.", ".")


@contextmanager
def throwaway_schema():
    from clipcart_local import db

    url = _url()
    schema = f"h1_it_{uuid.uuid4().hex[:10]}"
    admin = db.connect(url)
    admin.execute(f'CREATE SCHEMA "{schema}"')
    try:
        admin.execute(f'SET search_path TO "{schema}", public')
        journal = json.loads((MIGRATIONS / "meta" / "_journal.json").read_text(encoding="utf-8"))
        for entry in journal["entries"]:
            sql = (MIGRATIONS / f"{entry['tag']}.sql").read_text(encoding="utf-8").replace('"public".', f'"{schema}".')
            for stmt in sql.split("--> statement-breakpoint"):
                if stmt.strip():
                    admin.execute(stmt)
        # Safety: every table the tests touch must resolve to the throwaway schema, never public.
        for t in TABLES:
            ns = admin.execute(
                "SELECT n.nspname AS s FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE c.oid = to_regclass(%s)", (f'"{t}"',)).fetchone()
            assert ns is not None and ns["s"] == schema, f"{t} resolves outside the throwaway schema"
        yield {"schema": schema, "connect": lambda: db.connect(url, schema)}  # no url here: never shown in tracebacks
    finally:
        admin.execute("SET search_path TO public")
        admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        admin.close()


@pytest.fixture(scope="module")
def scratch():
    with throwaway_schema() as s:
        yield s


@pytest.fixture
def fresh():
    with throwaway_schema() as s:
        yield s


@pytest.fixture
def conn(scratch):
    c = scratch["connect"]()
    yield c
    c.close()


def ago(**kw: float) -> datetime:
    return datetime.now(timezone.utc) - timedelta(**kw)


def seed_user(conn: Any) -> tuple[str, str]:
    uid = f"h1it{uuid.uuid4().hex[:12]}"
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)',
                 (uid, "h1", f"e2e-h1-it-{uid}@test.clipcart.local"))
    cid = conn.execute(
        "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) "
        "VALUES (%s, 'h1', 'v1', now()) RETURNING id", (uid,)).fetchone()["id"]
    return uid, str(cid)


def seed_job(conn: Any, *, status: str = "running", type_: str = "generate", locked_by: str | None = "test:dead:1",
             locked_min: float | None = 15, progress_min: float = 15, attempts: int = 1, max_attempts: int = 3,
             run_after_min: float = 0, gen_status: str | None = None, payload: dict[str, Any] | None = None,
             with_gen: bool = True) -> tuple[str, str | None]:
    uid, cid = seed_user(conn)
    gid = None
    if with_gen:
        gstatus = gen_status or ("running" if status == "running" else "queued")
        gid = str(conn.execute(
            """INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status,
                                        created_at, updated_at)
               VALUES (%s, %s, 'sdxl', 'instantid', 'portrait', 1, '{}'::jsonb, %s, %s, %s) RETURNING id""",
            (uid, cid, gstatus, ago(minutes=max(progress_min, run_after_min, 1) + 5), ago(minutes=progress_min)),
        ).fetchone()["id"])
    if payload is None:
        payload = {"characterId": cid} if type_ == "analyze_photos" else ({"generationId": gid} if gid else {})
    jid = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_by, locked_at, run_after)
           VALUES (%s, %s, %s::jsonb, %s, %s, %s, %s, %s) RETURNING id""",
        (type_, status, json.dumps(payload), attempts, max_attempts, locked_by,
         None if locked_min is None else ago(minutes=locked_min), ago(minutes=run_after_min)),
    ).fetchone()["id"]
    return str(jid), gid


def beat(conn: Any, worker_id: str, *, age_s: float = 5, state: str = "busy", types: str = "{generate}") -> None:
    conn.execute(
        """INSERT INTO worker_heartbeats (worker_id, kind, host, job_types, state, last_seen_at)
           VALUES (%s, 'local', 'h1', %s::text[], %s, %s)
           ON CONFLICT (worker_id) DO UPDATE SET state = EXCLUDED.state, last_seen_at = EXCLUDED.last_seen_at""",
        (worker_id, types, state, ago(seconds=age_s)))


def job(conn: Any, jid: str) -> dict[str, Any]:
    return conn.execute("SELECT * FROM jobs WHERE id = %s", (jid,)).fetchone()


def gen(conn: Any, gid: str) -> dict[str, Any]:
    return conn.execute("SELECT * FROM generations WHERE id = %s", (gid,)).fetchone()


def wid(tag: str) -> str:
    return f"test:{tag}:{uuid.uuid4().hex[:8]}"


def reset_ids(conn: Any, apply: bool = True) -> set[str]:
    return {str(r["id"]) for r in S.SweepRepo(conn, ME).reset_stuck(apply=apply)}


# ================================================================== stuck: live worker vs dead worker
def test_fresh_heartbeat_of_a_different_pid_does_not_protect_a_dead_pid(conn):
    """The heartbeat check is per exact locked_by: a restarted worker on the same host (new pid) beating
    fresh must not protect the dead pid's job."""
    dead, live = "h1host:111" + uuid.uuid4().hex[:4], "h1host:222" + uuid.uuid4().hex[:4]
    beat(conn, live)
    j, _ = seed_job(conn, locked_by=dead)
    assert j in reset_ids(conn)


def test_live_worker_mid_job_with_fresh_busy_heartbeat_is_kept(conn):
    w = wid("live")
    beat(conn, w, age_s=10, state="busy")
    j, g = seed_job(conn, locked_by=w, locked_min=45, progress_min=20)  # slow image: no progress for 20 min
    assert j not in reset_ids(conn)
    assert job(conn, j)["status"] == "running" and job(conn, j)["locked_by"] == w


def test_paused_or_idle_fresh_heartbeat_still_counts_as_alive(conn):
    for st in ("paused", "idle", "starting"):
        w = wid(st)
        beat(conn, w, state=st)
        j, _ = seed_job(conn, locked_by=w)
        assert j not in reset_ids(conn), st


def test_stopped_heartbeat_even_if_fresh_means_dead(conn):
    w = wid("stopped")
    beat(conn, w, age_s=1, state="stopped")
    j, _ = seed_job(conn, locked_by=w)
    assert j in reset_ids(conn)


def test_heartbeat_age_boundary_100s_kept_130s_reset(conn):
    a, b = wid("hb100"), wid("hb130")
    beat(conn, a, age_s=100)
    beat(conn, b, age_s=130)
    ja, _ = seed_job(conn, locked_by=a)
    jb, _ = seed_job(conn, locked_by=b)
    ids = reset_ids(conn)
    assert ja not in ids and jb in ids


def test_progressing_job_never_reset_even_past_ceiling_without_heartbeat(conn):
    """Plan §1.2: "A job that is still progressing is never reset, even past the ceiling."""
    j, _ = seed_job(conn, locked_by=wid("nohb"), locked_min=120, progress_min=2)
    assert j not in reset_ids(conn)


def test_ceiling_resets_hung_job_with_fresh_heartbeat_and_late_writes_get_lostlock(conn):
    """Plan §7: the main thread hangs but the heartbeat thread lives -> the 90-minute ceiling resets the job,
    and the late write gets LostLock."""
    from clipcart_local import db

    w = wid("hung")
    beat(conn, w, age_s=3, state="busy")
    j, g = seed_job(conn, locked_by=w, locked_min=95, progress_min=95)
    assert j in reset_ids(conn)
    late = db.PgRepo(conn, w)
    jobrow = {"id": j, "type": "generate", "payload": {"generationId": g}}
    with pytest.raises(db.LostLock):
        late.save_image(jobrow, g, {"position": 0, "seed": 1, "storage_key": "k", "thumb_key": "t", "width": 1,
                                    "height": 1, "face_detected": True, "arcface_score": 0.5})
    with pytest.raises(db.LostLock):
        late.finish_success(jobrow, {"id": g}, {"jobResult": {}, "runMs": 1, "coldStartMs": 0, "gpuType": "x"})
    assert gen(conn, g)["status"] == "queued"  # the late success never flipped it
    assert conn.execute("SELECT count(*)::int n FROM generation_images WHERE generation_id=%s", (g,)).fetchone()["n"] == 0


def test_young_job_under_10_minutes_never_reset_even_with_no_heartbeat(conn):
    j, _ = seed_job(conn, locked_by=wid("young"), locked_min=9, progress_min=9)
    assert j not in reset_ids(conn)


# ================================================================== stuck: retries and terminal states
def test_retry_keeps_attempts_and_makes_job_runnable_now(conn):
    j, g = seed_job(conn, locked_by=wid("dead"), attempts=2, max_attempts=3)
    assert j in reset_ids(conn)
    r = job(conn, j)
    assert r["status"] == "waiting" and r["attempts"] == 2 and r["locked_by"] is None and r["locked_at"] is None
    assert r["finished_at"] is None and r["last_error"] == Q.WORKER_LOST_ERROR
    lag = conn.execute("SELECT extract(epoch from now() - run_after)::float s FROM jobs WHERE id=%s", (j,)).fetchone()["s"]
    assert abs(lag) < 60
    g_ = gen(conn, g)
    assert g_["status"] == "queued" and g_["stage"] == "queued" and g_["progress"] == 0


def test_a_just_reset_job_is_not_immediately_failed_as_overdue(conn):
    j, _ = seed_job(conn, locked_by=wid("dead"), locked_min=40, progress_min=40, run_after_min=45)
    assert j in reset_ids(conn)
    S.SweepRepo(conn, ME).fail_overdue(apply=True)
    assert job(conn, j)["status"] == "waiting"


def test_out_of_attempts_goes_terminal_failed(conn):
    j, g = seed_job(conn, locked_by=wid("dead"), attempts=3, max_attempts=3)
    assert j in reset_ids(conn)
    r = job(conn, j)
    assert r["status"] == "failed" and r["finished_at"] is not None and r["attempts"] == 3
    g_ = gen(conn, g)
    assert g_["status"] == "failed" and g_["error_code"] == "WORKER_CRASHED"
    assert g_["error_message"] == Q.WORKER_LOST_MESSAGE and g_["completed_at"] is not None


def test_generation_already_terminal_is_not_overwritten(conn):
    j1, g1 = seed_job(conn, locked_by=wid("dead"), gen_status="canceled", attempts=3, max_attempts=3)
    j2, g2 = seed_job(conn, locked_by=wid("dead"), gen_status="succeeded")
    ids = reset_ids(conn)
    assert {j1, j2} <= ids
    assert gen(conn, g1)["status"] == "canceled" and gen(conn, g1)["error_code"] is None
    assert gen(conn, g2)["status"] == "succeeded"


def test_stuck_job_without_generation_row_or_id_is_reset_without_error(conn):
    j1, _ = seed_job(conn, locked_by=wid("dead"), with_gen=False)  # payload {}
    j2, _ = seed_job(conn, locked_by=wid("dead"), with_gen=False, payload={"generationId": str(uuid.uuid4())})
    res = S.sweep(lambda: _connect_like(conn), None, me=ME, steps=("stuck",), apply=True)
    assert res.errors == {}
    assert job(conn, j1)["status"] == "waiting" and job(conn, j2)["status"] == "waiting"


def test_one_malformed_payload_does_not_block_resetting_other_stuck_jobs(fresh):
    """Plan §1.2: stuck generate jobs of dead workers go back to waiting/failed (limit 50 per run). One job whose
    payload has a non-UUID generationId (the overdue step already tolerates these via _generation_id) must not
    make the whole stuck step fail forever, leaving every other dead worker's job stuck."""
    c = fresh["connect"]()
    try:
        bad, _ = seed_job(c, locked_by=wid("dead"), with_gen=False, payload={"generationId": "not-a-uuid"},
                          locked_min=30)
        good, g = seed_job(c, locked_by=wid("dead"), locked_min=20)
        res = S.sweep(fresh["connect"], None, me=ME, steps=("stuck",), apply=True)
        assert job(c, good)["status"] == "waiting", f"stuck step result: errors={res.errors}"
    finally:
        c.close()


# ================================================================== never touched
def test_modal_own_and_analyze_jobs_are_never_touched_by_any_step(fresh):
    c = fresh["connect"]()
    try:
        modal, _ = seed_job(c, locked_by="modal:task-x:7", locked_min=200, progress_min=200)
        mine, _ = seed_job(c, locked_by=ME, locked_min=200, progress_min=200)
        an_run, _ = seed_job(c, type_="analyze_photos", locked_by=wid("dead"), locked_min=200, progress_min=200)
        an_wait, _ = seed_job(c, type_="analyze_photos", status="waiting", locked_by=None, locked_min=None,
                              run_after_min=300)
        res = S.sweep(fresh["connect"], None, me=ME, steps=S.DB_STEPS, apply=True)
        assert res.errors == {}
        for j in (modal, mine, an_run):
            assert job(c, j)["status"] == "running"
        assert job(c, an_wait)["status"] == "waiting"
    finally:
        c.close()


def test_row_locked_by_a_live_transaction_is_skipped_not_waited_on(conn, scratch):
    j, _ = seed_job(conn, locked_by=wid("dead"))
    other = scratch["connect"]()
    try:
        with other.transaction():
            other.execute("SELECT 1 FROM jobs WHERE id = %s FOR UPDATE", (j,))
            conn.execute("SET statement_timeout = '15s'")
            ids = reset_ids(conn)
            assert j not in ids
        assert j in reset_ids(conn)  # next run picks it up once the lock is gone
    finally:
        conn.execute("SET statement_timeout = 0")
        other.close()


# ================================================================== limits + idempotency + DB errors
def test_stuck_limit_is_50_per_run(fresh):
    c = fresh["connect"]()
    try:
        ids = [seed_job(c, locked_by=wid("dead"))[0] for _ in range(53)]
        first = reset_ids(c)
        second = reset_ids(c)
        assert len(first) == 50 and len(second) == 3 and set(ids) == first | second
        assert reset_ids(c) == set()
    finally:
        c.close()


def test_repeated_full_sweeps_are_idempotent(fresh):
    c = fresh["connect"]()
    try:
        uid, cid = seed_user(c)
        seed_job(c, locked_by=wid("dead"))
        seed_job(c, status="waiting", locked_by=None, locked_min=None, run_after_min=40)
        pid = str(uuid.uuid4())
        c.execute("""INSERT INTO character_photos (id, character_id, storage_key, content_type, size_bytes, status,
                     created_at) VALUES (%s, %s, %s, 'image/png', 1, 'pending_upload', %s)""",
                  (pid, cid, f"u/{uid}/c/{cid}/photos/{pid}.png", ago(hours=30)))
        beat(c, wid("ancient"), age_s=9 * 86400, state="stopped")

        class St:
            deleted: list[str] = []

            def delete(self, k: str) -> None:
                self.deleted.append(k)

        st = St()
        r1 = S.sweep(fresh["connect"], st, me=ME, steps=S.DB_STEPS, apply=True)
        snap = c.execute("SELECT id, status, updated_at FROM jobs ORDER BY id").fetchall()
        r2 = S.sweep(fresh["connect"], st, me=ME, steps=S.DB_STEPS, apply=True)
        assert r1.counts["stuck"] == 1 and r1.counts["overdue"] == 1 and r1.counts["heartbeats"] == 1
        assert r1.counts["pendingUploads"]["deleted"] == 1
        assert r2.counts["stuck"] == 0 and r2.counts["overdue"] == 0 and r2.counts["heartbeats"] == 0
        assert r2.counts["pendingUploads"] == {"found": 0, "deleted": 0, "storageErrors": 0}
        assert len(st.deleted) == 1
        assert c.execute("SELECT id, status, updated_at FROM jobs ORDER BY id").fetchall() == snap
    finally:
        c.close()


def test_db_error_on_one_step_connection_does_not_skip_others(fresh):
    c = fresh["connect"]()
    try:
        stuck, _ = seed_job(c, locked_by=wid("dead"))
        over, _ = seed_job(c, status="waiting", locked_by=None, locked_min=None, run_after_min=40)
        n = {"i": 0}

        def flaky() -> Any:
            n["i"] += 1
            if n["i"] == 1:  # the stuck step's connection dies
                import psycopg

                raise psycopg.OperationalError("server closed the connection unexpectedly")
            return fresh["connect"]()

        res = S.sweep(flaky, None, me=ME, steps=("stuck", "overdue", "heartbeats"), apply=True)
        assert set(res.errors) == {"stuck"} and res.exit_code == 6
        assert job(c, stuck)["status"] == "running" and job(c, over)["status"] == "failed"
    finally:
        c.close()


# ================================================================== overdue
def test_overdue_job_fails_but_canceled_generation_stays_canceled(conn):
    j, g = seed_job(conn, status="waiting", locked_by=None, locked_min=None, run_after_min=31, gen_status="canceled")
    assert j in set(S.SweepRepo(conn, ME).fail_overdue(apply=True))
    assert job(conn, j)["status"] == "failed" and gen(conn, g)["status"] == "canceled"


def test_overdue_dry_run_changes_nothing(conn):
    j, g = seed_job(conn, status="waiting", locked_by=None, locked_min=None, run_after_min=31)
    assert j in set(S.SweepRepo(conn, ME).fail_overdue(apply=False))
    assert job(conn, j)["status"] == "waiting" and gen(conn, g)["status"] == "queued"


# ================================================================== pending uploads
def seed_photo(conn: Any, cid: str, uid: str, *, status: str, hours: float) -> tuple[str, str]:
    pid = str(uuid.uuid4())
    key = f"u/{uid}/c/{cid}/photos/{pid}.png"
    conn.execute("""INSERT INTO character_photos (id, character_id, storage_key, content_type, size_bytes, status,
                    created_at) VALUES (%s, %s, %s, 'image/png', 10, %s, %s)""", (pid, cid, key, status, ago(hours=hours)))
    return pid, key


def test_pending_uploads_only_old_pending_rows_and_dry_run_is_inert(conn):
    uid, cid = seed_user(conn)
    old, old_key = seed_photo(conn, cid, uid, status="pending_upload", hours=25)
    young, _ = seed_photo(conn, cid, uid, status="pending_upload", hours=23)
    others = [seed_photo(conn, cid, uid, status=s, hours=72)[0] for s in ("uploaded", "accepted", "analyzing", "rejected")]

    class St:
        def __init__(self) -> None:
            self.deleted: list[str] = []

        def delete(self, k: str) -> None:
            self.deleted.append(k)

    dry = St()
    S.SweepRepo(conn, ME).sweep_pending_uploads(dry, False, [])
    assert dry.deleted == []
    st = St()
    S.SweepRepo(conn, ME).sweep_pending_uploads(st, True, [])
    left = {r["id"] for r in conn.execute("SELECT id::text AS id FROM character_photos WHERE character_id = %s", (cid,))}
    assert old not in left and young in left and set(others) <= left
    assert st.deleted == [old_key]


# ================================================================== heartbeats
def test_prune_keeps_six_day_rows_and_deletes_eight_day_rows(conn):
    six, eight = wid("six"), wid("eight")
    beat(conn, six, age_s=6 * 86400, state="stopped")
    beat(conn, eight, age_s=8 * 86400, state="stopped")
    S.SweepRepo(conn, ME).prune_heartbeats(apply=True)
    ids = {r["worker_id"] for r in conn.execute("SELECT worker_id FROM worker_heartbeats")}
    assert six in ids and eight not in ids


def test_real_heartbeat_upsert_types_restart_and_db_check(scratch, conn):
    w = wid("real")
    h = Heartbeat(scratch["connect"], w, "h1host", ("analyze_photos",))
    h.set("idle")
    h.stop()
    h2 = Heartbeat(scratch["connect"], w, "h1host", ("generate", "analyze_photos"))
    h2.set("busy", uuid.uuid4())
    rows = conn.execute("SELECT * FROM worker_heartbeats WHERE worker_id = %s", (w,)).fetchall()
    assert len(rows) == 1 and rows[0]["state"] == "busy" and rows[0]["job_types"] == ["generate", "analyze_photos"]
    age = conn.execute("SELECT extract(epoch from now()-last_seen_at)::float s FROM worker_heartbeats WHERE worker_id=%s",
                       (w,)).fetchone()["s"]
    assert age < 30  # DB time, no client clock involved
    h2.stop()
    import psycopg

    with pytest.raises(psycopg.errors.CheckViolation):
        beat(conn, wid("bad"), state="crashed")


# ================================================================== orphans with real lookups
def test_orphans_never_delete_objects_rows_still_reference(conn):
    uid, cid = seed_user(conn)
    pid, pkey = seed_photo(conn, cid, uid, status="accepted", hours=30)
    thumb = pkey.replace(".png", "-thumb.webp")
    j, g = seed_job(conn, status="done", locked_by=None, locked_min=None, gen_status="succeeded")
    owner = conn.execute("SELECT user_id, character_id::text AS c FROM generations WHERE id=%s", (g,)).fetchone()
    gkeys = [f"u/{owner['user_id']}/c/{owner['c']}/gen/{g}/{i}{t}.webp" for i in range(4) for t in ("", "-thumb")]
    dead_user = f"u/h1gone{uuid.uuid4().hex[:8]}/c/{cid}/gen/{uuid.uuid4()}/0.webp"

    class St:
        def __init__(self, keys: list[str]) -> None:
            self.keys = keys
            self.deleted: list[str] = []

        def list_prefix(self, prefix: str, max_keys: int):
            for k in self.keys:
                yield {"key": k, "last_modified": ago(hours=48), "size": 1}

        def delete(self, k: str) -> None:
            self.deleted.append(k)

    st = St([pkey, thumb, *gkeys, dead_user])
    rep = S.sweep_orphans(S.SweepRepo(conn, ME), st, delete=True, mode="cli", force=True)
    assert rep.alive == 10 and st.deleted == [dead_user]


# ================================================================== CLI against a throwaway schema
def test_cli_dry_run_then_apply_against_throwaway_schema(fresh):
    c = fresh["connect"]()
    try:
        j, _ = seed_job(c, locked_by=wid("dead"))
        o, _ = seed_job(c, status="waiting", locked_by=None, locked_min=None, run_after_min=45)
        assert S.main(["jobs", "--schema", fresh["schema"]]) == 0
        assert job(c, j)["status"] == "running" and job(c, o)["status"] == "waiting"  # dry run
        assert S.main(["jobs", "--apply", "--schema", fresh["schema"]]) == 0
        assert job(c, j)["status"] == "waiting" and job(c, o)["status"] == "failed"
    finally:
        c.close()


# ------------------------------------------------------------------ helpers
def _connect_like(conn: Any) -> Any:
    """A second connection on the same throwaway schema as `conn`."""
    from clipcart_local import db

    schema = conn.execute("SELECT current_schema() AS s").fetchone()["s"]
    return db.connect(_url(), schema)
