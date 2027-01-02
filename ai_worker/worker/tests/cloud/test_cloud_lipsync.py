"""Story videos' lip-sync (latentsync_modal) on the Modal media pool, on fakes only.

- the remote shape in constants.REMOTE_ENGINES matches the LipSync class of ai_worker/real_models/rm_app.py;
- safe_load_media picks the lip-sync engine from the video engine (no setting of its own); a lip-sync engine that
  cannot be loaded logs lipsync_unavailable and falls back to "none", never a LoadError (the breaker stays shut);
- the lip-sync engine reaches the Runtime and its remote rows reach the ledger with the attempt;
- MeteredEngine under parallel calls (a story video renders SCENE_PARALLEL scenes at once): every overlapping call
  pays the full tail; the bookkeeping is thread-safe.
"""

from __future__ import annotations

import re
import threading
from decimal import Decimal

import pytest
from test_cloud_drain import MediaHarness
from test_cloud_talking import _Eng, _rm_cls_args

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs, drain
from clipcart_worker.cloud.drain import Loaded, LoadError, MeteredEngine

VID = "00000000-0000-4000-8000-0000000000cc"


# ---------------------------------------------------------------------------- shape and cost
def test_lipsync_remote_shape_matches_the_real_models_app():
    from clipcart_core.lipsync import latentsync_modal

    src = (c.PYTHON_DIR / "real_models" / "rm_app.py").read_text(encoding="utf-8")
    scaledown = int(re.search(r"^SCALEDOWN_S = (\d+)", src, re.M).group(1))
    args = _rm_cls_args("LipSync")
    spec = c.REMOTE_ENGINES["latentsync_modal"]
    assert "gpu=LTX_GPU" in args and spec["gpu"] == "L4" == spec["label"]
    assert f"cpu={int(spec['cpu'])}," in args and f"memory={spec['memory_mib']}," in args
    assert "scaledown_window=SCALEDOWN_S" in args and spec["tail_s"] == scaledown
    for cls_args in (_rm_cls_args("LtxVideo"), args):
        assert "max_containers=PARALLEL_CONTAINERS" in cls_args
    assert spec["cap_s"] == latentsync_modal.REMOTE_CAP_S == 960
    assert costs.remote_rate(spec) == Decimal("0.000206") + 4 * Decimal("0.0000131") + 16 * Decimal("0.00000222")


def test_overshoot_counts_one_dearest_remote_call_per_parallel_scene():
    from clipcart_core.video.script import SCENE_PARALLEL

    pools = sum((costs.worst_rate(p) * (p.job_max_s + p.scaledown_s) * p.max_containers for p in c.POOLS), Decimal(0))
    dearest = max(costs.remote_call_worst_usd(s) for s in c.REMOTE_ENGINES.values())
    assert SCENE_PARALLEL == 3
    assert costs.worst_budget_overshoot_usd() == pools + dearest * SCENE_PARALLEL + costs.train_worst_call_usd()
    assert any(f"{SCENE_PARALLEL} parallel real-model calls" in ln for ln in costs.lines())


# ---------------------------------------------------------------------------- safe_load_media
class _Lip(_Eng):
    def __init__(self, name, log, fail=None):
        super().__init__(name, log)
        self.fail = fail

    def check(self):
        self.log.append(("check", self.name))
        if self.fail is not None:
            raise self.fail

    def sync(self, *a, **k):
        return "synced"


@pytest.fixture
def fake_engines(monkeypatch):
    from clipcart_core.lipsync import registry as lipsync_registry
    from clipcart_core.talking import animate_registry, tts_registry
    from clipcart_core.video import registry

    log: list = []
    state = {"fail": None}
    for mod in (registry, tts_registry, animate_registry):
        monkeypatch.setattr(mod, "load_engine", lambda name, _log=log: _Eng(name, _log))
    monkeypatch.setattr(lipsync_registry, "load_engine",
                        lambda name: _Lip(name, log, state["fail"] if name != "none" else None))
    events: list = []
    monkeypatch.setattr(drain, "emit", lambda event, **kw: events.append((event, kw)))
    return log, state, events


def test_kenburns_gets_the_free_pass_through(fake_engines):
    log, _, events = fake_engines
    res = drain.safe_load_media({})
    assert isinstance(res, Loaded) and res.lipsync.name == "none"
    assert not isinstance(res.lipsync, MeteredEngine) and events == []


