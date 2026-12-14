"""clipcart_local.ops (status / requeue-modal) on a scripted fake connection: no DB, no network."""

from __future__ import annotations

import io
from contextlib import contextmanager
from datetime import datetime, timezone

import pytest

from clipcart_local import ops

T0 = datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc)


class Cur:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return list(self.rows)


class FakeConn:
    def __init__(self, jobs=None):
        self.jobs = jobs or []
        self.log: list[dict] = []
        self.depth = 0
        self.events: list[str] = []
        self.closed = False

    def execute(self, sql, params=None):
        self.log.append({"sql": sql, "params": params, "depth": self.depth})
        if sql is ops.STATUS_SQL:
            return Cur([{"waiting": 2, "waiting_backoff": 1, "running_laptop": 1, "running_modal": 3, "overdue": 0}])
        if sql is ops.SPENT_TODAY_SQL:
            return Cur([{"usd": "0.123456"}])
        if sql is ops.LIST_MODAL_RUNNING_SQL:
            return Cur([dict(j) for j in self.jobs])
        if sql is ops.REQUEUE_JOBS_SQL:
            out = []
            for j in self.jobs:  # release semantics: attempt given back, never failed
                out.append({**j, "attempts": max(0, j["attempts"] - 1)})
            return Cur(out)
        return Cur([])

    @contextmanager
    def transaction(self):
        self.depth += 1
        self.events.append("begin")
        try:
            yield
        except BaseException:
            self.events.append("rollback")
            raise
        else:
            self.events.append("commit")
        finally:
            self.depth -= 1

    def close(self):
        self.closed = True


def _jobs():
    return [
        {"job_id": "j1", "generation_id": "g1", "locked_by": "modal:ta-1:7", "locked_at": T0, "attempts": 1},
        {"job_id": "j2", "generation_id": "g2", "locked_by": "modal:ta-1:7", "locked_at": T0, "attempts": 3},
    ]


def run(argv, conn):
    out = io.StringIO()
    code = ops.main(argv, connect=lambda _env: conn, out=out)
    return code, out.getvalue()


def test_status_prints_counts_and_spend():
    conn = FakeConn()
    code, out = run(["status"], conn)
    assert code == 0 and conn.closed
    assert "waiting: 2" in out and "waiting-backoff: 1" in out and "running-laptop: 1" in out
    assert "running-modal: 3" in out and "overdue: 0" in out and "spent-today-usd: 0.123456" in out
    assert conn.log[0]["params"] == {"modal": "modal:%"}
    assert "type = 'generate'" in ops.STATUS_SQL


@pytest.mark.parametrize("argv", [["requeue-modal"], ["requeue-modal", "--dry-run"]])
def test_requeue_without_confirm_only_selects_and_prints_the_rows(argv):
    conn = FakeConn(_jobs())
    code, out = run(argv, conn)
    assert code == 0
    assert [e["sql"] for e in conn.log] == [ops.LIST_MODAL_RUNNING_SQL]  # one SELECT, nothing else
    assert conn.events == []
    assert "dry run: 2 generate job(s)" in out
    assert "job_id=j1  generation_id=g1  locked_by=modal:ta-1:7" in out and "attempts=3" in out
    assert "--confirm-app-stopped" in out


def test_requeue_confirm_runs_release_semantics_in_one_transaction():
    conn = FakeConn(_jobs())
    code, out = run(["requeue-modal", "--confirm-app-stopped"], conn)
    assert code == 0 and conn.events == ["begin", "commit"]
    upd = [e for e in conn.log if e["sql"] is ops.REQUEUE_JOBS_SQL][0]
    gens = [e for e in conn.log if e["sql"] is ops.REQUEUE_GENERATION_SQL]
    assert upd["depth"] == 1 and all(g["depth"] == 1 for g in gens)
    assert upd["params"] == {"modal": "modal:%"}
    assert [g["params"]["gid"] for g in gens] == ["g1", "g2"]
    sql = ops.REQUEUE_JOBS_SQL
    assert "status = 'waiting'" in sql and "run_after = now()" in sql and "GREATEST(0, j.attempts - 1)" in sql
    assert "'failed'" not in sql and "status = 'running' AND type = 'generate'" in sql
    assert "status = 'running'" in ops.REQUEUE_GENERATION_SQL and "status = 'queued'" in ops.REQUEUE_GENERATION_SQL
    # the out-of-attempts job (attempts=3) is released to waiting with attempts=2, never failed
    assert "job_id=j2" in out and "attempts=2" in out and "requeued 2 job(s)" in out


def test_like_pattern_escapes_wildcards(monkeypatch):
    assert ops.modal_like() == "modal:%"
    monkeypatch.setattr(ops, "MODAL_PREFIX", "mo_dal%:")
    assert ops.modal_like() == r"mo\_dal\%:%"


def test_both_flags_together_exit_2():
    with pytest.raises(SystemExit) as ei:
        ops.main(["requeue-modal", "--dry-run", "--confirm-app-stopped"], connect=lambda _e: FakeConn(), out=io.StringIO())
    assert ei.value.code == 2


def test_config_error_exits_3(capsys):
    def bad(_env):
        raise SystemExit("missing settings ['DATABASE_URL'] (env file: x)")

    assert ops.main(["status"], connect=bad, out=io.StringIO()) == ops.EXIT_CONFIG
    assert "missing settings" in capsys.readouterr().err
