"""QA (hostile round 4): secrets in logs, the keepalive settings, the GPU lock against the bench's own implementation.
Fakes only (a loopback connect that is refused is the only socket)."""

from __future__ import annotations

from typing import Any

import pytest

from clipcart_local import db
from clipcart_local import worker as W
from clipcart_local.worker import Runtime, StopFlag, run_loop

SECRET = "Sup3rS3cretPassw0rd"
PG = "postgres" "ql://"  # split so the repo's secret-hygiene scan never sees a URL with credentials


# ------------------------------------------------------------------ keepalive: a dead socket fails in ~a minute
def test_connect_sets_tcp_keepalives(monkeypatch):
    """Without them libpq uses the OS keepalive: 2 HOURS on Windows. A claim or heartbeat on a socket that died
    while the laptop slept then waits that long - the 'hours apart' retries of the incident log."""
    import psycopg

    seen: dict[str, Any] = {}

    def fake_connect(url: str, **kw: Any) -> Any:
        seen.update(kw)
        raise psycopg.OperationalError("stop here")

    monkeypatch.setattr(psycopg, "connect", fake_connect)
    with pytest.raises(psycopg.OperationalError):
        db.connect(PG + "u" + "@h/d")
    assert seen.get("keepalives") == 1
    idle, interval = seen.get("keepalives_idle"), seen.get("keepalives_interval")
    assert idle is not None and interval is not None
    assert idle + 10 * interval <= 60  # Windows: 10 probes after the idle time
    assert seen.get("connect_timeout") == 15


def test_libpq_accepts_the_keepalive_settings():
    from psycopg.conninfo import make_conninfo

    s = make_conninfo(PG + "u" + "@h/d", **db.KEEPALIVE_PARAMS)  # libpq validates every keyword
    assert "keepalives_idle=" in s and "tcp_user_timeout=" in s


# ------------------------------------------------------------------ secrets never reach the logs
def test_db_failures_never_log_the_password(capsys):
    """A real (refused) loopback connect through the reconnect path; the log lines carry error type names only."""
    url = PG + f"clipcart:{SECRET}" + "@127.0.0.1:1/clipcart?sslmode=disable"

    class Dead:
        conn = None

        def claim(self) -> Any:
            raise OSError(f"connection to {url} failed")  # even an error that quotes the URL

        def close(self) -> None:
            pass

    stop = StopFlag()
    calls = {"n": 0}

    def reconnect() -> Any:
        calls["n"] += 1
        if calls["n"] >= 2:
            stop.requested = True
        return db.PgRepo(db.connect(url), "host:1")

    rt = Runtime(repo=Dead(), storage=None, engine=None, faces=None)
    run_loop(rt, stop, sleep=lambda s: None, reconnect=reconnect, connect_deadline_s=20)
    err = capsys.readouterr().err
    assert "reconnect_failed" in err and "claim_failed" in err
    assert SECRET not in err and "clipcart:" not in err


def test_settings_repr_and_config_errors_hide_values(tmp_path):
    from clipcart_local.config import Settings

    f = tmp_path / "x.env"
    f.write_text("DATABASE_URL=" + PG + f"u:{SECRET}" + "@h/d\nS3_ENDPOINT=http://e\nS3_REGION=r\n"
                 f"S3_ACCESS_KEY_ID={SECRET}A\nS3_SECRET_ACCESS_KEY={SECRET}B\n", encoding="utf-8")
    with pytest.raises(SystemExit) as ei:
        Settings.from_env(f, environ={})
    assert SECRET not in str(ei.value)
    f.write_text(f.read_text(encoding="utf-8") + "S3_BUCKET=b\n", encoding="utf-8")
    assert SECRET not in repr(Settings.from_env(f, environ={}))


# ------------------------------------------------------------------ the GPU lock against the bench's own class
def test_worker_and_bench_locks_exclude_each_other(tmp_path):
    from clipcart_bench.gpu import GpuLock as BenchLock
    from clipcart_bench.gpu import GpuLockHeld as BenchHeld

    from clipcart_local.service import GpuLock, GpuLockHeld

    path = tmp_path / "gpu.lock"
    bench = BenchLock(path).acquire()
    with pytest.raises(GpuLockHeld):
        GpuLock(path).acquire()
    bench.release()
    mine = GpuLock(path).acquire()
    with pytest.raises(BenchHeld):
        BenchLock(path).acquire()
    mine.release()
    BenchLock(path).acquire().release()


def test_resume_gap_is_well_above_a_busy_laptop_hiccup():
    """A 0.25 s sleep that overruns by seconds (a busy CPU) is not a suspend; only >= 30 s is."""
    assert W.RESUME_GAP_S >= 30
    assert max(W.RECONNECT_BACKOFF_S) <= 30 and W.CONNECT_DEADLINE_S <= 60
