"""Stage D: talking videos (generate_talking) on the Modal media pool, on fakes only.

- the media pool claims both video job types; a talking attempt's ledger rows are kind generate_talking;
- safe_load_media loads the video, voice and talking engines from the Secret, refuses SAPI on Modal, and wraps the
  real-model engines (kokoro_modal, ditto_modal) so their remote container time becomes its own ledger row;
- the remote shapes in constants.REMOTE_ENGINES match ai_worker/real_models/rm_app.py;
- the sweep fails overdue video and talking jobs; budget / pause failures cover talking videos;
- `ops secret --tts-engine / --talking-engine` write the Secret keys and refuse sapi.
"""

from __future__ import annotations

import io
import re
from decimal import Decimal

import pytest
from cloud_helpers import FakeConn, FakeCursor, FakeSpawn
from test_cloud_drain import MediaHarness
from test_cloud_ops import FakeApi
from test_cloud_sweep import sweep_deps
from test_cloud_wake import Env

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs, drain, ops, queue_sql
from clipcart_worker.cloud import sweep as sweep_mod
from clipcart_worker.cloud.drain import Loaded, LoadError, MeteredEngine

VID = "00000000-0000-4000-8000-0000000000aa"


# ---------------------------------------------------------------------------- constants
def test_media_pool_claims_videos_and_talking_videos_with_their_own_ledger_kind():
    assert c.MEDIA_POOL.types == ("generate_video", "generate_talking", "generate_story")
    assert c.MEDIA_POOL.ledger_kind_of("generate_story") == "generate_video"  # a story is a video in the ledger
    assert c.MEDIA_POOL.ledger_kind_of("generate_talking") == "generate_talking"
    assert c.MEDIA_POOL.ledger_kind_of("generate_video") == "generate_video"
    assert c.MEDIA_POOL.ledger_kind_of(None) == c.MEDIA_POOL.ledger_kind
    assert c.GPU_POOL.ledger_kind_of("generate") == "generate"
    # every job type is in exactly one pool
    types = [t for p in c.POOLS for t in p.types]
    assert len(types) == len(set(types))


def test_cloud_engine_lists_never_allow_sapi_and_name_real_registry_entries():
    from clipcart_core.talking import animate_registry, tts_registry

    assert "sapi" not in c.CLOUD_TTS_ENGINES
    assert set(c.CLOUD_TTS_ENGINES) <= set(tts_registry.ENGINES)
    assert set(c.CLOUD_TALKING_ENGINES) <= set(animate_registry.ENGINES)
    assert c.TTS_ENGINE_DEFAULT == tts_registry.DEFAULT_ENGINE and c.TALKING_ENGINE_DEFAULT == animate_registry.DEFAULT_ENGINE


def _rm_cls_args(name: str) -> str:
    src = (c.PYTHON_DIR / "real_models" / "rm_app.py").read_text(encoding="utf-8")
    m = re.search(r"@app\.cls\(([^@]*?)\)\s*\nclass " + name + r"\b", src, re.S)
    assert m, f"{name} not found in rm_app.py"
    return m.group(1)


def test_remote_shapes_match_the_real_models_app():
    src = (c.PYTHON_DIR / "real_models" / "rm_app.py").read_text(encoding="utf-8")
    scaledown = int(re.search(r"^SCALEDOWN_S = (\d+)", src, re.M).group(1))
    kok = _rm_cls_args("KokoroTts")
    spec = c.REMOTE_ENGINES["kokoro_modal"]
    assert "gpu=" not in kok and spec["gpu"] is None and spec["label"] == "cpu"
    assert f"cpu={int(spec['cpu'])}," in kok and f"memory={spec['memory_mib']}," in kok
    assert f"scaledown_window={int(spec['tail_s'])}," in kok
    dit = _rm_cls_args("DittoTalker")
    spec = c.REMOTE_ENGINES["ditto_modal"]
    assert "gpu=LTX_GPU" in dit and spec["gpu"] == "L4" == spec["label"]
    assert f"cpu={int(spec['cpu'])}," in dit and f"memory={spec['memory_mib']}," in dit
    assert "scaledown_window=SCALEDOWN_S" in dit and spec["tail_s"] == scaledown


