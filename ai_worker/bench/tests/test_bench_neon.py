"""Opt-in: sync a fake run into a THROWAWAY schema of the dev database, twice, then drop it.

Run from ai_worker/ with the local GPU venv (it has psycopg; no GPU is used):
    CLIPCART_ENV_FILE=<path to .env.local> <venv-gpu>/Scripts/python -m pytest bench/tests/test_bench_neon.py -m neon
The schema is created from the real migration 0004 SQL and dropped in `finally`; run names start
with `e2e-bench-` so any leftover is easy to find. The public tables are never written.
"""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest

import benchcli
import netguard
from clipcart_bench import publish, sync

pytestmark = pytest.mark.neon
MIGRATION = Path(__file__).resolve().parents[3] / "apps/web/src/db/migrations/0004_eval_tables.sql"


def test_sync_into_a_throwaway_schema_is_idempotent(bench_set, tmp_path):
    psycopg = pytest.importorskip("psycopg")
    config = pytest.importorskip("clipcart_local.config")
    url = config.load_env().get("DATABASE_URL")
    if not url:
        pytest.skip("no DATABASE_URL (set CLIPCART_ENV_FILE)")
    name = f"e2e-bench-neon-{int(time.time())}"
    with pytest.MonkeyPatch.context() as mp:
        b = benchcli.make_bench(mp, tmp_path, bench_set)
        assert b.main(["run", "--mode", "smoke", "--name", name, "--no-warmup", "--subjects", "S01", "S02"]) == 0
    run_dir = b.home / "runs" / name
    schema = f"bench_test_{int(time.time())}_{os.getpid()}"
    netguard.uninstall()  # this test talks to the dev database on purpose
    try:
        conn = psycopg.connect(url, autocommit=True, connect_timeout=20)
        try:
            conn.execute(f"CREATE SCHEMA {schema}")
            sql = MIGRATION.read_text(encoding="utf-8").replace('"public".', f'"{schema}".')
            with conn.transaction():
                conn.execute(f"SET LOCAL search_path TO {schema}, public")
                for stmt in sql.split("--> statement-breakpoint"):
                    if stmt.strip():
                        conn.execute(stmt)
            r1 = sync.sync_run(conn, None, run_dir, schema=schema)
            r2 = sync.sync_run(conn, None, run_dir, schema=schema)
            assert r1["runId"] == r2["runId"] and r1["rows"] == r2["rows"] == 8
            n_runs = conn.execute(f"SELECT count(*) FROM {schema}.eval_runs").fetchone()[0]
            n_res = conn.execute(f"SELECT count(*) FROM {schema}.eval_results").fetchone()[0]
            assert (n_runs, n_res) == (1, 8)
            row = conn.execute(f"SELECT mode, status, image_count, summary IS NOT NULL, created_at <= updated_at "
                               f"FROM {schema}.eval_runs").fetchone()
            assert row == ("smoke", "done", 8, True, True)
            # consent withdrawn for S02 after the sync: the next sync removes its rows, counts stay true
            r3 = sync.sync_run(conn, None, run_dir, schema=schema, scopes_now={"S01": "public-images"})
            assert r3["rows"] == 4
            left = conn.execute(f"SELECT count(*) FROM {schema}.eval_results WHERE subject_code = 'S02'").fetchone()[0]
            n_img = conn.execute(f"SELECT image_count FROM {schema}.eval_runs").fetchone()[0]
            n_all = conn.execute(f"SELECT count(*) FROM {schema}.eval_results").fetchone()[0]
            assert left == 0 and n_img == n_all == 4
            # the database itself refuses to publish a smoke run
            with pytest.raises(psycopg.errors.CheckViolation):
                conn.execute(f"UPDATE {schema}.eval_runs SET published = true")
            with pytest.raises(publish.PublishError):
                with pytest.MonkeyPatch.context() as mp2:
                    mp2.setattr(publish, "LIVE_SQL", publish.LIVE_SQL.replace("eval_runs", f"{schema}.eval_runs"))
                    publish.go_live(conn, r1["runId"], "u", lambda u: 200)
            assert sync.delete_runs(conn, "e2e-bench-", schema=schema) == 1
            assert conn.execute(f"SELECT count(*) FROM {schema}.eval_results").fetchone()[0] == 0  # cascade
        finally:
            conn.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
            conn.close()
    finally:
        netguard.install()
