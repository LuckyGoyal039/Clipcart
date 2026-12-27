"""Hostile: budget gates, the kill switch and the stage (CLIPCART_ENV) check across EVERY cloud function, on fakes.

Rule under test: no function that can spend money runs while the owner has paused, while this month's or
today's budget is used up, or when its Secret belongs to the other stage."""

from __future__ import annotations

from decimal import Decimal

import pytest
from cloud_helpers import FakeClock, FakeDict, FakeSpawn
from cloud_mem import FakeCloudRepo, MemDB
from test_cloud_drain import ENV as DRAIN_ENV
from test_cloud_drain import Harness
from test_cloud_train import ENV as TRAIN_ENV
from test_cloud_train import Env as TrainEnv
from test_cloud_train import run as train_run
from train_mem import MemTrain

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs, housekeep, wake
from clipcart_worker.cloud import sweep as sweep_mod
from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.queue_sql import BUDGET_EXHAUSTED
from clipcart_worker.cloud.settings import CloudConfigError, CloudSettings
from clipcart_worker.cloud.wake import ALL_TYPES

TOKEN = "t" * 40


# ------------------------------------------------------------------ stage (secret/env mismatch)
STAGE_CASES = [
    ({"CLIPCART_MODAL_ENV": "dev", "CLIPCART_ENV": "prod"}, False),
    ({"CLIPCART_MODAL_ENV": "main", "CLIPCART_ENV": "dev"}, False),
    ({"CLIPCART_MODAL_ENV": "dev"}, False),  # Secret without CLIPCART_ENV
    ({"CLIPCART_MODAL_ENV": "main", "CLIPCART_ENV": "prod", "CLAIM_EMAIL_LIKE": "e2e-%"}, False),
    ({"CLIPCART_MODAL_ENV": "staging", "CLIPCART_ENV": "dev"}, False),
    ({"CLIPCART_MODAL_ENV": "dev", "CLIPCART_ENV": "dev"}, True),
    ({"CLIPCART_MODAL_ENV": "main", "CLIPCART_ENV": "prod"}, True),
]


@pytest.mark.parametrize("extra,ok", STAGE_CASES, ids=lambda x: str(x))
def test_drain_refuses_a_secret_of_the_other_stage(extra, ok):
    h = Harness()
    h.env = {**DRAIN_ENV, **extra}
    h.db.add_job()
    out = h.run()
    if ok:
        assert out["status"] == "drained"
    else:
        assert out["status"] == "config_error" and h.load_calls == 0 and h.repos == []


@pytest.mark.parametrize("extra,ok", STAGE_CASES, ids=lambda x: str(x))
def test_housekeep_refuses_a_secret_of_the_other_stage(extra, ok):
    env = {**DRAIN_ENV, **extra}
    ran = []
    out = housekeep.housekeep(settings_fn=lambda: CloudSettings.from_environ(env),
                              run=lambda *a, **k: ran.append(1), connect=lambda url: None,
                              make_storage=lambda s: object())
    assert (out["status"] != "config_error") == ok
    assert bool(ran) == ok


@pytest.mark.parametrize("extra,ok", STAGE_CASES, ids=lambda x: str(x))
def test_wake_refuses_a_secret_of_the_other_stage(monkeypatch, extra, ok):
    for k in ("CLIPCART_MODAL_ENV", "MODAL_ENVIRONMENT", "CLIPCART_ENV", "CLAIM_EMAIL_LIKE"):
        monkeypatch.delenv(k, raising=False)
    for k, v in {**extra, "MODAL_WAKE_TOKEN": TOKEN, "DATABASE_URL": "postgresql:///never"}.items():
        monkeypatch.setenv(k, v)
    spawned = FakeSpawn()
    status, body = wake._handle_with_factory(f"Bearer {TOKEN}", lambda: wake.default_deps(FakeDict(), spawn={"gpu": spawned}))
    if ok:
        assert status != 503  # it then tries the (unreachable) DB, which is fine here
    else:
        assert (status, body) == (503, {"error": "not_configured"}) and spawned.calls == 0


@pytest.mark.parametrize("extra,ok", STAGE_CASES, ids=lambda x: str(x))
def test_train_worker_refuses_a_secret_of_the_other_stage(tmp_path, extra, ok):
    """train_once reads settings and goes straight to the DB: it never calls settings.check_stage()."""
    e = TrainEnv(tmp_path)
    e.settings = CloudSettings.from_environ({**TRAIN_ENV, **extra})
    e.db.add()
    out = train_run(e)
    if ok:
        assert out["status"] in ("ok", "done", "ready", "trained") or "loraId" in out
    else:
        assert out["status"] == "config_error", f"wrong-stage Secret, train_worker went on: {out}"
        assert e.trainer.calls == []