def test_remote_costs_price_kokoro_as_cpu_only_and_ditto_as_an_l4():
    kok, dit = c.REMOTE_ENGINES["kokoro_modal"], c.REMOTE_ENGINES["ditto_modal"]
    assert costs.remote_rate(kok) == 2 * Decimal("0.0000131") + 2 * Decimal("0.00000222")
    assert costs.remote_rate(dit) == Decimal("0.000206") + 4 * Decimal("0.0000131") + 16 * Decimal("0.00000222")
    assert costs.remote_label(kok) == "cpu" and costs.remote_label(dit) == "L4"
    assert costs.remote_label(c.REMOTE_ENGINES["ltx_modal"]) == "L4"


# ---------------------------------------------------------------------------- safe_load_media
class _Eng:
    needs_gpu = False

    def __init__(self, name: str, log: list) -> None:
        self.name, self.version, self.log = name, "1", log

    def check(self):
        self.log.append(("check", self.name))

    def load(self):
        self.log.append(("load", self.name))

    def speak(self, *a, **k):
        return "wav"

    def animate_talking(self, *a, **k):
        return "mp4"

    def make_video(self, *a, **k):
        return "video"


@pytest.fixture
def fake_registries(monkeypatch):
    from clipcart_core.talking import animate_registry, tts_registry
    from clipcart_core.video import registry

    log: list = []
    for mod in (registry, tts_registry, animate_registry):
        monkeypatch.setattr(mod, "load_engine", lambda name, _log=log: _Eng(name, _log))
    return log


def test_safe_load_media_defaults_load_three_local_engines(fake_registries):
    res = drain.safe_load_media({})
    assert isinstance(res, Loaded)
    assert (res.engine.name, res.tts.name, res.talker.name) == ("kenburns", "tones", "audiopulse")
    assert not any(isinstance(e, MeteredEngine) for e in (res.engine, res.tts, res.talker))
    assert ("check", "tones") in fake_registries and ("load", "audiopulse") in fake_registries


def test_safe_load_media_wraps_kokoro_and_ditto_with_their_remote_shapes(fake_registries):
    res = drain.safe_load_media({"CLIPCART_TTS_ENGINE": "kokoro_modal", "CLIPCART_TALKING_ENGINE": "ditto_modal"})
    assert isinstance(res, Loaded)
    assert isinstance(res.tts, MeteredEngine) and res.tts.spec == c.REMOTE_ENGINES["kokoro_modal"]
    assert isinstance(res.talker, MeteredEngine) and res.talker.spec == c.REMOTE_ENGINES["ditto_modal"]
    assert res.tts.methods == ("speak",) and res.talker.methods == ("animate_talking",)
    assert not isinstance(res.engine, MeteredEngine)  # kenburns stays local
    assert drain.engine_label(res.talker, "cpu") == "L4" and drain.engine_label(res.engine, "cpu") == "cpu"


@pytest.mark.parametrize("env, needle", [
    ({"CLIPCART_TTS_ENGINE": "sapi"}, "sapi"),
    ({"CLIPCART_TTS_ENGINE": "nope"}, "nope"),
    ({"CLIPCART_TALKING_ENGINE": "nope"}, "nope"),
])
def test_safe_load_media_refuses_sapi_and_unknown_talking_engines(fake_registries, env, needle):
    res = drain.safe_load_media(env)
    assert isinstance(res, LoadError) and res.kind == "load_failed" and needle in res.msg
    assert fake_registries == []  # refused before anything loads


def test_safe_load_media_names_the_engine_whose_check_failed(monkeypatch):
    from clipcart_core.talking import animate_registry, tts_registry
    from clipcart_core.video import registry
    from clipcart_core.video.api import EngineUnavailable

    class Bad(_Eng):
        def check(self):
            raise EngineUnavailable("real_models_disabled")

    log: list = []
    monkeypatch.setattr(registry, "load_engine", lambda n: _Eng(n, log))
    monkeypatch.setattr(tts_registry, "load_engine", lambda n: Bad(n, log))
    monkeypatch.setattr(animate_registry, "load_engine", lambda n: _Eng(n, log))
    res = drain.safe_load_media({"CLIPCART_TTS_ENGINE": "kokoro_modal"})
    assert isinstance(res, LoadError) and res.msg.startswith("kokoro_modal:") and "real_models_disabled" in res.msg


# ---------------------------------------------------------------------------- MeteredEngine
class _Sink:
    def __init__(self, fail: bool = False) -> None:
        self.rows: list = []
        self.fail = fail

    def add_remote(self, secs, spec):
        if self.fail:
            raise RuntimeError("ledger down")
        self.rows.append((secs, spec))


