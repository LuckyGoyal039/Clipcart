"""Hostile, opt-in (-m neon): the real migration 0004 and the real sync/publish SQL against a
THROWAWAY schema of the dev database. public.eval_runs / eval_results are only ever COUNTED (read),
never written. Run with the local GPU venv (psycopg; no GPU is used):

    CLIPCART_ENV_FILE=<.env.local> <venv-gpu-c>/Scripts/python -m pytest test_h3_neon.py -m neon

Plan refs: §5 DDL + CHECK (NOT published OR (mode <> 'smoke' AND status = 'done' AND summary IS NOT
NULL AND NOT git_dirty)); §4 step 5 (one transaction, ON CONFLICT DO NOTHING, idempotent);
§7 '-m neon: a sync to the dev branch'; R9; sync.py docstring.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

import h3util as hu
import netguard
from clipcart_bench import publish, sync
from clipcart_bench.ledger import read_state, write_json_atomic

pytestmark = pytest.mark.neon

MIG = Path(__file__).resolve().parents[3] / "apps/web/src/db/migrations/0004_eval_tables.sql"


@pytest.fixture(scope="module")
def db():
    psycopg = pytest.importorskip("psycopg")
    config = pytest.importorskip("clipcart_local.config")
    url = config.load_env().get("DATABASE_URL")
    if not url:
        pytest.skip("no DATABASE_URL (set CLIPCART_ENV_FILE)")
    schema = f"h3_bench_{int(time.time())}_{os.getpid()}"
    netguard.uninstall()
    conn = psycopg.connect(url, autocommit=True, connect_timeout=20)
    public_before = None
    try:
        if conn.execute("SELECT to_regclass('public.eval_runs')").fetchone()[0] is not None:
            public_before = conn.execute("SELECT (SELECT count(*) FROM public.eval_runs), "
                                         "(SELECT count(*) FROM public.eval_results)").fetchone()
        conn.execute(f"CREATE SCHEMA {schema}")
        sql = MIG.read_text(encoding="utf-8").replace('"public".', f'"{schema}".')
        with conn.transaction():
            conn.execute(f"SET LOCAL search_path TO {schema}, public")
            for stmt in sql.split("--> statement-breakpoint"):
                if stmt.strip():
                    conn.execute(stmt)
        for t in ("eval_runs", "eval_results"):  # never let an unqualified write fall through to public
            assert conn.execute(f"SELECT to_regclass('{schema}.{t}')").fetchone()[0] is not None
        yield {"conn": conn, "schema": schema, "psycopg": psycopg, "public_before": public_before}
    finally:
        try:
            conn.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        finally:
            conn.close()
            netguard.install()


@pytest.fixture(autouse=True)
def _clean(request):
    if "db" in request.fixturenames:
        d = request.getfixturevalue("db")
        d["conn"].execute(f"TRUNCATE {d['schema']}.eval_runs CASCADE")
    yield


def q(db, sql, *a):
    cur = db["conn"].execute(sql.replace("S.", db["schema"] + "."), a or None)
    return cur.fetchall() if cur.description else None


def _insert_run(db, name, **over):
    v = dict(mode="quick", status="done", git_dirty=False, summary="{}")
    v.update(over)
    q(db, "INSERT INTO S.eval_runs (name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, "
          "calibration, config, config_sha256, gpu_type, cost_basis, summary) VALUES (%s, %s, %s, 'c', %s, 'v1', "
          "'subjects-v1', '{}', '{}', 'sha', 'g', 'local', %s::jsonb) RETURNING id",
      name, v["mode"], v["status"], v["git_dirty"], v["summary"])
    return q(db, "SELECT id FROM S.eval_runs WHERE name = %s", name)[0][0]


# ------------------------------------------------------------------ schema shape in the database
def test_columns_types_nullability_and_defaults_in_the_database(db):
    cols = {(r[0], r[1]): r[2:] for r in q(db, "SELECT table_name, column_name, data_type, is_nullable, "
                                                "column_default, numeric_precision, numeric_scale FROM "
                                                "information_schema.columns WHERE table_schema = %s",
                                           db["schema"])}
    exp = {
        ("eval_runs", "id"): ("uuid", "NO"), ("eval_runs", "name"): ("text", "NO"),
        ("eval_runs", "calibration"): ("jsonb", "NO"), ("eval_runs", "summary"): ("jsonb", "YES"),
        ("eval_runs", "published"): ("boolean", "NO"), ("eval_runs", "published_at"): ("timestamp with time zone", "YES"),
        ("eval_runs", "total_cost_usd"): ("numeric", "NO"), ("eval_runs", "finished_at"): ("timestamp with time zone", "YES"),
        ("eval_runs", "notes"): ("text", "YES"), ("eval_runs", "git_dirty"): ("boolean", "NO"),
        ("eval_results", "seed"): ("bigint", "NO"), ("eval_results", "run_ms"): ("integer", "NO"),
        ("eval_results", "cost_usd"): ("numeric", "NO"), ("eval_results", "storage_key"): ("text", "YES"),
        ("eval_results", "thumb_key"): ("text", "YES"), ("eval_results", "error_code"): ("text", "YES"),
        ("eval_results", "arcface_score"): ("real", "YES"), ("eval_results", "face_pose"): ("jsonb", "YES"),
        ("eval_results", "pose_copy"): ("boolean", "YES"), ("eval_results", "face_detected"): ("boolean", "NO"),
    }
    for k, (typ, null) in exp.items():
        assert cols[k][:2] == (typ, null), (k, cols[k])
    assert cols[("eval_runs", "total_cost_usd")][3:] == (10, 4)
    assert cols[("eval_results", "cost_usd")][3:] == (10, 6)
    assert "false" in cols[("eval_runs", "published")][2] and "now()" in cols[("eval_runs", "updated_at")][2]
    assert len([k for k in cols if k[0] == "eval_runs"]) == 24 and len([k for k in cols if k[0] == "eval_results"]) == 25


def test_published_index_is_partial_on_finished_at(db):
    (d,) = q(db, "SELECT indexdef FROM pg_indexes WHERE schemaname = %s AND indexname = 'eval_runs_published_idx'",
             db["schema"])[0]
    assert "finished_at DESC" in d and d.rstrip().endswith("WHERE published")


# ------------------------------------------------------------------ the database's own guards
@pytest.mark.parametrize("over", [dict(mode="smoke"), dict(git_dirty=True), dict(status="paused"),
                                  dict(status="running"), dict(summary=None)],
                         ids=["smoke", "dirty", "paused", "running", "no-summary"])
def test_the_database_refuses_to_publish_unpublishable_runs(db, over):
    rid = _insert_run(db, "e2e-bench-h3-chk", **over)
    with pytest.raises(db["psycopg"].errors.CheckViolation):
        q(db, "UPDATE S.eval_runs SET published = true WHERE id = %s", rid)
    with pytest.raises(db["psycopg"].errors.CheckViolation):
        _insert_run_published(db, over)


def _insert_run_published(db, over):
    v = dict(mode="quick", status="done", git_dirty=False, summary="{}")
    v.update(over)
    q(db, "INSERT INTO S.eval_runs (name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, "
          "calibration, config, config_sha256, gpu_type, cost_basis, summary, published) VALUES ('e2e-bench-h3-p', "
          "%s, %s, 'c', %s, 'v1', 's', '{}', '{}', 'x', 'g', 'l', %s::jsonb, true)",
      v["mode"], v["status"], v["git_dirty"], v["summary"])


def test_a_clean_finished_quick_run_can_be_published(db):
    rid = _insert_run(db, "e2e-bench-h3-ok")
    q(db, "UPDATE S.eval_runs SET published = true WHERE id = %s", rid)
    assert q(db, "SELECT published FROM S.eval_runs WHERE id = %s", rid)[0][0] is True


@pytest.mark.parametrize("code,kind,status,ok", [
    ("S01", "synthetic", "succeeded", True), ("S101", "consented", "failed", True),
    ("S1", "synthetic", "succeeded", False), ("S1234", "consented", "succeeded", False),
    ("Alice", "consented", "succeeded", False), ("s01", "synthetic", "succeeded", False),
    ("S90", "dev", "succeeded", False), ("S01", "synthetic", "running", False)])
def test_result_rows_accept_only_codes_known_kinds_and_final_statuses(db, code, kind, status, ok):
    rid = _insert_run(db, "e2e-bench-h3-res")
    sql = ("INSERT INTO S.eval_results (run_id, subject_code, subject_kind, prompt_id, prompt_category, base_model, "
           "face_method, seed, status, run_ms, cost_usd) VALUES (%s, %s, %s, 'closeup-1', 'closeup', 'sdxl', "
           "'instantid', 1001, %s, 1, 0)")
    if ok:
        q(db, sql + " RETURNING id", rid, code, kind, status)
        with pytest.raises(db["psycopg"].errors.UniqueViolation):  # one row per cell
            q(db, sql + " RETURNING id", rid, code, kind, status)
    else:
        with pytest.raises(db["psycopg"].errors.CheckViolation):
            q(db, sql + " RETURNING id", rid, code, kind, status)


# ------------------------------------------------------------------ the real sync SQL
def _counts(db):
    return q(db, "SELECT (SELECT count(*) FROM S.eval_runs), (SELECT count(*) FROM S.eval_results)")[0]


def test_double_sync_is_idempotent_one_run_twelve_rows_and_updated_at_moves(db, run3):
    r1 = sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    t1 = q(db, "SELECT created_at, updated_at FROM S.eval_runs")[0]
    assert t1[0] == t1[1]
    r2 = sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    assert r1["runId"] == r2["runId"] == sync.run_uuid("e2e-bench-h3", read_state(run3)["configSha256"])
    assert _counts(db) == (1, 12)
    t2 = q(db, "SELECT created_at, updated_at, image_count, mode, published FROM S.eval_runs")[0]
    assert t2[1] > t2[0] and t2[2:] == (12, "smoke", False)
    assert q(db, "SELECT count(DISTINCT (subject_code, prompt_id, face_method, seed)) FROM S.eval_results")[0][0] == 12


def test_db_rows_follow_consent_scopes(db, run3):
    hu.set_meta(run3, "S02", kind="consented", scope="local")
    hu.set_meta(run3, "S03", kind="consented", scope="public-numbers")
    sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    rows = q(db, "SELECT subject_code, subject_kind, storage_key IS NULL, thumb_key IS NULL FROM S.eval_results")
    assert {r[0] for r in rows} == {"S01", "S03"}
    assert all(r[1:] == ("consented", True, True) for r in rows if r[0] == "S03")
    assert all(r[1:] == ("synthetic", False, False) for r in rows if r[0] == "S01")
    summ = q(db, "SELECT summary::text, config::text, image_count FROM S.eval_runs")[0]
    assert "S02" not in summ[0] and "S02" not in summ[1] and summ[2] == 8


def test_a_consent_withdrawn_after_a_sync_removes_the_rows_on_the_next_sync(db, run3):
    """sync.py: 'a withdrawn or edited consent removes the subject from everything public'; R9 'no DB
    row'. S03 (public-numbers) is synced, then its consent is withdrawn and sync runs again."""
    hu.set_meta(run3, "S03", kind="consented", scope="public-numbers")
    sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    assert q(db, "SELECT count(*) FROM S.eval_results WHERE subject_code = 'S03'")[0][0] == 4
    sync.sync_run(db["conn"], None, run3, schema=db["schema"],
                  scopes_now={"S01": "public-images", "S02": "public-images"})
    summ, n_img = q(db, "SELECT summary::text, image_count FROM S.eval_runs")[0]
    assert "S03" not in summ  # the summary is updated ...
    left = q(db, "SELECT count(*) FROM S.eval_results WHERE subject_code = 'S03'")[0][0]
    assert left == 0, f"{left} rows of the withdrawn subject S03 are still in eval_results"
    assert n_img == q(db, "SELECT count(*) FROM S.eval_results")[0][0]


