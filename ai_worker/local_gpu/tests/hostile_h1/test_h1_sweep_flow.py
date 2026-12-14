"""Hostile: sweep() step isolation, SweepRepo transaction handling with a fake connection, IdleSweeper timing
(fake clock, clock skew, state file) and the CLI (plan P1 §1.2, §1.4)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from clipcart_local import sweeper as S
from clipcart_local import sweeper_sql as Q


# ------------------------------------------------------------------ fakes
class StepRepo:
    def __init__(self, rec: dict[str, Any], fail: dict[str, Exception] | None = None) -> None:
        self.rec = rec
        self.fail = fail or {}
        rec.setdefault("repos", 0)
        rec["repos"] += 1

    def _f(self, step: str, apply: bool) -> None:
        self.rec.setdefault("calls", []).append((step, apply))
        if step in self.fail:
            raise self.fail[step]

    def close(self) -> None:
        self.rec["closed"] = self.rec.get("closed", 0) + 1

    def reset_stuck(self, apply: bool):
        self._f("stuck", apply)
        return [{"id": "j1", "status": "waiting", "payload": {}}]

    def fail_overdue(self, apply: bool):
        self._f("overdue", apply)
        return ["j2"]

    def sweep_pending_uploads(self, storage: Any, apply: bool, sample: list[str]):
        self._f("pending_uploads", apply)
        return {"found": 0, "deleted": 0, "storageErrors": 0}

    def prune_heartbeats(self, apply: bool):
        self._f("heartbeats", apply)
        return 0

    def reset_stuck_videos(self, apply: bool):
        self._f("stuck_videos", apply)
        return []


def run(rec: dict[str, Any], *, fail: dict[str, Exception] | None = None, connect=None, **kw: Any) -> S.SweepResult:
    return S.sweep(connect or (lambda: object()), object(), me="me:1",
                   repo_factory=lambda c, me: StepRepo(rec, fail), **kw)


# ------------------------------------------------------------------ sweep(): isolation (plan §1.2 "Each step runs in its own try")
def test_every_failing_step_still_runs_the_next_and_exit_6():
    rec: dict[str, Any] = {}
    res = run(rec, fail={"stuck": RuntimeError("x"), "pending_uploads": OSError("y")}, apply=True)
    assert [c[0] for c in rec["calls"]] == ["stuck", "overdue", "pending_uploads", "heartbeats", "stuck_videos"]
    assert set(res.errors) == {"stuck", "pending_uploads"} and res.exit_code == 6
    assert res.counts["overdue"] == 1


def test_each_step_uses_its_own_connection_and_closes_it():
    rec: dict[str, Any] = {}
    conns: list[object] = []

    def connect() -> object:
        c = object()
        conns.append(c)
        return c

    run(rec, connect=connect, fail={"overdue": RuntimeError("boom")}, apply=True)
    assert len(conns) == 5 and len(set(map(id, conns))) == 5
    assert rec["closed"] == 5  # closed even for the step that raised


def test_connect_failure_for_one_step_does_not_skip_the_others():
    rec: dict[str, Any] = {}
    n = {"i": 0}

    def connect() -> object:
        n["i"] += 1
        if n["i"] == 1:
            raise ConnectionError("neon blip")
        return object()

    res = run(rec, connect=connect, apply=True)
    assert "stuck" in res.errors
    assert [c[0] for c in rec["calls"]] == ["overdue", "pending_uploads", "heartbeats", "stuck_videos"]


def test_dry_run_passes_apply_false_to_every_step():
    rec: dict[str, Any] = {}
    run(rec)  # default apply=False
    assert all(a is False for _, a in rec["calls"]) and len(rec["calls"]) == 5


def test_default_steps_exclude_orphans_and_unknown_step_is_an_error():
    assert "orphans" not in S.DB_STEPS
    rec: dict[str, Any] = {}
    res = run(rec, steps=("bogus", "overdue"))
    assert "bogus" in res.errors and rec["calls"] == [("overdue", False)]


def test_sweep_logs_one_json_line_with_counts_errors_duration(monkeypatch, logrec):
    """Plan §1.4: one `sweep` log line with counts per step, errors, durationMs and <=10 sample keys."""
    monkeypatch.setattr(S, "log", logrec)
    rec: dict[str, Any] = {}
    run(rec, apply=True)
    lines = logrec.named("sweep")
    assert len(lines) == 1
    kw = lines[0][2]
    assert {"counts", "errors", "durationMs", "sampleKeys"} <= set(kw)
    assert len(kw["sampleKeys"]) <= 10


# ------------------------------------------------------------------ SweepRepo with a fake psycopg connection
class Cur:
    def __init__(self, rows: list[dict[str, Any]] | None = None, rowcount: int = 0, one: Any = None) -> None:
        self.rows = rows or []
        self.rowcount = rowcount
        self.one = one

    def fetchall(self) -> list[dict[str, Any]]:
        return self.rows

    def fetchone(self) -> Any:
        return self.one


class Tx:
    def __init__(self, conn: "FakeConn") -> None:
        self.conn = conn

    def __enter__(self) -> "Tx":
        self.conn.tx_events.append("begin")
        return self

    def __exit__(self, et, ev, tb) -> bool:
        self.conn.tx_events.append("rollback" if et else "commit")
        return False  # psycopg re-raises


class FakeConn:
    def __init__(self, *, stuck_rows=None, pending_rows=None, has_hb: bool = True, delete_rowcount: int = 1) -> None:
        self.sql: list[tuple[str, Any]] = []
        self.tx_events: list[str] = []
        self.stuck_rows = stuck_rows or []
        self.pending_rows = pending_rows or []
        self.has_hb = has_hb
        self.delete_rowcount = delete_rowcount

    def transaction(self) -> Tx:
        return Tx(self)

    def execute(self, sql: str, params: Any = None) -> Cur:
        self.sql.append((sql, params))
        if sql == Q.HEARTBEATS_TABLE_SQL:
            return Cur(one={"r": "worker_heartbeats" if self.has_hb else None})
        if sql in (Q.STUCK_SQL, Q.STUCK_SQL_NO_HB):
            return Cur(rows=self.stuck_rows)
        if sql == Q.PENDING_UPLOADS_SQL:
            return Cur(rows=self.pending_rows)
        if sql == Q.DELETE_PENDING_UPLOAD_SQL:
            return Cur(rowcount=self.delete_rowcount)
        return Cur(rows=[], rowcount=0)

    def close(self) -> None:
        pass


def test_reset_stuck_dry_run_rolls_back_and_apply_commits():
    rows = [{"id": "j1", "status": "waiting", "payload": {"generationId": "11111111-1111-4111-8111-111111111111"}},
            {"id": "j2", "status": "failed", "payload": {"generationId": "22222222-2222-4222-8222-222222222222"}}]
    c = FakeConn(stuck_rows=rows)
    out = S.SweepRepo(c, "me:1").reset_stuck(apply=False)
    assert len(out) == 2 and c.tx_events == ["begin", "rollback"]
    c2 = FakeConn(stuck_rows=rows)
    S.SweepRepo(c2, "me:1").reset_stuck(apply=True)
    assert c2.tx_events == ["begin", "commit"]
    gen_sql = [s for s, _ in c2.sql if s in (Q.REQUEUE_GENERATION_SQL, Q.FAIL_GENERATION_SQL)]
    assert gen_sql == [Q.REQUEUE_GENERATION_SQL, Q.FAIL_GENERATION_SQL]  # waiting -> requeue, failed -> fail


def test_reset_stuck_passes_me_and_uses_ceiling_sql_without_heartbeat_table():
    c = FakeConn(has_hb=False)
    S.SweepRepo(c, "host:77").reset_stuck(apply=True)
    stuck = [(s, p) for s, p in c.sql if s in (Q.STUCK_SQL, Q.STUCK_SQL_NO_HB)]
    assert stuck == [(Q.STUCK_SQL_NO_HB, {"me": "host:77"})]


def test_pending_uploads_dry_run_never_touches_storage_or_rows():
    class St:
        deleted: list[str] = []

        def delete(self, k: str) -> None:
            self.deleted.append(k)

    st = St()
    c = FakeConn(pending_rows=[{"id": "p1", "storage_key": "u/a/b.png"}])
    out = S.SweepRepo(c, "me:1").sweep_pending_uploads(st, False, [])
    assert out["found"] == 1 and out["deleted"] == 0 and st.deleted == []
    assert not any(s == Q.DELETE_PENDING_UPLOAD_SQL for s, _ in c.sql)


def test_pending_uploads_object_delete_failure_keeps_row():
    class St:
        def delete(self, k: str) -> None:
            raise RuntimeError("s3 down")

    c = FakeConn(pending_rows=[{"id": "p1", "storage_key": "u/a/b.png"}])
    out = S.SweepRepo(c, "me:1").sweep_pending_uploads(St(), True, [])
    assert out["storageErrors"] == 1 and out["deleted"] == 0
    assert not any(s == Q.DELETE_PENDING_UPLOAD_SQL for s, _ in c.sql)


def test_pending_uploads_object_deleted_before_row():
    order: list[str] = []

    class St:
        def delete(self, k: str) -> None:
            order.append("object")

    class C(FakeConn):
        def execute(self, sql: str, params: Any = None) -> Cur:
            if sql == Q.DELETE_PENDING_UPLOAD_SQL:
                order.append("row")
            return super().execute(sql, params)

    S.SweepRepo(C(pending_rows=[{"id": "p1", "storage_key": "k"}]), "me:1").sweep_pending_uploads(St(), True, [])
    assert order == ["object", "row"]


# ------------------------------------------------------------------ IdleSweeper (plan §1.4)
class Clock:
    def __init__(self, t: float = 1_000_000.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t


def recorder():
    calls: list[dict[str, Any]] = []

    def fake_run(connect: Any, storage: Any, **kw: Any) -> S.SweepResult:
        calls.append(kw)
        return S.SweepResult()

    return calls, fake_run


def test_startup_runs_db_steps_applied_without_orphans(tmp_path):
    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=Clock(), state_path=tmp_path / "s.json", run=fake)
    sw.startup()
    assert calls[0]["steps"] == S.DB_STEPS and calls[0]["apply"] is True
    assert "orphans" not in calls[0]["steps"]


def test_tick_cadence_and_timer_mode(tmp_path):
    clk = Clock()
    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=clk, wall=clk, state_path=tmp_path / "s.json", run=fake)
    sw.startup()
    clk.t += 599
    assert sw.tick() is None and len(calls) == 1
    clk.t += 1
    sw.tick()
    assert len(calls) == 2
    kw = calls[1]
    assert kw["apply"] is True and kw["orphan_mode"] == "timer" and "orphans" in kw["steps"]


def test_orphan_pass_once_per_day_survives_restart(tmp_path):
    state = tmp_path / "s.json"
    clk = Clock()
    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=clk, wall=clk, state_path=state, run=fake)
    clk.t += 600
    sw.tick()
    assert "orphans" in calls[-1]["steps"]
    # the worker restarts 1 h later: no second orphan pass within 24 h
    clk.t += 3600
    sw2 = S.IdleSweeper(lambda: None, None, me="me:1", clock=clk, wall=clk, state_path=state, run=fake)
    clk.t += 600
    sw2.tick()
    assert "orphans" not in calls[-1]["steps"]
    clk.t += 86_400
    sw2.tick()
    assert "orphans" in calls[-1]["steps"]


def test_orphan_state_written_before_the_run_so_a_crash_does_not_retry_every_10_min(tmp_path):
    state = tmp_path / "s.json"
    clk = Clock()
    seen: list[tuple[str, ...]] = []

    def boom(connect: Any, storage: Any, **kw: Any) -> S.SweepResult:
        seen.append(tuple(kw["steps"]))
        raise RuntimeError("crash in the orphan pass")

    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=clk, wall=clk, state_path=state, run=boom)
    clk.t += 600
    assert sw.tick() is None  # swallowed
    clk.t += 600
    assert sw.tick() is None
    assert "orphans" in seen[0] and "orphans" not in seen[1]
    assert json.loads(state.read_text())["lastOrphanSweep"] == pytest.approx(1_000_600.0)


def test_corrupt_state_file_means_orphans_run(tmp_path):
    state = tmp_path / "s.json"
    state.write_text("{not json", encoding="utf-8")
    clk = Clock()
    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=clk, wall=clk, state_path=state, run=fake)
    clk.t += 600
    sw.tick()
    assert "orphans" in calls[-1]["steps"]


def test_tick_swallows_errors_from_clock_and_run(tmp_path):
    def bad_clock() -> float:
        raise OSError("clock")

    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=Clock(), state_path=tmp_path / "s.json", run=fake)
    sw.clock = bad_clock
    assert sw.tick() is None


def test_wall_clock_jumping_back_does_not_stall_the_10_minute_sweep(tmp_path):
    """Plan §1.4: `.tick()` runs the DB steps every 10 min while idle. Windows can step the wall clock back
    (time sync after sleep). After a 1 h backward step, the sweep must not go quiet for 70 minutes.
    (Adapted after the fix: the cadence uses the monotonic `clock`; only `wall` steps back.)"""
    mono, wall = Clock(), Clock()
    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=mono, wall=wall, state_path=tmp_path / "s.json", run=fake)
    sw.startup()
    wall.t -= 3600  # wall clock stepped back one hour
    for _ in range(20):  # 20 more real minutes of idle ticks, one per minute
        mono.t += 60
        wall.t += 60
        sw.tick()
    assert len(calls) >= 2, "no sweep ran in 20 idle minutes after the wall clock stepped back"


def test_future_orphan_state_does_not_block_user_gone_backstop_forever(tmp_path):
    """Plan §1.3/§2.1 step 5: the daily `user_gone` timer is the guaranteed backstop for account deletion
    ("usually within 2 days"). A state file stamped in the future (clock was ahead, then corrected) must not
    suppress the orphan pass for longer than ~a day."""
    state = tmp_path / "s.json"
    clk = Clock()
    state.write_text(json.dumps({"lastOrphanSweep": clk.t + 30 * 86_400}), encoding="utf-8")
    calls, fake = recorder()
    sw = S.IdleSweeper(lambda: None, None, me="me:1", clock=clk, wall=clk, state_path=state, run=fake)
    ran_orphans = False
    for _ in range(2 * 24 * 6):  # two days of 10-minute ticks
        clk.t += 600
        sw.tick()
        ran_orphans = ran_orphans or "orphans" in calls[-1]["steps"]
    assert ran_orphans, "orphan backstop never ran in 2 days because the state file was stamped in the future"


# ------------------------------------------------------------------ CLI (plan §1.4)
@pytest.fixture
def cli(monkeypatch):
    from clipcart_local import config, storage

    seen: dict[str, Any] = {}
    monkeypatch.setattr(config.Settings, "from_env", classmethod(lambda cls, path=None, environ=None: cls(
        database_url="postgresql://x-pooler.example/db", s3_endpoint="http://s3", s3_region="r",
        s3_access_key_id="a", s3_secret_access_key="b", s3_bucket="c", worker_id="host:9")))
    monkeypatch.setattr(storage.S3Storage, "from_settings", classmethod(lambda cls, s: "STORAGE"))

    def fake_sweep(connect: Any, st: Any, **kw: Any) -> S.SweepResult:
        seen.update(kw)
        seen["storage"] = st
        r = S.SweepResult()
        if seen.get("_breaker"):
            r.breaker = True
        return r

    monkeypatch.setattr(S, "sweep", fake_sweep)
    return seen


def test_cli_default_is_dry_run_of_all_steps(cli):
    assert S.main([]) == 0
    assert cli["apply"] is False and cli["orphan_delete"] is False and cli["orphan_mode"] == "cli"
    assert tuple(cli["steps"]) == S.DB_STEPS + ("orphans",)


def test_cli_delete_without_apply_is_still_dry(cli):
    S.main(["orphans", "--delete"])
    assert cli["apply"] is False  # sweep() only deletes when apply AND orphan_delete


def test_cli_groups(cli):
    S.main(["jobs", "--apply"])
    assert tuple(cli["steps"]) == ("stuck", "overdue", "stuck_videos") and cli["apply"] is True
    S.main(["uploads"])
    assert tuple(cli["steps"]) == ("pending_uploads",)


def test_cli_prefix_outside_u_is_config_error(cli):
    assert S.main(["orphans", "--prefix", "bench/"]) == 3
    assert "steps" not in cli  # nothing ran


def test_cli_missing_settings_is_exit_3(monkeypatch, tmp_path):
    from clipcart_local import config

    def boom(cls, path=None, environ=None):
        raise SystemExit("missing settings ['DATABASE_URL']")

    monkeypatch.setattr(config.Settings, "from_env", classmethod(boom))
    assert S.main(["--env-file", str(tmp_path / "none.env")]) == 3


def test_cli_breaker_exit_code_passthrough(cli, monkeypatch):
    cli["_breaker"] = True
    assert S.main(["orphans", "--apply", "--delete"]) == 2


def test_cli_entrypoint_is_registered():
    text = (Path(__file__).resolve().parents[4] / "ai_worker" / "local_gpu" / "pyproject.toml").read_text(encoding="utf-8")
    assert 'clipcart-local-sweep = "clipcart_local.sweeper:entrypoint"' in text


def test_sweeper_module_imports_no_torch():
    """Plan §1.1: sweep.ps1 runs the sweeper and loads no torch."""
    import subprocess
    import sys

    code = ("import sys; sys.path[:0] = %r; import clipcart_local.sweeper; "
            "print('torch' in sys.modules)") % ([p for p in sys.path if "local_gpu" in p or "core" in p],)
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-500:]
    assert out.stdout.strip().splitlines()[-1] == "False"