def test_metered_engine_meters_only_its_methods_and_passes_the_rest_through():
    log: list = []
    m = MeteredEngine(_Eng("kokoro_modal", log), c.REMOTE_ENGINES["kokoro_modal"], drain.TTS_METHODS)
    m.sink = _Sink()
    assert m.speak("hi") == "wav" and m.name == "kokoro_modal" and m.version == "1"
    m.check()
    assert m.animate_talking() == "mp4"  # not one of its metered methods: no row
    assert len(m.sink.rows) == 1 and m.sink.rows[0][0] >= c.REMOTE_ENGINES["kokoro_modal"]["tail_s"]
    with pytest.raises(AttributeError):
        _ = m._private


def test_metering_never_fails_the_call():
    m = MeteredEngine(_Eng("ditto_modal", []), c.REMOTE_ENGINES["ditto_modal"], drain.TALKING_METHODS)
    m.sink = _Sink(fail=True)
    assert m.animate_talking() == "mp4"


# ---------------------------------------------------------------------------- drain: the ledger of a talking job
class _TimedEng(_Eng):
    def __init__(self, name, clock, secs):
        super().__init__(name, [])
        self.clock, self.secs, self.calls = clock, secs, 0

    def speak(self, *a, **k):
        self.calls += 1
        self.clock.advance(self.secs)
        return "wav"

    def animate_talking(self, *a, **k):
        self.calls += 1
        self.clock.advance(self.secs)
        return "mp4"


def test_media_pool_runs_a_talking_job_and_charges_kokoro_and_ditto_rows(monkeypatch):
    from clipcart_local import worker as lw

    seen = {}

    def fake_talking(rt, job):
        rt.tts_engine.speak()  # Kokoro on a Modal CPU container
        rt.talking_engine.animate_talking()  # Ditto on a Modal L4
        seen.update(gpu=rt.gpu_type, talking_gpu=rt.talking_gpu_type)
        rt.repo.finish_skipped(job, "test")
        return lw.JobResult("skipped")

    monkeypatch.setitem(lw.HANDLERS, "generate_talking", fake_talking)
    h = MediaHarness(load_s=1)
    monkeypatch.setattr(drain.time, "monotonic", h.clock)
    tts = MeteredEngine(_TimedEng("kokoro_modal", h.clock, 5), c.REMOTE_ENGINES["kokoro_modal"], drain.TTS_METHODS)
    talker = MeteredEngine(_TimedEng("ditto_modal", h.clock, 40), c.REMOTE_ENGINES["ditto_modal"],
                           drain.TALKING_METHODS)
    h._load = lambda: Loaded(_Eng("kenburns", []), None, 5, tts=tts, talker=talker)
    jid, _ = h.db.add_job(job={"type": "generate_talking", "payload": {"videoId": VID}})
    out = h.run()
    assert out["pool"] == "media" and out["processed"] == 1
    assert seen == {"gpu": "cpu", "talking_gpu": "L4"}
    rows = h.db.job_rows(jid)
    assert {r["kind"] for r in rows} == {"generate_talking"}
    assert sorted(r["gpu_type"] for r in rows) == ["L4", "cpu", "cpu"]
    ditto = next(r for r in rows if r["gpu_type"] == "L4")
    assert ditto["gpu_seconds"] == Decimal(40 + 60) and ditto["cost_usd"] == costs.remote_cost_of(100, c.REMOTE_ENGINES["ditto_modal"])
    remote_cpu = [r for r in rows if r["gpu_type"] == "cpu" and r["gpu_seconds"] == Decimal(5 + 30)]
    assert len(remote_cpu) == 1 and remote_cpu[0]["cost_usd"] == costs.remote_cost_of(35, c.REMOTE_ENGINES["kokoro_modal"])
    # overhead rows (no job) keep the pool's ledger kind
    assert {r["kind"] for r in h.db.overhead_rows()} <= {"generate_video"}


def _media_env() -> Env:
    e = Env()
    e.spawn = {"gpu": FakeSpawn(), "analyze": FakeSpawn(), "media": FakeSpawn()}
    return e


def test_a_waiting_talking_job_wakes_the_media_pool():
    e = _media_env()
    e.db.add_job(job={"type": "generate_talking", "payload": {"videoId": VID}})
    from test_cloud_wake import auth, call

    from clipcart_worker.cloud import wake

    status, body, _ = call(wake.asgi_app(e.wake_deps), headers=auth())
    assert status == 202 and body["pools"]["media"] == "ok" and e.spawn["media"].calls == 1
    assert e.spawn["gpu"].calls == 0


