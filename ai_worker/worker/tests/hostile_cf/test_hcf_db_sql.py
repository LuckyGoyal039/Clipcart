"""Hostile, REAL Postgres: the cloud worker's own SQL against the DEV database, on TEMP tables only.

Opt-in: HCF_DB=1 and a Python with psycopg (e.g. %LOCALAPPDATA%/clipcart/venv-cf), DATABASE_URL from
CLIPCART_ENV_FILE. Every table the SQL touches is shadowed by a session TEMP copy (pg_temp is searched before
public), so no shared row is read or written; the copies vanish when the connection closes.
Covers: pool claim isolation, per-prefix stale reset, like_prefix, CLAIM_EMAIL_LIKE injection, UTC day/month
boundaries under several session time zones, fail_waiting, the analyze overdue rule, the control row and
migration 0010 (idempotent, widens the narrow 0001 constraint).
"""

from __future__ import annotations

import json
import os
import uuid
from datetime import timedelta
from decimal import Decimal
from pathlib import Path

import pytest

if os.environ.get("HCF_DB") != "1":
    pytest.skip("opt-in: HCF_DB=1 (dev DB, temp tables only)", allow_module_level=True)
psycopg = pytest.importorskip("psycopg")

from clipcart_worker.cloud import constants as c  # noqa: E402
from clipcart_worker.cloud import queue_sql as q  # noqa: E402
from clipcart_worker.cloud.queue_sql import BUDGET_EXHAUSTED, QueueOps, like_prefix  # noqa: E402
from clipcart_worker.cloud.train_sql import TrainQueue  # noqa: E402

TABLES = ("jobs", "user", "characters", "generations", "videos", "character_photos", "usage_events",
          "worker_heartbeats", "loras")
REPO = Path(__file__).resolve().parents[4]


@pytest.fixture(scope="module")
def _session():
    import netguard
    from psycopg.rows import dict_row

    from clipcart_local import config

    netguard.uninstall()  # this module talks to the dev DB on purpose
    try:
        url = config.load_env()["DATABASE_URL"]
        # NEVER through a transaction pooler (pgbouncer): a TEMP table would stay on a pooled server session and
        # shadow the real table for OTHER clients. Neon: the direct host is the pooled one without "-pooler".
        from urllib.parse import urlsplit, urlunsplit

        parts = urlsplit(url)
        if parts.hostname and "-pooler." in parts.hostname:
            url = urlunsplit(parts._replace(netloc=parts.netloc.replace("-pooler.", ".", 1)))
        cn = psycopg.connect(url, autocommit=True, prepare_threshold=None, row_factory=dict_row,
                             application_name="hcf-temp-only")
        pids = {cn.execute("SELECT pg_backend_pid() AS p").fetchone()["p"] for _ in range(5)}
        assert len(pids) == 1, "pooled connection: refusing to create TEMP tables"
        assert cn.execute("SELECT current_setting('application_name') AS a").fetchone()["a"] == "hcf-temp-only"
        for t in TABLES:
            cn.execute(f'CREATE TEMP TABLE "{t}" (LIKE public."{t}" INCLUDING ALL)')
        # guard: every name now resolves to the temp copy
        for t in TABLES:
            r = cn.execute("SELECT n.nspname FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace "
                           "WHERE k.oid = to_regclass(%s)", (f'"{t}"',)).fetchone()
            assert r["nspname"].startswith("pg_temp"), f"{t} resolves to {r['nspname']}"
        try:
            yield cn
        finally:
            for t in TABLES:
                try:
                    cn.execute(f'DROP TABLE IF EXISTS pg_temp."{t}"')
                except Exception:  # noqa: BLE001
                    pass
            cn.close()
    finally:
        netguard.install()


def _user(cn, email: str) -> str:
    uid = "hcf" + uuid.uuid4().hex[:20]
    cn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)', (uid, "hcf", email))
    return uid


def _char(cn, uid: str) -> str:
    return str(cn.execute("INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) "
                          "VALUES (%s, 'c', 'v1', now()) RETURNING id", (uid,)).fetchone()["id"])