def test_ltx_modal_gets_latentsync_metered_with_its_remote_shape(fake_engines):
    log, _, events = fake_engines
    res = drain.safe_load_media({"CLIPCART_VIDEO_ENGINE": "ltx_modal"})
    assert isinstance(res, Loaded)
    assert isinstance(res.lipsync, MeteredEngine) and res.lipsync.spec == c.REMOTE_ENGINES["latentsync_modal"]
    assert res.lipsync.methods == drain.LIPSYNC_METHODS == ("sync",)
    assert res.lipsync.name == "latentsync_modal" and ("check", "latentsync_modal") in log
    assert drain.engine_label(res.lipsync, "cpu") == "L4" and events == []


def test_ltx_13b_shape_matches_the_real_models_app():
    from clipcart_core.video import ltx_modal

    args = _rm_cls_args("LtxVideo13B")
    spec = c.REMOTE_ENGINES["ltx13_modal"]
    assert "gpu=LTX13_GPU" in args and spec["gpu"] == "L40S" == spec["label"]
    assert f"cpu={int(spec['cpu'])}," in args and f"memory={spec['memory_mib']}," in args
    assert "max_containers=PARALLEL_CONTAINERS" in args and "startup_timeout=LTX13_STARTUP_TIMEOUT_S" in args
    src = (c.PYTHON_DIR / "real_models" / "rm_app.py").read_text(encoding="utf-8")
    startup = int(re.search(r"^LTX13_STARTUP_TIMEOUT_S = (\d+)", src, re.M).group(1))
    timeout = int(re.search(r"^LTX_TIMEOUT_S = (\d+)", src, re.M).group(1))
    assert spec["cap_s"] == ltx_modal.REMOTE_CAP_13B_S == startup + timeout + 60
    assert costs.remote_rate(spec) == Decimal("0.000542") + 4 * Decimal("0.0000131") + 64 * Decimal("0.00000222")


def test_ltx_modal_also_loads_ltx_13b_metered_kenburns_does_not(fake_engines):
    log, _, events = fake_engines
    res = drain.safe_load_media({"CLIPCART_VIDEO_ENGINE": "ltx_modal"})
    assert isinstance(res, Loaded) and list(res.video_engines) == ["ltx13_modal", "ltx25_modal"]
    big = res.video_engines["ltx13_modal"]
    assert isinstance(big, MeteredEngine) and big.spec == c.REMOTE_ENGINES["ltx13_modal"]
    assert ("check", "ltx13_modal") in log and drain.engine_label(big, "cpu") == "L40S" and events == []
    assert drain.engine_label(res.video_engines["ltx25_modal"], "cpu") == "H100"
    assert drain.safe_load_media({}).video_engines == {}


def test_ltx_13b_that_cannot_load_is_left_out_without_a_load_error(fake_engines, monkeypatch):
    from clipcart_core.video import registry
    from clipcart_core.video.api import EngineUnavailable

    log, _, events = fake_engines

    class Down(_Eng):
        def check(self):
            raise EngineUnavailable("modal_class_missing")

    monkeypatch.setattr(registry, "load_engine", lambda name: Down(name, log) if name == "ltx13_modal" else _Eng(name, log))
    res = drain.safe_load_media({"CLIPCART_VIDEO_ENGINE": "ltx_modal"})
    assert isinstance(res, Loaded) and list(res.video_engines) == ["ltx25_modal"] and res.engine.name == "ltx_modal"
    assert events == [("video_model_unavailable", {"level": "warning", "engine": "ltx13_modal",
                                                   "error": "EngineUnavailable", "code": "modal_class_missing"})]


def test_a_lipsync_engine_that_cannot_load_falls_back_to_none_without_a_load_error(fake_engines):
    from clipcart_core.lipsync.api import LipSyncError

    _, state, events = fake_engines
    state["fail"] = LipSyncError("engine_unavailable", "modal_app_missing")
    res = drain.safe_load_media({"CLIPCART_VIDEO_ENGINE": "ltx_modal"})
    assert isinstance(res, Loaded) and not isinstance(res, LoadError)
    assert res.lipsync.name == "none" and not isinstance(res.lipsync, MeteredEngine)
    assert events == [("lipsync_unavailable", {"level": "warning", "engine": "latentsync_modal",
                                               "error": "LipSyncError", "code": "engine_unavailable"})]


