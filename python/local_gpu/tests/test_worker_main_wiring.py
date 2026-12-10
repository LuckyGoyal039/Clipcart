"""worker.main() wiring with every outside piece faked (no GPU, DB, storage or models): the startup order, the hooks
passed to the loop, and that the heartbeat and the GPU lock are always released."""

from __future__ import annotations

from typing import Any

import pytest

from clipcart_local import worker as W


class Rec:
    def __init__(self) -> None:
        self.events: list[str] = []


@pytest.fixture
def faked(monkeypatch, tmp_path):
    rec = Rec()
    import torch

    from clipcart_local import config, db, storage

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(config.Settings, "from_env", classmethod(lambda cls, path=None, environ=None: cls(
        database_url="postgresql://x", s3_endpoint="http://s3", s3_region="r", s3_access_key_id="a",
        s3_secret_access_key="b", s3_bucket="c", worker_id="host:42")))
    monkeypatch.setattr(db, "connect", lambda url, schema=None: object())

    class FakeRepo:
        def __init__(self, conn: Any, worker_id: str, schema: str = "public", only_job: Any = None, **kw: Any) -> None:
            rec.repo_kw = kw
            self.conn = type("C", (), {"close": lambda self: None})()

        def missing_tables(self) -> list[str]:
            return []

        def reset_stale(self, prefix: str, age: Any) -> list[Any]:
            rec.events.append("reset_stale")
            return []

    monkeypatch.setattr(db, "PgRepo", FakeRepo)
    monkeypatch.setattr(storage.S3Storage, "from_settings", classmethod(lambda cls, s: object()))

    class FakeHb:
        def __init__(self, connect: Any, worker_id: str, host: str, job_types: Any, **kw: Any) -> None:
            assert worker_id == "host:42"
            rec.job_types = tuple(job_types)
            rec.hb_info = kw.get("info")
            self.disabled = False

        def start(self) -> FakeHb:
            rec.events.append(f"hb_start(disabled={self.disabled})")
            return self

        def set(self, state: str, *a: Any, **k: Any) -> None:
            rec.events.append(f"hb_{state}")

        def stop(self) -> None:
            rec.events.append("hb_stop")

    class FakeLock:
        def release(self) -> None:
            rec.events.append("lock_release")

    class FakeSweeper:
        def __init__(self, connect: Any, storage: Any, *, me: str, every_s: float, state_path: Any) -> None:
            assert me == "host:42" and every_s == 600

        def startup(self) -> None:
            rec.events.append("sweep_startup")

    def fake_wait(lock: Any, hb: Any, stop: Any, stop_file: Any) -> bool:
        rec.events.append("wait_for_gpu")
        return True

    def fake_load(offload: str) -> tuple[Any, Any, int]:
        rec.events.append("load_models")
        return object(), object(), 1

    def fake_loop(rt: Any, stop: Any, **kw: Any) -> int:
        hooks = kw["hooks"]
        rec.events.append("run_loop" + ("" if hooks.sweeper is not None else "(no sweeper)"))
        assert hooks.hb is not None and str(hooks.stop_file).endswith("worker.stop")
        return 0

    monkeypatch.setattr(W, "apply_priority", lambda: rec.events.append("priority"))
    monkeypatch.setattr(W, "Heartbeat", FakeHb)
    monkeypatch.setattr(W, "GpuLock", FakeLock)
    monkeypatch.setattr(W, "wait_for_gpu", fake_wait)
    monkeypatch.setattr(W, "IdleSweeper", FakeSweeper)
    monkeypatch.setattr(W, "load_models", fake_load)
    monkeypatch.setattr(W, "run_loop", fake_loop)

    class FakeVideoEngine:  # a CPU engine whose check passed (the real ffmpeg check is in test_video_worker_wiring)
        name, version, needs_gpu = "fake", "1", False

        def load(self) -> None:
            rec.events.append("video_load")

    monkeypatch.setattr(W, "load_video_engine", lambda override, settings=None: (FakeVideoEngine(), None))

    class FakeTalker(FakeVideoEngine):  # CPU talking engines whose checks passed (real checks: test_talking_worker_wiring)
        def load(self) -> None:
            rec.events.append("talking_load")

    from clipcart_local import talking_engines

    monkeypatch.setattr(talking_engines, "load_talking_engines",
                        lambda tts=None, talk=None, settings=None: (FakeVideoEngine(), FakeTalker(), None))
    monkeypatch.setattr(W.StopFlag, "install", lambda self: None)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    return rec


def test_startup_order(faked):
    assert W.main([]) == 0
    all_four = ("generate", "analyze_photos", "generate_video", "generate_talking")
    assert faked.job_types == all_four  # the default worker runs every type
    assert faked.repo_kw["types"] == all_four
    assert faked.events == [
        "priority", "hb_start(disabled=False)", "wait_for_gpu", "hb_starting", "reset_stale", "sweep_startup",
        "load_models", "video_load", "talking_load", "run_loop", "hb_stop", "lock_release",
    ]


def test_one_job_test_run_has_no_heartbeat_and_no_sweeper(faked):
    assert W.main(["--job-id", "00000000-0000-4000-8000-000000000000", "--sweep-every-minutes", "10"]) == 0
    assert "hb_start(disabled=True)" in faked.events and "sweep_startup" not in faked.events
    assert "run_loop(no sweeper)" in faked.events


def test_no_gpu_lock_flag_skips_the_wait(faked):
    assert W.main(["--no-gpu-lock", "--sweep-every-minutes", "0"]) == 0
    assert "wait_for_gpu" not in faked.events and "sweep_startup" not in faked.events
    assert faked.events[-2:] == ["hb_stop", "lock_release"]


def test_lock_and_heartbeat_are_released_when_startup_fails(faked, monkeypatch):
    def boom(offload: str) -> Any:
        raise RuntimeError("models broken")

    monkeypatch.setattr(W, "load_models", boom)
    with pytest.raises(RuntimeError):
        W.main([])
    assert faked.events[-2:] == ["hb_stop", "lock_release"]


def test_cpu_only_analyzer_takes_no_gpu_lock_and_never_sweeps(faked, monkeypatch):
    monkeypatch.setattr(W, "load_face_models", lambda: (None, object(), 1))
    assert W.main(["--types", "analyze_photos"]) == 0
    assert faked.job_types == ("analyze_photos",)  # its heartbeat never counts as an online GPU worker
    assert "wait_for_gpu" not in faked.events and "sweep_startup" not in faked.events
    assert "run_loop(no sweeper)" in faked.events


def test_test_users_only_run_writes_no_heartbeat(faked):
    assert W.main(["--user-email-like", "e2e-%@test.clipcart.local"]) == 0
    assert "hb_start(disabled=True)" in faked.events and "sweep_startup" not in faked.events