def _gen(cn, uid: str, cid: str) -> str:
    return str(cn.execute("INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings)"
                          " VALUES (%s, %s, 'sdxl', 'instantid', 'p', 1, '{}') RETURNING id", (uid, cid)).fetchone()["id"])


def _job(cn, type_: str, payload: dict, *, status: str = "waiting", locked_by: str | None = None,
         locked_ago_s: float | None = None, run_after_ago_s: float = 1.0, attempts: int = 0) -> str:
    return str(cn.execute(
        "INSERT INTO jobs (type, status, payload, locked_by, locked_at, run_after, attempts, max_attempts) VALUES "
        "(%s, %s, %s::jsonb, %s, CASE WHEN %s::float8 IS NULL THEN NULL ELSE now() - make_interval(secs => %s::float8) END,"
        " now() - make_interval(secs => %s), %s, 3) RETURNING id",
        (type_, status, json.dumps(payload), locked_by, locked_ago_s, locked_ago_s, run_after_ago_s, attempts),
    ).fetchone()["id"])


def _status(cn, jid: str) -> dict:
    return cn.execute("SELECT status, locked_by, result FROM jobs WHERE id = %s", (jid,)).fetchone()


# ------------------------------------------------------------------ like_prefix on real Postgres
PREFIXES = [p.prefix for p in c.POOLS] + [c.TRAIN_PREFIX]


@pytest.mark.parametrize("prefix", PREFIXES)
def test_like_prefix_matches_only_its_own_pool(conn, prefix):
    pat = like_prefix(prefix)
    for other in PREFIXES + ["modal_:x", "modalX:1", "modal%:1", "MODAL:1", "LAPTOP:1", "modal", "modal-"]:
        value = other if not other.endswith(":") else other + "ta-1:7"
        got = conn.execute("SELECT %s::text LIKE %s::text AS m", (value, pat)).fetchone()["m"]
        assert got == value.startswith(prefix), f"{value!r} LIKE {pat!r} -> {got}"


# ------------------------------------------------------------------ claim isolation
def test_each_pool_claims_only_its_own_types_and_stamps_its_prefix(conn):
    uid = _user(conn, "hcf-iso@test.clipcart.local")
    cid = _char(conn, uid)
    gid = _gen(conn, uid, cid)
    ids = {
        "generate": _job(conn, "generate", {"generationId": gid}),
        "analyze_photos": _job(conn, "analyze_photos", {"characterId": cid}),
        "generate_video": _job(conn, "generate_video", {"videoId": str(uuid.uuid4()), "characterId": cid}),
        "train_lora": _job(conn, "train_lora", {"loraId": str(uuid.uuid4())}),
    }
    for pool in c.POOLS:
        repo = QueueOps(conn, pool=pool)
        got = repo.claim()
        assert got is not None and got["type"] in pool.types, (pool.name, got and got["type"])
        assert got["locked_by"].startswith(pool.prefix)
        assert repo.claim() is None  # nothing else of its types
    assert _status(conn, ids["train_lora"])["status"] == "waiting"  # no generic pool takes a training


# ------------------------------------------------------------------ per-prefix stale reset
def test_stale_reset_never_touches_another_pools_live_or_stale_job(conn):
    stale = c.STALE_AFTER_S + 60
    rows = {}
    for p in PREFIXES + ["LAPTOP-1:"]:
        for tag, age in (("stale", stale), ("live", 30)):
            type_ = {"modal:": "generate", "modal-cpu:": "analyze_photos", "modal-media:": "generate_video",
                     "modal-train:": "train_lora"}.get(p, "generate")
            rows[(p, tag)] = _job(conn, type_, {"x": 1}, status="running", locked_by=f"{p}ta-1:7",
                                  locked_ago_s=age, attempts=1)
    for pool in c.POOLS:
        QueueOps(conn, pool=pool).reset_modal_stale()
    for (p, tag), jid in rows.items():
        st = _status(conn, jid)["status"]
        should_reset = tag == "stale" and p in [pl.prefix for pl in c.POOLS]
        assert st == ("waiting" if should_reset else "running"), f"{p} {tag}: {st}"


