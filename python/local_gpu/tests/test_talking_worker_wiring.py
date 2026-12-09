"""worker.main() wiring for generate_talking: the engine checks before the GPU rule, dropping talking from the default
types when a check fails, exit 3 when it was asked for explicitly, the schema check (schema_too_old), the
talking-only process (no torch, no CUDA, no GPU lock) and its tmp purge. Every test forces the tones voice."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from test_worker_main_wiring import faked  # noqa: F401  (fixture)

from clipcart_local import talking_engines
from clipcart_local import worker as W

REAL_LOAD_TALKING = talking_engines.load_talking_engines
REAL_LOAD_VIDEO_ENGINE = W.load_video_engine


@pytest.fixture(autouse=True)
def _tones(monkeypatch):
    monkeypatch.setenv("CLIPCART_TTS_ENGINE", "tones")
    monkeypatch.delenv("CLIPCART_TALKING_ENGINE", raising=False)


def _real(monkeypatch):
    monkeypatch.setattr(talking_engines, "load_talking_engines", REAL_LOAD_TALKING)


def test_job_types_handlers_and_defaults():
    from clipcart_local import db, talking_job, video_job

    assert "generate_talking" in db.JOB_TYPES and "generate_talking" in W.DEFAULT_TYPES
    assert W.HANDLERS["generate_talking"] is talking_job.process_talking
    assert W.FAILERS["generate_talking"] is video_job.fail
    assert W.parse_types("generate_talking") == ("generate_talking",)


def test_gpu_rule():
    cpu, gpu = SimpleNamespace(needs_gpu=False), SimpleNamespace(needs_gpu=True)
    assert W.needs_gpu(("generate_talking",), None, cpu, cpu) is False
    assert W.needs_gpu(("generate_talking",), None, gpu, cpu) is True
    assert W.needs_gpu(("generate_talking",), None, cpu, gpu) is True
    assert W.needs_gpu(("generate_video",), cpu, gpu, gpu) is False  # talking engines count only for talking


@pytest.mark.ffmpeg
def test_talking_only_worker_with_the_placeholders(faked, monkeypatch):  # noqa: F811
    _real(monkeypatch)
    seen = {}
    monkeypatch.setattr(W, "run_loop", lambda rt, stop, **kw: seen.setdefault("rt", rt) and 0)
    monkeypatch.setattr(W, "load_face_models", lambda: pytest.fail("a talking-only worker loads no face models"))
    assert W.main(["--types", "generate_talking", "--video-deadline-seconds", "42"]) == 0
    assert faked.job_types == ("generate_talking",)
    assert "wait_for_gpu" not in faked.events and "load_models" not in faked.events
    rt = seen["rt"]
    assert rt.tts_engine.name == "tones" and rt.talking_engine.name == "audiopulse"
    assert rt.video_engine is None and rt.video_deadline_s == 42.0


@pytest.mark.ffmpeg
def test_flags_pick_the_engines(faked, monkeypatch):  # noqa: F811
    _real(monkeypatch)
    seen = {}
    monkeypatch.setattr(W, "run_loop", lambda rt, stop, **kw: seen.setdefault("rt", rt) and 0)
    monkeypatch.setenv("CLIPCART_TTS_ENGINE", "nope")
    assert W.main(["--types", "generate_talking", "--tts-engine", "tones", "--talking-engine", "audiopulse"]) == 0
    assert seen["rt"].tts_engine.name == "tones"


def test_explicit_talking_type_with_a_failing_engine_is_a_config_error(faked, monkeypatch, capsys):  # noqa: F811
    _real(monkeypatch)
    assert W.main(["--types", "generate_talking", "--tts-engine", "nope"]) == W.EXIT_CONFIG
    assert "talking_engine_unavailable" in capsys.readouterr().err
    assert "run_loop" not in " ".join(faked.events)


def test_default_types_drop_only_talking_when_its_check_fails(faked, monkeypatch, capsys):  # noqa: F811
    _real(monkeypatch)
    monkeypatch.setenv("CLIPCART_TTS_ENGINE", "nope")
    assert W.main([]) == 0
    assert faked.job_types == ("generate", "analyze_photos", "generate_video")
    err = capsys.readouterr().err
    assert "talking_disabled" in err and "unknown_engine" in err


def test_the_modal_engines_are_opt_in(faked, monkeypatch, capsys):  # noqa: F811
    # Without CLIPCART_REAL_MODELS=1 the paid cloud engines fail their check (no network call is made).
    _real(monkeypatch)
    monkeypatch.delenv("CLIPCART_REAL_MODELS", raising=False)
    assert W.main(["--types", "generate_talking", "--tts-engine", "kokoro_modal"]) == W.EXIT_CONFIG
    assert "real_models_disabled" in capsys.readouterr().err
    assert W.main(["--types", "generate_talking", "--talking-engine", "ditto_modal"]) == W.EXIT_CONFIG


def test_ffmpeg_missing_drops_both_video_types_and_images_keep_running(faked, monkeypatch, capsys):  # noqa: F811
    _real(monkeypatch)
    monkeypatch.setattr(W, "load_video_engine", REAL_LOAD_VIDEO_ENGINE)
    monkeypatch.setenv("CLIPCART_FFMPEG", str(Path(os.environ["LOCALAPPDATA"]) / "no-ffmpeg.exe"))
    assert W.main([]) == 0
    assert faked.job_types == ("generate", "analyze_photos")
    err = capsys.readouterr().err
    assert "video_disabled" in err and "talking_disabled" in err


@pytest.mark.parametrize("argv", [["--types", "generate_talking"], ["--types", "generate_video"], []])
def test_a_db_without_the_talking_columns_stops_the_worker_before_any_claim(faked, monkeypatch, argv, capsys):  # noqa: F811
    from clipcart_local import db

    real_repo = db.PgRepo

    class OldDbRepo(real_repo):  # the faked repo, on a DB without 0008_talking_videos
        def __init__(self, *a, **k):
            super().__init__(*a, **k)

            def execute(sql, params=None):
                if sql == talking_engines.SCHEMA_CHECK_SQL:
                    raise RuntimeError('column "kind" does not exist')

            self.conn.execute = execute

    monkeypatch.setattr(db, "PgRepo", OldDbRepo)
    assert W.main(argv) == W.EXIT_CONFIG
    assert "schema_too_old" in capsys.readouterr().err
    assert not any(e.startswith("run_loop") for e in faked.events)


def test_a_worker_without_video_types_skips_the_schema_check(faked, monkeypatch):  # noqa: F811
    from clipcart_local import db

    real_repo = db.PgRepo

    class OldDbRepo(real_repo):
        def __init__(self, *a, **k):
            super().__init__(*a, **k)
            self.conn.execute = lambda sql, params=None: pytest.fail("no schema check without a video type")

    monkeypatch.setattr(db, "PgRepo", OldDbRepo)
    assert W.main(["--types", "generate"]) == 0


def test_talking_only_worker_purges_old_video_tmp_and_sweeps(faked, monkeypatch):  # noqa: F811
    root = Path(os.environ["LOCALAPPDATA"]) / "clipcart" / "video-tmp"
    old = root / "t-crashed"
    old.mkdir(parents=True)
    past = time.time() - 3 * 86400
    os.utime(old, (past, past))
    assert W.main(["--types", "generate_talking"]) == 0
    assert not old.exists()
    assert "sweep_startup" in faked.events and "talking_load" in faked.events


TALKING_ONLY_SCRIPT = r"""
import sys
from clipcart_local import config, db, storage, worker as W
config.Settings.from_env = classmethod(lambda cls, path=None, environ=None: cls(
    database_url="postgresql://x", s3_endpoint="http://s3", s3_region="r", s3_access_key_id="a",
    s3_secret_access_key="b", s3_bucket="c", worker_id="host:1"))
db.connect = lambda url, schema=None: object()
class Conn:
    def execute(self, *a, **k): return None
    def close(self): pass
class Repo:
    def __init__(self, *a, **k):
        self.conn = Conn()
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
code = W.main(["--types", "generate_talking", "--sweep-every-minutes", "0"])
assert code == 0, code
heavy = [m for m in ("torch", "diffusers", "insightface", "onnxruntime", "comtypes") if m in sys.modules]
assert not heavy, heavy
print("ok")
"""


@pytest.mark.ffmpeg
def test_talking_only_process_never_imports_torch(tmp_path):
    env = {**os.environ, "LOCALAPPDATA": str(tmp_path), "PYTHONIOENCODING": "utf-8", "CLIPCART_TTS_ENGINE": "tones"}
    env.pop("CLIPCART_TALKING_ENGINE", None)
    r = subprocess.run([sys.executable, "-c", TALKING_ONLY_SCRIPT], capture_output=True, text=True, timeout=120,
                       env=env, check=False)
    assert r.returncode == 0 and r.stdout.strip().endswith("ok"), (r.stdout[-1000:], r.stderr[-3000:])
