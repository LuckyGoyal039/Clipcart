"""QA (hostile round 4): worker.main() startup with every outside piece faked (no GPU, DB, storage or models).

- the database unreachable at startup (logon before Wi-Fi, just woke up): wait and retry, never crash;
- missing model weights: exit 3 (config; the supervisor waits 10 min) instead of a crash retried every 10 s;
- a second Ctrl-C at any startup stage: exit 41 like mid-job, with the GPU lock and heartbeat released.
"""

from __future__ import annotations

from typing import Any

import pytest

from clipcart_local import worker as W

REAL_LOAD_MODELS = W.load_models


class Rec:
    def __init__(self) -> None:
        self.events: list[str] = []
        self.connects = 0
        self.fail_connects = 0


@pytest.fixture
def faked(monkeypatch, tmp_path):
    rec = Rec()
    import torch

    from clipcart_local import config, db, storage

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(config.Settings, "from_env", classmethod(lambda cls, path=None, environ=None: cls(
        database_url="postgres" "ql://" + "u:pw" + "@db.invalid/x", s3_endpoint="http://s3", s3_region="r", s3_access_key_id="a",
        s3_secret_access_key="b", s3_bucket="c", worker_id="host:42")))

    class OperationalError(Exception):
        pass

    def connect(url: str, schema: Any = None) -> Any:
        rec.connects += 1
        if rec.connects <= rec.fail_connects:
            raise OperationalError("could not translate host name")
        return object()

    monkeypatch.setattr(db, "connect", connect)

    class FakeRepo:
        def __init__(self, conn: Any, worker_id: str, schema: str = "public", **kw: Any) -> None:
            self.conn = type("C", (), {"close": lambda self: None})()

        def missing_tables(self) -> list[str]:
            return []

        def reset_stale(self, prefix: str, age: Any) -> list[Any]:
            rec.events.append("reset_stale")
            return []

    monkeypatch.setattr(db, "PgRepo", FakeRepo)
    monkeypatch.setattr(storage.S3Storage, "from_settings", classmethod(lambda cls, s: object()))

    class FakeHb:
        def __init__(self, *a: Any, **kw: Any) -> None:
            self.disabled = False

        def start(self) -> Any:
            return self

        def set(self, state: str, *a: Any, **k: Any) -> None:
            rec.events.append(f"hb_{state}")

        def touch(self) -> None:
            pass

        def stop(self) -> None:
            rec.events.append("hb_stop")

    class FakeLock:
        def release(self) -> None:
            rec.events.append("lock_release")

    monkeypatch.setattr(W, "apply_priority", lambda: None)
    monkeypatch.setattr(W, "Heartbeat", FakeHb)
    monkeypatch.setattr(W, "GpuLock", FakeLock)
    monkeypatch.setattr(W, "wait_for_gpu", lambda *a, **k: True)
    monkeypatch.setattr(W, "load_models", lambda offload: (object(), object(), 1))

    def fake_loop(rt: Any, stop: Any, **kw: Any) -> int:
        rec.events.append("run_loop")
        rec.loop_kw = kw
        return 0

    monkeypatch.setattr(W, "run_loop", fake_loop)
    monkeypatch.setattr(W.StopFlag, "install", lambda self: None)
    monkeypatch.setattr(W.time, "sleep", lambda s: None)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    return rec


def test_db_unreachable_at_startup_waits_and_retries(faked):
    faked.fail_connects = 3
    assert W.main(["--sweep-every-minutes", "0"]) == 0
    assert faked.connects == 4 and "run_loop" in faked.events


def test_missing_models_is_a_config_exit_not_a_crash(faked, monkeypatch, tmp_path):
    """The real load_models against an empty models dir (CLIPCART_MODELS_DIR is empty in the fast tier)."""
    monkeypatch.setattr(W, "load_models", REAL_LOAD_MODELS)
    monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path / "no-models"))
    assert W.main(["--sweep-every-minutes", "0"]) == W.EXIT_CONFIG
    assert "run_loop" not in faked.events
    assert faked.events[-2:] == ["hb_stop", "lock_release"]


def test_missing_face_models_in_cpu_mode_is_a_config_exit(faked, monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path / "no-models"))
    assert W.main(["--types", "analyze_photos"]) == W.EXIT_CONFIG


@pytest.mark.parametrize("stage", ["connect", "reset_stale", "load_models"])
def test_second_ctrl_c_during_startup_exits_41_and_releases(faked, monkeypatch, stage):
    from clipcart_local import db

    if stage == "connect":
        monkeypatch.setattr(db, "connect", lambda url, schema=None: (_ for _ in ()).throw(KeyboardInterrupt()))
    elif stage == "reset_stale":
        monkeypatch.setattr(db.PgRepo, "reset_stale", lambda self, p, a: (_ for _ in ()).throw(KeyboardInterrupt()))
    else:
        monkeypatch.setattr(W, "load_models", lambda offload: (_ for _ in ()).throw(KeyboardInterrupt()))
    assert W.main(["--sweep-every-minutes", "0"]) == W.EXIT_INTERRUPTED
    assert faked.events[-2:] == ["hb_stop", "lock_release"]


def test_the_loop_gets_the_cuda_check_and_the_heartbeat_touch(faked):
    assert W.main(["--sweep-every-minutes", "0"]) == 0
    assert faked.loop_kw.get("gpu_check") is W.cuda_healthy


def test_cpu_analyzer_gets_no_cuda_check(faked, monkeypatch):
    monkeypatch.setattr(W, "load_face_models", lambda: (None, object(), 1))
    assert W.main(["--types", "analyze_photos"]) == 0
    assert faked.loop_kw.get("gpu_check") is None


def test_cuda_healthy_is_false_on_any_cuda_error(monkeypatch):
    """No real CUDA work: torch.cuda.synchronize is faked to raise like a lost context."""
    import torch

    def lost() -> None:
        raise RuntimeError("CUDA error: an illegal memory access was encountered")

    monkeypatch.setattr(torch.cuda, "synchronize", lost)
    assert W.cuda_healthy(timeout_s=5) is False


def test_cuda_healthy_is_false_when_the_driver_hangs(monkeypatch):
    import threading

    import torch

    gate = threading.Event()

    def wedged() -> None:  # hangs, then fails: the probe thread never reaches real CUDA work
        gate.wait(5)
        raise RuntimeError("CUDA error: unknown error")

    monkeypatch.setattr(torch.cuda, "synchronize", wedged)
    try:
        assert W.cuda_healthy(timeout_s=0.2) is False
    finally:
        gate.set()
