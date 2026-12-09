"""Startup pieces for generate_talking (clipcart_local.talking_engines). Every test forces the tones voice:
nothing here may call the real Windows voices (Python CI is Windows and this suite has comtypes)."""

from __future__ import annotations

import subprocess
import sys
from types import SimpleNamespace

import pytest

from clipcart_core.talking import animate_registry, tts_registry
from clipcart_core.video.api import EngineUnavailable
from clipcart_local import talking_engines as T


@pytest.fixture(autouse=True)
def _tones(monkeypatch):
    monkeypatch.setenv("CLIPCART_TTS_ENGINE", "tones")
    monkeypatch.delenv("CLIPCART_TALKING_ENGINE", raising=False)


class _Talker:
    name, version, needs_gpu = "faketalk", "1", False

    def check(self):
        return None


@pytest.mark.ffmpeg
def test_the_placeholders_load_with_tones():
    tts, talker, reason = T.load_talking_engines()
    assert reason is None and (tts.name, talker.name) == ("tones", "audiopulse")
    assert T.talking_needs_gpu(tts, talker) is False


def test_settings_and_flags_pick_the_engines(monkeypatch):
    monkeypatch.setattr(animate_registry, "load_engine", lambda name: _Talker())
    tts, _, reason = T.load_talking_engines(settings=SimpleNamespace(tts_engine="tones", talking_engine="x"))
    assert reason is None and tts.name == "tones"
    _, _, reason = T.load_talking_engines(tts_override="nope")
    assert reason is not None and reason.startswith("unknown_engine") and "tones" in reason


def test_a_failing_tts_check_gives_its_reason(monkeypatch):
    class Broken:
        name, version, needs_gpu = "sapi", "1", False

        def check(self):
            raise EngineUnavailable("tts_unavailable")

    monkeypatch.setattr(tts_registry, "load_engine", lambda name: Broken())
    assert T.load_talking_engines() == (None, None, "tts_unavailable")


def test_a_failing_talker_check_gives_its_reason(monkeypatch):
    class Broken(_Talker):
        def check(self):
            raise EngineUnavailable("ffmpeg_missing")

    monkeypatch.setattr(animate_registry, "load_engine", lambda name: Broken())
    assert T.load_talking_engines() == (None, None, "ffmpeg_missing")


def test_the_gpu_rule():
    cpu, gpu = SimpleNamespace(needs_gpu=False), SimpleNamespace(needs_gpu=True)
    assert not T.talking_needs_gpu(cpu, cpu)
    assert T.talking_needs_gpu(gpu, cpu) and T.talking_needs_gpu(cpu, gpu)


def test_schema_ready():
    ok = SimpleNamespace(execute=lambda sql: SimpleNamespace(fetchall=lambda: []))

    def missing(sql):
        raise RuntimeError('column "kind" does not exist')

    assert T.schema_ready(SimpleNamespace(conn=ok)) is True
    assert T.schema_ready(SimpleNamespace(conn=SimpleNamespace(execute=missing))) is False
    assert T.schema_ready(SimpleNamespace()) is True  # in-memory fakes have no schema
    assert T.SCHEMA_CHECK_SQL == "SELECT kind, voice, audio_duration_ms, tts_engine FROM videos LIMIT 0"


def test_the_talking_path_imports_no_torch():
    code = ("import sys, os; os.environ['CLIPCART_TTS_ENGINE'] = 'tones'; "
            "import clipcart_local.talking_job, clipcart_local.talking_engines as T; "
            "from clipcart_core.talking import tts_registry, animate_registry; "
            "tts_registry.load_engine('tones'); animate_registry.load_engine('audiopulse'); "
            "print('torch' in sys.modules, 'comtypes' in sys.modules)")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True, timeout=120)
    assert out.stdout.strip() == "False False"