def test_the_real_latentsync_without_opt_in_falls_back_to_none(monkeypatch):
    """No fakes for the lip-sync registry: CLIPCART_REAL_MODELS is not set here, so check() refuses."""
    from clipcart_core.talking import animate_registry, tts_registry
    from clipcart_core.video import registry

    for mod in (registry, tts_registry, animate_registry):
        monkeypatch.setattr(mod, "load_engine", lambda name: _Eng(name, []))
    monkeypatch.delenv("CLIPCART_REAL_MODELS", raising=False)
    events: list = []
    monkeypatch.setattr(drain, "emit", lambda event, **kw: events.append(event))
    name, eng = drain.safe_load_lipsync("ltx_modal")
    assert name == "none" and eng.name == "none" and events == ["lipsync_unavailable"]


# ---------------------------------------------------------------------------- the ledger
class _TimedLip(_Eng):
    def __init__(self, name, clock, secs):
        super().__init__(name, [])
        self.clock, self.secs, self.calls = clock, secs, 0

    def sync(self, *a, **k):
        self.calls += 1
        self.clock.advance(self.secs)
        return "synced"


class _TimedVideo(_Eng):
    def __init__(self, name, clock, secs):
        super().__init__(name, [])
        self.clock, self.secs = clock, secs

    def make_video(self, *a, **k):
        self.clock.advance(self.secs)
        return "clip"


def test_a_story_video_charges_its_lipsync_rows_with_the_attempt(monkeypatch):
    from clipcart_local import worker as lw

    seen = {}

    def fake_script(rt, job):
        seen["lipsync"] = rt.lipsync_engine
        for _ in range(2):  # two scenes: LTX then lip-sync, back to back
            rt.video_engine.make_video()
            rt.lipsync_engine.sync()
        rt.repo.finish_skipped(job, "test")
        return lw.JobResult("skipped")

    monkeypatch.setitem(lw.HANDLERS, "generate_story", fake_script)
    h = MediaHarness(load_s=1)
    monkeypatch.setattr(drain.time, "monotonic", h.clock)
    ltx = MeteredEngine(_TimedVideo("ltx_modal", h.clock, 30), c.REMOTE_ENGINES["ltx_modal"], drain.VIDEO_METHODS)
    lip = MeteredEngine(_TimedLip("latentsync_modal", h.clock, 20), c.REMOTE_ENGINES["latentsync_modal"],
                        drain.LIPSYNC_METHODS)
    h._load = lambda: Loaded(ltx, None, 5, tts=_Eng("tones", []), talker=_Eng("audiopulse", []), lipsync=lip)
    jid, _ = h.db.add_job(job={"type": "generate_story", "payload": {"videoId": VID}})
    out = h.run()
    assert out["processed"] == 1 and seen["lipsync"] is lip and lip.sink is not None
    rows = [r for r in h.db.job_rows(jid) if r["gpu_type"] == "L4"]
    assert {r["kind"] for r in rows} == {"generate_video"}
    spec = c.REMOTE_ENGINES["latentsync_modal"]
    # first lip-sync call: 20 s + its tail; the second starts 30 s later (inside the tail): 20 s + the 30 s gap
    lips = sorted(r["gpu_seconds"] for r in rows if r["cost_usd"] in (costs.remote_cost_of(80, spec),
                                                                       costs.remote_cost_of(50, spec)))
    assert lips == [Decimal(50), Decimal(80)]
    assert len(rows) == 4  # two LTX rows + two lip-sync rows


# ---------------------------------------------------------------------------- MeteredEngine under threads
class _Sink:
    def __init__(self):
        self.rows = []

    def add_remote(self, secs, spec):
        self.rows.append(round(secs, 3))


class _Clock:
    def __init__(self):
        self.t = 1000.0
        self.lock = threading.Lock()

    def __call__(self):
        with self.lock:
            return self.t

    def advance(self, s):
        with self.lock:
            self.t += s