# ---------------------------------------------------------------------------- sweep + SQL
def test_sweep_fails_overdue_video_and_talking_jobs_by_run_after():
    e = _media_env()
    old_t, _ = e.db.add_job(job={"type": "generate_talking", "payload": {"videoId": VID}},
                            due_in=-(c.QUEUE_TIMEOUT_MIN * 60 + 5))
    old_v, _ = e.db.add_job(job={"type": "generate_video", "payload": {"videoId": VID}},
                            due_in=-(c.QUEUE_TIMEOUT_MIN * 60 + 5))
    fresh, _ = e.db.add_job(job={"type": "generate_talking", "payload": {"videoId": VID}}, due_in=-60)
    out = sweep_mod.sweep(sweep_deps(e))
    assert out["overdueVideos"] == 2 and out["errors"] == {}
    assert e.db.jobs[old_t]["status"] == e.db.jobs[old_v]["status"] == "failed"
    assert e.db.jobs[fresh]["status"] == "waiting" and out["spawned"]["media"] == "ok" and e.spawn["media"].calls == 1


def _recording_repo(rows):
    conn = FakeConn(lambda sql, params: FakeCursor(rows if "RETURNING" in sql else []))
    return queue_sql.QueueOps(conn, pool=c.MEDIA_POOL), conn


def test_fail_overdue_videos_fails_the_jobs_and_their_queued_videos():
    repo, conn = _recording_repo([{"id": "j1", "payload": {"videoId": VID}}])
    assert repo.fail_overdue_videos(30) == ["j1"]
    first, second = conn.log[0], conn.log[1]
    assert list(first["params"]["types"]) == ["generate_video", "generate_talking", "generate_story"]
    assert first["params"]["mins"] == 30
    assert second["sql"] == queue_sql.FAIL_WAITING_VIDEOS_SQL and second["params"]["ids"] == [VID]
    assert second["params"]["msg"] == queue_sql.VIDEO_QUEUE_TIMEOUT_MESSAGE and second["params"]["code"] == "TIMEOUT"


def test_video_timeout_message_matches_the_web_lazy_expiry():
    ts = (c.PYTHON_DIR.parent / "apps" / "web" / "src" / "server" / "overdue-sql.ts").read_text(encoding="utf-8")
    assert f'VIDEO_QUEUE_TIMEOUT_MESSAGE = "{queue_sql.VIDEO_QUEUE_TIMEOUT_MESSAGE}"' in ts


def test_budget_and_pause_failures_cover_talking_videos():
    repo, conn = _recording_repo([{"id": "j1", "type": "generate_talking", "payload": {"videoId": VID}}])
    repo.fail_waiting(queue_sql.BUDGET_EXHAUSTED, c.MEDIA_POOL.types)
    vids = [e for e in conn.log if e["sql"] == queue_sql.FAIL_WAITING_VIDEOS_SQL]
    assert len(vids) == 1 and vids[0]["params"]["ids"] == [VID] and vids[0]["params"]["code"] == "BUDGET_EXHAUSTED"


# ---------------------------------------------------------------------------- ops secret
@pytest.fixture
def _wake_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "lad"))


def _env_file(tmp_path):
    f = tmp_path / "e.env"
    f.write_text("DATABASE_URL=postgresql://x\nS3_ENDPOINT=https://s\nS3_REGION=auto\nS3_ACCESS_KEY_ID=a\n"
                 "S3_SECRET_ACCESS_KEY=b\nS3_BUCKET=c\n")
    return str(f)


def test_ops_secret_writes_the_talking_engines(tmp_path, _wake_dir):
    api = FakeApi()
    code = ops.main(["secret", "--env", "dev", "--env-file", _env_file(tmp_path), "--tts-engine", "kokoro_modal",
                     "--talking-engine", "ditto_modal"], out=io.StringIO(), api=api)
    assert code == 0
    sec = api.secrets["dev"]
    assert sec["CLIPCART_TTS_ENGINE"] == "kokoro_modal" and sec["CLIPCART_TALKING_ENGINE"] == "ditto_modal"
    ops.main(["secret", "--env", "dev", "--env-file", _env_file(tmp_path)], out=io.StringIO(), api=api)
    assert "CLIPCART_TTS_ENGINE" not in api.secrets["dev"]  # omitted = the defaults (tones, audiopulse)