def test_train_reset_only_touches_modal_train(conn):
    stale = c.TRAIN_STALE_AFTER_S + 60
    a = _job(conn, "generate", {"x": 1}, status="running", locked_by="modal:ta:1", locked_ago_s=stale, attempts=1)
    b = _job(conn, "analyze_photos", {"x": 1}, status="running", locked_by="modal-cpu:ta:1", locked_ago_s=stale, attempts=1)
    t = _job(conn, "train_lora", {"loraId": str(uuid.uuid4())}, status="running", locked_by="modal-train:ta:1",
             locked_ago_s=stale, attempts=1)
    TrainQueue(conn).reset_stale()
    assert _status(conn, a)["status"] == "running" and _status(conn, b)["status"] == "running"
    assert _status(conn, t)["status"] == "failed"


# ------------------------------------------------------------------ CLAIM_EMAIL_LIKE
@pytest.mark.parametrize("evil", ["%' OR '1'='1", "x'); DELETE FROM jobs; --", "\\", "%%", "' OR TRUE --"])
def test_claim_scope_value_is_a_parameter_never_sql(conn, evil):
    uid = _user(conn, "hcf-a@test.clipcart.local")
    cid = _char(conn, uid)
    jid = _job(conn, "analyze_photos", {"characterId": cid})
    repo = QueueOps(conn, pool=c.ANALYZE_POOL, email_like=evil)
    n = repo.runnable_count()
    by_pool = repo.runnable_by_pool()
    got = repo.claim()
    expect_match = evil == "%%"  # '%%' is a legitimate LIKE pattern matching everything
    assert (n == 1) == expect_match and (by_pool["analyze"] == 1) == expect_match
    assert (got is not None) == expect_match
    assert conn.execute("SELECT count(*) AS n FROM jobs").fetchone()["n"] == 1  # nothing was deleted


def test_every_scoped_statement_is_valid_sql_with_a_scope(conn):
    for sql in (q.RUNNABLE_SQL, q.NEXT_DUE_SQL, q.FAIL_OVERDUE_JOBS_SQL, q.FAIL_OVERDUE_ANALYZE_SQL,
                q.FAIL_WAITING_SQL, q.RUNNABLE_BY_TYPE_SQL):
        s = q.scoped(sql, "hcf-%")
        head = s.split("WHERE", 1)[0]
        assert "FROM jobs" in head, f"scope landed on a non-jobs WHERE: {head[-60:]!r}"
        conn.execute(s, {"email": "hcf-%", "types": ["generate"], "secs": 1.0, "mins": 1, "err": "e", "result": "{}"})


def test_dev_scope_is_not_applied_to_trainings(conn):
    """CLAIM_EMAIL_LIKE keeps the dev deployment off other tools' jobs, but TrainQueue has no scope: the dev
    train_worker trains ANY user's queued LoRA in the shared dev DB."""
    other = _user(conn, "someone-else@example.com")
    cid = _char(conn, other)
    lid = str(conn.execute(
        "INSERT INTO loras (character_id, base_model, preset, status, trigger_word, config, photo_ids) VALUES "
        "(%s, 'sdxl', 'quick', 'queued', 'ohwx', '{}'::jsonb, ARRAY[gen_random_uuid()]) RETURNING id", (cid,)
    ).fetchone()["id"])
    _job(conn, "train_lora", {"loraId": lid, "characterId": cid, "userId": other})
    assert QueueOps(conn, pool=c.GPU_POOL, email_like="e2e-%@test.clipcart.local").runnable_count() == 0
    nxt = TrainQueue(conn).waiting_train()
    assert nxt is None, "the dev claim scope does not cover trainings: another user's LoRA would be trained"