def test_failed_rows_are_stored_with_their_error_and_no_keys(db, run3):
    led = run3 / "ledger.jsonl"
    lines = [json.loads(x) for x in led.read_text().splitlines()]
    lines[0].update(status="failed", errorCode="TIMEOUT", image=None, thumb=None, arcface=None)
    led.write_text("".join(json.dumps(r) + "\n" for r in lines))
    sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    r = q(db, "SELECT status, error_code, storage_key, thumb_key FROM S.eval_results WHERE status = 'failed'")
    assert r == [("failed", "TIMEOUT", None, None)]
    assert q(db, "SELECT failed_count FROM S.eval_runs")[0][0] == 1


def test_same_name_with_another_config_is_refused_by_the_real_upsert(db, run3):
    sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    st = read_state(run3)
    old = st["configSha256"]
    st["configSha256"] = "sha256:" + "0" * 64
    write_json_atomic(run3 / "run.json", st)
    with pytest.raises(sync.SyncError, match="another config"):
        sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    assert q(db, "SELECT config_sha256 FROM S.eval_runs")[0][0] == old and _counts(db) == (1, 12)


def test_a_published_run_is_never_overwritten_by_a_resync(db, run3):
    hu.as_quick(run3)
    sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    q(db, "UPDATE S.eval_runs SET published = true RETURNING id")
    before = q(db, "SELECT summary::text, updated_at FROM S.eval_runs")[0]
    hu.set_meta(run3, "S02", kind="consented", scope="public-numbers")
    with pytest.raises(sync.SyncError):
        sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    assert q(db, "SELECT summary::text, updated_at FROM S.eval_runs")[0] == before


