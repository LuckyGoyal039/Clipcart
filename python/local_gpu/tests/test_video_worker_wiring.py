"""worker.main() wiring for generate_video: the engine check before the GPU rule, dropping video from the
default types when the check fails, the video-only process (no torch, no CUDA, no GPU lock, no face models)."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from test_worker_main_wiring import faked  # noqa: F401  (fixture)

from clipcart_local import worker as W

REAL_LOAD_VIDEO_ENGINE = W.load_video_engine


class CpuEngine:
    name, version, needs_gpu = "fake", "1", False

    def load(self) -> None:
        return None


class GpuEngine(CpuEngine):
    needs_gpu = True


def test_gpu_rule():
    assert W.needs_gpu(("generate",)) is True
    assert W.needs_gpu(("generate_video",), CpuEngine()) is False
    assert W.needs_gpu(("generate_video",), GpuEngine()) is True
    assert W.needs_gpu(("analyze_photos", "generate_video"), CpuEngine()) is False
    assert W.needs_gpu(("analyze_photos",), GpuEngine()) is False


def test_video_only_cpu_engine_takes_no_gpu_lock_and_still_sweeps(faked, monkeypatch):  # noqa: F811
    monkeypatch.setattr(W, "load_face_models", lambda: pytest.fail("a video-only worker loads no face models"))
    assert W.main(["--types", "generate_video"]) == 0
    assert faked.job_types == ("generate_video",)
    assert "wait_for_gpu" not in faked.events and "load_models" not in faked.events
    assert "sweep_startup" in faked.events and "run_loop" in faked.events


def test_video_only_gpu_engine_waits_for_the_gpu(faked, monkeypatch):  # noqa: F811
    monkeypatch.setattr(W, "load_video_engine", lambda override, settings=None: (GpuEngine(), None))
    import torch

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    assert W.main(["--types", "generate_video"]) == 0
    assert "wait_for_gpu" in faked.events and "load_models" not in faked.events


def test_default_types_drop_video_when_the_engine_check_fails(faked, monkeypatch, capsys):  # noqa: F811
    monkeypatch.setattr(W, "load_video_engine", REAL_LOAD_VIDEO_ENGINE)
    monkeypatch.setenv("CLIPCART_FFMPEG", str(Path(os.environ["LOCALAPPDATA"]) / "no-ffmpeg.exe"))
    assert W.main([]) == 0
    # images keep running (talking stays: its engines are faked as ready here; test_talking_worker_wiring checks
    # that a missing ffmpeg drops it too)
    assert faked.job_types == ("generate", "analyze_photos", "generate_talking")
    assert faked.repo_kw["types"] == ("generate", "analyze_photos", "generate_talking")
    err = capsys.readouterr().err
    assert "video_disabled" in err and "ffmpeg_missing" in err


def test_explicit_video_type_with_a_failing_engine_is_a_config_error(faked, monkeypatch):  # noqa: F811
    monkeypatch.setattr(W, "load_video_engine", REAL_LOAD_VIDEO_ENGINE)
    monkeypatch.setenv("CLIPCART_FFMPEG", str(Path(os.environ["LOCALAPPDATA"]) / "no-ffmpeg.exe"))
    assert W.main(["--types", "generate_video"]) == W.EXIT_CONFIG
    assert W.main(["--types", "generate,generate_video"]) == W.EXIT_CONFIG


def test_unknown_engine_name(faked, monkeypatch):  # noqa: F811
    monkeypatch.setattr(W, "load_video_engine", REAL_LOAD_VIDEO_ENGINE)
    assert W.main(["--types", "generate_video", "--video-engine", "nope"]) == W.EXIT_CONFIG
    assert W.main(["--video-engine", "nope"]) == 0
    assert faked.job_types == ("generate", "analyze_photos", "generate_talking")


def test_load_video_engine_reads_the_settings_value(monkeypatch):
    class S:
        video_engine = "nope"
        ffmpeg = None
        ffprobe = None

    engine, reason = W.load_video_engine(None, S())
    assert engine is None and reason.startswith("unknown_engine")
    engine, reason = W.load_video_engine("nope", None)
    assert engine is None


@pytest.mark.ffmpeg
def test_video_worker_publishes_its_engine_capabilities(faked, monkeypatch):  # noqa: F811
    from clipcart_core.video import api

    monkeypatch.setattr(W, "load_video_engine", REAL_LOAD_VIDEO_ENGINE)
    monkeypatch.delenv("CLIPCART_VIDEO_ENGINE", raising=False)
    assert W.main(["--types", "generate_video"]) == 0
    ve = faked.hb_info["videoEngine"]
    assert ve == {"engine": "kenburns@2", **api.FULL_CAPABILITIES.to_json()}  # this laptop's ffmpeg has every filter
    assert "offload" not in faked.hb_info  # a CPU-only video worker has no offload mode


def test_heartbeat_info_shapes():
    from clipcart_core.video import api

    class Args:
        offload = "group"

    class Legacy(CpuEngine):  # a pre-V3 engine: no capabilities attribute
        pass

    assert W.heartbeat_info(Args(), True, None) == {"offload": "group"}  # --types generate: no videoEngine
    info = W.heartbeat_info(Args(), False, Legacy())
    assert info == {"videoEngine": {"engine": "fake@1", **api.LEGACY_CAPABILITIES.to_json()}}
    assert info["videoEngine"]["cameras"] == list(api.MOTIONS) and info["videoEngine"]["endFrame"] is False


def test_image_only_worker_publishes_no_video_engine(faked):  # noqa: F811
    assert W.main(["--types", "generate"]) == 0
    assert "videoEngine" not in faked.hb_info and faked.hb_info.get("offload")


def test_startup_purges_old_video_tmp(faked):  # noqa: F811
    root = Path(os.environ["LOCALAPPDATA"]) / "clipcart" / "video-tmp"
    old = root / "v-crashed"
    old.mkdir(parents=True)
    past = time.time() - 3 * 86400
    os.utime(old, (past, past))
    assert W.main(["--types", "generate_video"]) == 0
    assert not old.exists()


def test_cli_flags_reach_the_runtime(faked, monkeypatch):  # noqa: F811
    seen = {}
    monkeypatch.setattr(W, "run_loop", lambda rt, stop, **kw: seen.setdefault("rt", rt) and 0)
    assert W.main(["--types", "generate_video", "--video-deadline-seconds", "42"]) == 0
    assert seen["rt"].video_deadline_s == 42.0 and seen["rt"].video_engine is not None
    assert seen["rt"].engine is None and seen["rt"].faces is None


VIDEO_ONLY_SCRIPT = r"""
import sys
from clipcart_local import config, db, storage, worker as W
config.Settings.from_env = classmethod(lambda cls, path=None, environ=None: cls(
    database_url="postgresql://x", s3_endpoint="http://s3", s3_region="r", s3_access_key_id="a",
    s3_secret_access_key="b", s3_bucket="c", worker_id="host:1"))