def test_sweep_default_deps_refuses_a_secret_of_the_other_stage(monkeypatch):
    monkeypatch.setenv("CLIPCART_MODAL_ENV", "dev")
    monkeypatch.setenv("CLIPCART_ENV", "prod")
    with pytest.raises(CloudConfigError):
        sweep_mod.default_deps(FakeDict(), spawn={})


def test_stage_check_is_skipped_when_the_modal_env_is_not_baked():
    """Off Modal (no CLIPCART_MODAL_ENV/MODAL_ENVIRONMENT) check_stage is a no-op, even for a prod Secret with a dev
    claim scope. cloud_app bakes CLIPCART_MODAL_ENV into every function, so this documents the dependency."""
    s = CloudSettings.from_environ({"CLIPCART_ENV": "prod", "CLAIM_EMAIL_LIKE": "%"})
    s.check_stage()  # does not raise


# ------------------------------------------------------------------ kill switch
class _SweepMemTrain(MemTrain):
    def reset_stale(self):
        return []

    def fail_overdue(self, minutes=0):
        return []

    def fail_orphans(self):
        return []

    def live_lora_ids(self):
        return None


def test_train_worker_ignores_the_kill_switch(tmp_path):
    e = TrainEnv(tmp_path)
    e.state["paused"] = {"paused": True, "at": 0, "by": "ops"}
    e.db.add()
    out = train_run(e)
    assert out["status"] == "paused", f"kill switch ON but the training ran: {out}"
    assert e.trainer.calls == []


def test_sweep_while_paused_still_spawns_training():
    from test_cloud_wake import Env

    e = Env()
    e.store["paused"] = {"paused": True}
    train = _SweepMemTrain()
    train.add()
    tspawn = FakeSpawn()
    deps = sweep_mod.SweepDeps(e.settings, e.repo_factory, Breaker(e.store, e.clock), {"gpu": e.spawn},
                               train=sweep_mod.TrainSweep(lambda: train, tspawn, lora_root=None))  # type: ignore[arg-type]
    out = sweep_mod.sweep(deps)
    assert out["control"] == "killed"
    assert tspawn.calls == 0, "paused, but the sweep spawned train_worker"


def test_drain_paused_between_check_and_claim_claims_at_most_one_job():
    """TOCTOU: the drain reads the Dict, then claims. A pause that lands in between lets ONE job through (per pool);
    the next loop turn stops. By design (bounded), recorded here."""
    h = Harness()
    for _ in range(3):
        h.db.add_job()
    orig = h.make_repo

    def make_repo(s):
        r = orig(s)
        real_claim = r.claim

        def claim():
            h.store["paused"] = {"paused": True}  # the owner flips the switch right now
            return real_claim()

        r.claim = claim
        return r

    h.make_repo = make_repo  # type: ignore[method-assign]
    out = h.run()
    done = [j for j in h.db.jobs.values() if j["status"] == "done"]
    assert out["stop"] == "paused" and len(done) <= 1


def test_kill_switch_reads_as_off_when_the_dict_is_unreachable():
    """By design (documented): a Dict outage reads as NOT paused, so the kill switch silently stops working."""
    b = Breaker(FakeDict(broken=True))
    assert b.is_paused() is False


# ------------------------------------------------------------------ budget
def test_train_worker_ignores_the_monthly_budget(tmp_path):
    e = TrainEnv(tmp_path, budget="5.00")
    e.settings = CloudSettings.from_environ({**TRAIN_ENV, "DAILY_BUDGET_USD": "5.00", "MONTHLY_BUDGET_USD": "1.00"})
    e.db.add(reserve="0.50")
    e.db.spent = Decimal("1.50")  # month (and today) 1.50 > monthly 1.00; daily 5.00 still fits
    out = train_run(e)
    assert out["status"] == "over_budget", f"monthly budget used up but the training ran: {out}"


def test_fail_waiting_on_budget_or_pause_skips_lora_trainings():
    assert "train_lora" in ALL_TYPES, f"BUDGET_EXHAUSTED / SERVICE_PAUSED fail only {ALL_TYPES}"