def test_go_live_refuses_a_synced_smoke_run_and_publishes_a_quick_one(db, run3, tmp_path, monkeypatch):
    monkeypatch.setattr(publish, "LIVE_SQL", publish.LIVE_SQL.replace("UPDATE eval_runs",
                                                                       f"UPDATE {db['schema']}.eval_runs"))
    assert f"{db['schema']}.eval_runs" in publish.LIVE_SQL
    r = sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    with pytest.raises(publish.PublishError):
        publish.go_live(db["conn"], r["runId"], "u", lambda u: 200)
    with pytest.raises(db["psycopg"].errors.CheckViolation):
        q(db, "UPDATE S.eval_runs SET published = true")
    assert q(db, "SELECT published FROM S.eval_runs")[0][0] is False
    q(db, "TRUNCATE S.eval_runs CASCADE")
    run_b = tmp_path / "quick-copy"
    import shutil

    shutil.copytree(run3, run_b)
    hu.as_quick(run_b)
    r2 = sync.sync_run(db["conn"], None, run_b, schema=db["schema"])
    publish.go_live(db["conn"], r2["runId"], "u", lambda u: 200)
    assert q(db, "SELECT published, published_at IS NOT NULL FROM S.eval_runs")[0] == (True, True)


def test_delete_runs_cascades_to_results(db, run3):
    sync.sync_run(db["conn"], None, run3, schema=db["schema"])
    assert sync.delete_runs(db["conn"], "e2e-bench-", schema=db["schema"]) == 1
    assert _counts(db) == (0, 0)


def test_zz_public_eval_tables_were_never_written(db):
    if db["public_before"] is None:
        assert db["conn"].execute("SELECT to_regclass('public.eval_runs')").fetchone()[0] is None
        return
    now = db["conn"].execute("SELECT (SELECT count(*) FROM public.eval_runs), "
                             "(SELECT count(*) FROM public.eval_results)").fetchone()
    assert now == db["public_before"]
    assert db["conn"].execute("SELECT count(*) FROM public.eval_runs WHERE name LIKE 'e2e-bench-h3%%'"
                              ).fetchone()[0] == 0