db.connect = lambda url, schema=None: object()
class Repo:
    def __init__(self, *a, **k):
        self.conn = type("C", (), {"close": lambda self: None})()
    def missing_tables(self): return []
    def reset_stale(self, *a): return []
db.PgRepo = Repo
storage.S3Storage.from_settings = classmethod(lambda cls, s: object())
class Hb:
    def __init__(self, *a, **k): self.disabled = False
    def start(self): return self
    def set(self, *a, **k): pass
    def stop(self): pass
W.Heartbeat = Hb
class NoLock:
    def __init__(self, *a, **k): pass
    def acquire(self): raise SystemExit("the GPU lock must not be taken")
    def release(self): pass
W.GpuLock = NoLock
W.wait_for_gpu = lambda *a, **k: (_ for _ in ()).throw(SystemExit("wait_for_gpu called"))
W.load_models = lambda *a: (_ for _ in ()).throw(SystemExit("load_models called"))
W.load_face_models = lambda *a: (_ for _ in ()).throw(SystemExit("load_face_models called"))
W.run_loop = lambda rt, stop, **kw: 0
W.StopFlag.install = lambda self: None
code = W.main(["--types", "generate_video", "--sweep-every-minutes", "0"])
assert code == 0, code
heavy = [m for m in ("torch", "diffusers", "insightface", "onnxruntime") if m in sys.modules]
assert not heavy, heavy
print("ok")
"""


@pytest.mark.ffmpeg
def test_video_only_process_never_imports_torch(tmp_path):
    env = {**os.environ, "LOCALAPPDATA": str(tmp_path), "PYTHONIOENCODING": "utf-8"}
    env.pop("CLIPCART_VIDEO_ENGINE", None)
    r = subprocess.run([sys.executable, "-c", VIDEO_ONLY_SCRIPT], capture_output=True, text=True, timeout=120,
                       env=env, check=False)
    assert r.returncode == 0 and r.stdout.strip().endswith("ok"), (r.stdout[-1000:], r.stderr[-3000:])