@pytest.mark.parametrize("flag, value", [("--tts-engine", "sapi"), ("--talking-engine", "sadtalker")])
def test_ops_secret_refuses_engines_that_cannot_run_on_modal(tmp_path, _wake_dir, flag, value):
    api = FakeApi()
    with pytest.raises(SystemExit) as ei:
        ops.main(["secret", "--env", "dev", "--env-file", _env_file(tmp_path), flag, value], out=io.StringIO(), api=api)
    assert ei.value.code == 2 and api.secrets == {}


def test_media_claim_reserve_covers_the_larger_of_a_video_and_a_talking_clip():
    base = costs.media_reserve_usd("kenburns")
    kok = costs.remote_call_worst_usd(c.REMOTE_ENGINES["kokoro_modal"])
    dit = costs.remote_call_worst_usd(c.REMOTE_ENGINES["ditto_modal"])
    ltx = costs.remote_call_worst_usd(c.REMOTE_ENGINES["ltx_modal"])
    assert costs.media_reserve_usd("kenburns", "tones", "audiopulse") == base
    assert costs.media_reserve_usd("kenburns", "kokoro_modal", "ditto_modal") == base + kok + dit
    assert costs.media_reserve_usd("ltx_modal", "kokoro_modal", "audiopulse") == base + max(ltx, kok)
    # One worst-case Ditto clip (180 s of speech) + the 8 GiB media job; the web's DITTO_TALKING_RESERVE_USD (0.46)
    # covers it.
    assert Decimal("0.40") < base + kok + dit <= Decimal("0.46")


def test_media_job_max_covers_a_three_minute_talking_job():
    from clipcart_core.realtalk import ditto_modal
    from clipcart_core.talking import api as tapi
    from clipcart_local.worker import DEFAULT_TALKING_DEADLINE_S, DEFAULT_VIDEO_DEADLINE_S

    # the deadline plus source download, probe, poster and upload (120 s), for either kind of media job
    assert c.MEDIA_JOB_MAX_S >= max(DEFAULT_TALKING_DEADLINE_S, DEFAULT_VIDEO_DEADLINE_S) + 120
    assert c.MEDIA_TIMEOUT_S == c.MEDIA_DRAIN_STOP_S + c.MEDIA_JOB_MAX_S + 60
    assert ditto_modal.MAX_TALK_FRAMES == tapi.MAX_AUDIO_MS * ditto_modal.FPS // 1000


def test_real_models_app_limits_match_the_engine_modules():
    from clipcart_core.realtalk import ditto_modal, kokoro_modal
    from clipcart_core.talking import api as tapi

    src = (c.PYTHON_DIR / "real_models" / "rm_app.py").read_text(encoding="utf-8")

    def const(name: str) -> int:
        return int(re.search(rf"^{name} = ([0-9_]+)", src, re.M).group(1))

    assert const("SCRIPT_MAX") == tapi.SCRIPT_MAX and const("MAX_TALK_FRAMES") == ditto_modal.MAX_TALK_FRAMES
    startup = const("STARTUP_TIMEOUT_S")
    assert ditto_modal.REMOTE_CAP_S == startup + const("DITTO_TIMEOUT_S") + 60
    assert "timeout=DITTO_TIMEOUT_S," in _rm_cls_args("DittoTalker")
    assert "timeout=KOKORO_TIMEOUT_S, startup_timeout=120," in _rm_cls_args("KokoroTts")
    assert kokoro_modal.REMOTE_CAP_S == 120 + const("KOKORO_TIMEOUT_S") + 30


def test_remote_caps_match_the_engine_modules():
    from clipcart_core.realtalk import ditto_modal, kokoro_modal

    assert c.REMOTE_ENGINES["kokoro_modal"]["cap_s"] == kokoro_modal.REMOTE_CAP_S
    assert c.REMOTE_ENGINES["ditto_modal"]["cap_s"] == ditto_modal.REMOTE_CAP_S


def test_settings_read_the_talking_engines_for_the_reserve():
    from clipcart_worker.cloud.settings import CloudSettings

    s = CloudSettings.from_environ({"CLIPCART_TTS_ENGINE": " kokoro_modal ", "CLIPCART_TALKING_ENGINE": "ditto_modal"})
    assert (s.tts_engine, s.talking_engine) == ("kokoro_modal", "ditto_modal")