# ------------------------------------------------------------------ UTC boundaries
@pytest.mark.parametrize("tz", ["UTC", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Kiritimati", "Pacific/Pago_Pago"])
def test_spend_sums_cut_at_utc_midnight_and_utc_first_of_month(conn, tz):
    conn.execute(f"SET TIME ZONE '{tz}'")
    conn.execute("""
        INSERT INTO usage_events (kind, gpu_type, gpu_seconds, cost_usd, created_at) VALUES
        ('generate','L4',1, 1, (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 millisecond'),
        ('generate','L4',1, 2, (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
        ('generate','L4',1, 4, (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 millisecond'),
        ('generate','L4',1, 8, (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))""")
    repo = QueueOps(conn)
    today, month = repo.spent_today(), repo.spent_month()
    # the 'day - 1ms' row is in this month unless today is the 1st
    first = conn.execute("SELECT extract(day from now() AT TIME ZONE 'UTC') = 1 AS f").fetchone()["f"]
    assert today == Decimal(2) + (Decimal(8) if first else 0)
    assert month == Decimal(2 + 8) + (0 if first else Decimal(1))
    # the web's capacity SQL and the LoRA POST use the same cut (lowercase 'utc' too)
    web = conn.execute("""
        select (select coalesce(sum(cost_usd),0) from usage_events
                 where created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc')) as d,
               (select coalesce(sum(cost_usd),0) from usage_events
                 where created_at >= (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')) as m""").fetchone()
    assert (web["d"], web["m"]) == (today, month)
    # and the UTC midnight is a real UTC midnight whatever the session zone
    mid = conn.execute("SELECT to_char((date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',"
                       " 'HH24:MI:SS') AS t").fetchone()["t"]
    assert mid == "00:00:00"


def test_year_end_boundary_with_a_fixed_clock(conn):
    for now_, expect in (("2026-12-31 23:59:59.999+00", "2026-12-01 00:00:00+00"), ("2027-01-01 00:00:00+00", "2027-01-01 00:00:00+00")):
        conn.execute("SET TIME ZONE 'Asia/Kolkata'")
        got = conn.execute(
            "SELECT (date_trunc('month', %s::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') = %s::timestamptz AS ok",
            (now_, expect)).fetchone()["ok"]
        assert got


# ------------------------------------------------------------------ fail_waiting and overdue on real rows
def test_fail_waiting_fails_generations_photos_and_videos(conn):
    uid = _user(conn, "hcf-fw@test.clipcart.local")
    cid = _char(conn, uid)
    gid = _gen(conn, uid, cid)
    pid = str(conn.execute("INSERT INTO character_photos (character_id, storage_key, content_type, size_bytes, status) "
                           "VALUES (%s, 'k', 'image/png', 1, 'analyzing') RETURNING id", (cid,)).fetchone()["id"])
    jg = _job(conn, "generate", {"generationId": gid})
    ja = _job(conn, "analyze_photos", {"characterId": cid})
    jbad = _job(conn, "generate", {"generationId": "not-a-uuid"})
    jt = _job(conn, "train_lora", {"loraId": str(uuid.uuid4())})
    failed = QueueOps(conn).fail_waiting(BUDGET_EXHAUSTED, ("generate", "analyze_photos", "generate_video"))
    assert set(failed) == {jg, ja, jbad}
    g = conn.execute("SELECT status, error_code FROM generations WHERE id = %s", (gid,)).fetchone()
    assert (g["status"], g["error_code"]) == ("failed", "BUDGET_EXHAUSTED")
    p = conn.execute("SELECT status, analysis FROM character_photos WHERE id = %s", (pid,)).fetchone()
    assert p["status"] == "uploaded" and p["analysis"]["error"] == "BUDGET_EXHAUSTED"
    assert _status(conn, jt)["status"] == "waiting"


def test_analyze_overdue_rule_on_real_rows(conn):
    uid = _user(conn, "hcf-ov@test.clipcart.local")
    cid = _char(conn, uid)
    conn.execute("INSERT INTO character_photos (character_id, storage_key, content_type, size_bytes, status) "
                 "VALUES (%s, 'k', 'image/png', 1, 'uploaded')", (cid,))
    old = _job(conn, "analyze_photos", {"characterId": cid}, run_after_ago_s=31 * 60)
    young = _job(conn, "analyze_photos", {"characterId": cid}, run_after_ago_s=29 * 60)
    assert QueueOps(conn, pool=c.ANALYZE_POOL).fail_overdue_analyze() == [old]
    assert _status(conn, young)["status"] == "waiting"


def test_control_row_upsert_and_kind_check(conn):
    QueueOps(conn).write_control("killed", "dev")
    r = conn.execute("SELECT state, kind, host, info FROM worker_heartbeats WHERE worker_id = %s",
                     (c.CONTROL_WORKER_ID,)).fetchone()
    assert (r["state"], r["kind"], r["host"], r["info"]) == ("paused", "modal", "modal:dev", {"pausedReason": "killed"})
    QueueOps(conn).write_control(None, "dev")
    r = conn.execute("SELECT state, info FROM worker_heartbeats WHERE worker_id = %s", (c.CONTROL_WORKER_ID,)).fetchone()
    assert (r["state"], r["info"]) == ("idle", {})


# ------------------------------------------------------------------ migration 0010
MIG = REPO / "apps" / "web" / "src" / "db" / "migrations" / "0010_usage_media_kinds.sql"


def _statements() -> list[str]:
    return [s.strip() for s in MIG.read_text(encoding="utf-8").split("--> statement-breakpoint") if s.strip()]


def test_0010_widens_the_0001_constraint_and_is_idempotent(conn):
    conn.execute("ALTER TABLE usage_events DROP CONSTRAINT IF EXISTS usage_events_kind_check")
    conn.execute("ALTER TABLE usage_events ADD CONSTRAINT usage_events_kind_check "
                 "CHECK (kind IN ('generate','train_lora','analyze_photos','bench'))")  # 0001's narrow list
    conn.execute("INSERT INTO usage_events (kind, gpu_type, gpu_seconds, cost_usd) VALUES ('bench','L4',1,0)")
    for _ in range(3):  # applied again and again: same end state, no error
        with conn.transaction():
            for s in _statements():
                conn.execute(s)
    defs = conn.execute("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'usage_events'::regclass "
                        "AND contype = 'c' AND conname LIKE 'usage_events_kind%'").fetchall()
    assert len(defs) == 1 and "generate_video" in defs[0]["d"] and "generate_talking" in defs[0]["d"]
    for k in ("generate_video", "generate_talking", "analyze_photos", "train_lora"):
        conn.execute("INSERT INTO usage_events (kind, gpu_type, gpu_seconds, cost_usd) VALUES (%s,'cpu',1,0)", (k,))
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute("INSERT INTO usage_events (kind, gpu_type, gpu_seconds, cost_usd) VALUES ('bogus','cpu',1,0)")


def test_migration_journal_order_and_v4_0008_hazard():
    """0010 sorts after 0009 (good). But V4's 0008_talking_videos (when 1796810000000, NOT idempotent) is not on this
    branch: any database that applies 0009/0010 first (prod, if cloud-first lands there before V4) will skip 0008
    forever, because drizzle only applies entries newer than the newest applied `when`."""
    j = json.loads((MIG.parent / "meta" / "_journal.json").read_text(encoding="utf-8"))
    whens = {e["tag"]: e["when"] for e in j["entries"]}
    assert whens["0010_usage_media_kinds"] > whens["0009_loras"] > whens["0007_videos"]
    v4_0008_when = 1796810000000
    assert all(w < v4_0008_when for t, w in whens.items() if t not in ("0009_loras", "0010_usage_media_kinds"))
    assert whens["0009_loras"] < v4_0008_when, (
        "0009/0010 sort AFTER V4's 0008: merge V4 first or renumber 0008 above 1796850000000 before prod migrates")


@pytest.fixture
def conn(_session):
    """Each test starts on empty temp copies (same session, so the copies are created once)."""
    _session.execute("RESET TIME ZONE")
    _session.execute("TRUNCATE " + ", ".join(f'pg_temp."{t}"' for t in TABLES))
    yield _session