def test_drain_keeps_a_worst_case_clip_in_reserve_before_claiming_a_video():
    """Fixed (was: the drain gate was plain `spent >= budget`, so a queued video was claimed with $0.001 left).
    The media drain now claims only while one worst-case clip of its engine still fits under the budget."""
    spec = c.REMOTE_ENGINES["ltx_modal"]
    worst_clip = costs.remote_cost_of(780 + float(spec["tail_s"]), spec) + costs.cost_of(c.MEDIA_CLIP_JOB_S, c.MEDIA_POOL)
    assert costs.media_reserve_usd("ltx_modal") >= worst_clip
    assert Decimal("0.31") < costs.media_reserve_usd("ltx_modal") < Decimal("0.34")  # web LTX_VIDEO_RESERVE_USD 0.33
    assert costs.media_reserve_usd("kenburns") < Decimal("0.06")  # the 8 GiB media job alone (web default reserve 0.10)
    s = CloudSettings.from_environ({"DAILY_BUDGET_USD": "1.00", "MONTHLY_BUDGET_USD": "10",
                                    "CLIPCART_VIDEO_ENGINE": "ltx_modal"})
    assert s.over_budget(Decimal("0.999"), Decimal("0.999"), costs.media_reserve_usd(s.video_engine)) == "daily"
    from test_cloud_drain import MediaHarness

    h = MediaHarness()
    h.env = {**DRAIN_ENV, "DAILY_BUDGET_USD": "1.00", "CLIPCART_VIDEO_ENGINE": "ltx_modal"}
    h.db.usage.append({"user_id": None, "job_id": None, "kind": "generate", "gpu_type": "L4",
                       "gpu_seconds": Decimal(1), "cost_usd": Decimal("0.80"), "at": h.clock()})
    h.db.add_job(job={"type": "generate_video", "payload": {"videoId": "22222222-2222-4222-8222-222222222222"}})
    assert h.run()["status"] == "over_budget" and h.load_calls == 0  # $0.20 left < one worst-case LTX clip


def test_worst_overshoot_includes_remote_gpu_and_a_running_training():
    """Fixed (was: only the pools' own containers were counted)."""
    pools = sum((costs.worst_rate(p) * (p.job_max_s + p.scaledown_s) for p in c.POOLS), Decimal(0))
    spec = c.REMOTE_ENGINES["ltx_modal"]
    remote = costs.remote_cost_of(780 + float(spec["tail_s"]), spec)
    assert costs.worst_budget_overshoot_usd() >= pools + remote + costs.train_worst_call_usd()
    assert any("one training" in ln for ln in costs.lines())


@pytest.mark.parametrize("today,month,expect", [
    ("0.999999", "9.999999", None), ("1.00", "1.00", "daily"), ("0", "10", "monthly"), ("5", "10", "monthly"),
])
def test_gate_boundaries_are_inclusive(today, month, expect):
    s = CloudSettings.from_environ({"DAILY_BUDGET_USD": "1.00", "MONTHLY_BUDGET_USD": "10"})
    assert s.over_budget(Decimal(today), Decimal(month)) == expect


@pytest.mark.parametrize("raw", ["NaN", "-1", "Infinity", "0x10", "1,5", " 2 "])
def test_bad_budget_values(raw):
    if raw.strip() == "2":
        assert CloudSettings.from_environ({"DAILY_BUDGET_USD": raw}).daily_budget_usd == Decimal(2)
        return
    try:
        v = CloudSettings.from_environ({"DAILY_BUDGET_USD": raw}).daily_budget_usd
    except CloudConfigError:
        return
    assert v.is_finite() and v >= 0 and v < Decimal("1e6"), f"{raw!r} accepted as {v}"


def test_budget_trip_fails_every_queued_job_with_budget_exhausted():
    from test_cloud_wake import Env

    e = Env(budget="0.10")
    gen_job, gen = e.db.add_job()
    an_job, _ = e.db.add_job(job={"type": "analyze_photos", "payload": {"characterId": "11111111-1111-4111-8111-111111111111"}})
    vid_job, _ = e.db.add_job(job={"type": "generate_video", "payload": {"videoId": "22222222-2222-4222-8222-222222222222"}})
    e.db.usage.append({"user_id": None, "job_id": None, "kind": "generate", "gpu_type": "L4",
                       "gpu_seconds": Decimal(1), "cost_usd": Decimal("0.10"), "at": e.clock()})
    status, body = wake.handle_wake(f"Bearer {e.settings.wake_token}", e.wake_deps())
    assert status == 202 and body["spawned"] is False
    for j in (gen_job, an_job, vid_job):
        assert e.db.jobs[j]["status"] == "failed" and e.db.jobs[j]["result"]["error"]["code"] == BUDGET_EXHAUSTED[0]
    assert e.db.generations[gen]["error_code"] == "BUDGET_EXHAUSTED"


def test_drain_stops_when_the_budget_trips_mid_queue_and_the_next_wake_fails_the_rest():
    """The drain stops at over_budget and leaves the rest waiting; the next wake (an enqueue, or the 60 s poll
    re-wake) fails them with BUDGET_EXHAUSTED. By design; checked end to end here."""
    from test_cloud_wake import Env

    h = Harness()
    h.env = {**DRAIN_ENV, "DAILY_BUDGET_USD": "0.03"}
    for _ in range(4):
        h.db.add_job()
    out = h.run()
    assert out["stop"] == "over_budget"
    left = [j for j in h.db.jobs.values() if j["status"] == "waiting"]
    assert left
    e = Env(budget="0.03")
    e.db = h.db
    wake.handle_wake(f"Bearer {e.settings.wake_token}", e.wake_deps())
    assert all(j["status"] == "failed" and j["result"]["error"]["code"] == "BUDGET_EXHAUSTED" for j in left)