def test_overlapping_calls_each_pay_the_full_tail(monkeypatch):
    """A runs 0-50, B runs 10-30 (inside A): both overlapped -> wall + tail each. C starts 5 s after A ended, alone:
    wall + the 5 s gap, as before."""
    clock = _Clock()
    monkeypatch.setattr(drain.time, "monotonic", clock)
    a_started, b_done, release_a = threading.Event(), threading.Event(), threading.Event()

    class Inner:
        def sync(self, who):
            if who == "A":
                a_started.set()
                release_a.wait(5)
                clock.advance(20)  # A ends at 50
            elif who == "B":
                clock.advance(20)  # B: 10 -> 30
                b_done.set()
            else:
                clock.advance(4)
            return who

    tail = float(c.REMOTE_ENGINES["latentsync_modal"]["tail_s"])
    m = MeteredEngine(Inner(), c.REMOTE_ENGINES["latentsync_modal"], drain.LIPSYNC_METHODS)
    m.sink = sink = _Sink()
    ta = threading.Thread(target=m.sync, args=("A",))
    ta.start()
    assert a_started.wait(5)
    clock.advance(10)
    m.sync("B")  # on this thread, while A is still running
    assert b_done.is_set()
    release_a.set()
    ta.join(5)
    assert not ta.is_alive()
    assert sink.rows == [20.0 + tail, 50.0 + tail]  # B ended first; both overlapped
    clock.advance(5)
    m.sync("C")
    assert sink.rows[-1] == 4.0 + 5.0
    assert m._active == {}


def test_many_threads_never_lose_a_row(monkeypatch):
    m = MeteredEngine(type("I", (), {"sync": lambda self: "ok"})(), c.REMOTE_ENGINES["latentsync_modal"],
                      drain.LIPSYNC_METHODS)
    m.sink = sink = _Sink()
    threads = [threading.Thread(target=lambda: [m.sync() for _ in range(50)]) for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert len(sink.rows) == 300 and m._active == {}


def test_a_failing_overlapped_call_is_still_charged(monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(drain.time, "monotonic", clock)
    started, release = threading.Event(), threading.Event()

    class Inner:
        def sync(self, fail=False):
            if fail:
                clock.advance(3)
                raise RuntimeError("remote failed")
            started.set()
            release.wait(5)
            return "ok"

    m = MeteredEngine(Inner(), c.REMOTE_ENGINES["latentsync_modal"], drain.LIPSYNC_METHODS)
    m.sink = sink = _Sink()
    t = threading.Thread(target=m.sync)
    t.start()
    assert started.wait(5)
    with pytest.raises(RuntimeError):
        m.sync(fail=True)
    release.set()
    t.join(5)
    tail = float(c.REMOTE_ENGINES["latentsync_modal"]["tail_s"])
    assert sink.rows == [3.0 + tail, 3.0 + tail]


def test_ltx_2_5_shape_matches_the_real_models_app():
    from clipcart_core.video import ltx_modal

    args = _rm_cls_args("LtxVideo25")
    spec = c.REMOTE_ENGINES["ltx25_modal"]
    assert "gpu=LTX25_GPU" in args and spec["gpu"] == "H100" == spec["label"]
    assert f"cpu={int(spec['cpu'])}," in args and "memory=LTX25_MEMORY_MIB" in args
    assert "max_containers=PARALLEL_CONTAINERS" in args and "startup_timeout=LTX25_STARTUP_TIMEOUT_S" in args
    src = (c.PYTHON_DIR / "real_models" / "rm_app.py").read_text(encoding="utf-8")
    startup = int(re.search(r"^LTX25_STARTUP_TIMEOUT_S = (\d+)", src, re.M).group(1))
    timeout = int(re.search(r"^LTX25_TIMEOUT_S = (\d+)", src, re.M).group(1))
    memory = int(re.search(r"^LTX25_MEMORY_MIB = (\d+)", src, re.M).group(1))
    assert spec["memory_mib"] == memory and spec["cap_s"] == ltx_modal.REMOTE_CAP_25_S == startup + timeout + 60
    assert costs.remote_rate(spec) == Decimal("0.001097") + 4 * Decimal("0.0000131") + 128 * Decimal("0.00000222")


def test_ltx_2_5_that_cannot_load_is_left_out_and_ltx_13b_stays(fake_engines, monkeypatch):
    from clipcart_core.video import registry
    from clipcart_core.video.api import EngineUnavailable

    log, _, events = fake_engines

    class Down(_Eng):
        def check(self):
            raise EngineUnavailable("modal_class_missing")

    monkeypatch.setattr(registry, "load_engine", lambda name: Down(name, log) if name == "ltx25_modal" else _Eng(name, log))
    res = drain.safe_load_media({"CLIPCART_VIDEO_ENGINE": "ltx_modal"})
    assert isinstance(res, Loaded) and list(res.video_engines) == ["ltx13_modal"]
    assert events == [("video_model_unavailable", {"level": "warning", "engine": "ltx25_modal",
                                                   "error": "EngineUnavailable", "code": "modal_class_missing"})]
