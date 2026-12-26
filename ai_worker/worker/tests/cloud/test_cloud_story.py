"""Story mode (generate_story) on the Modal media pool, on fakes only.

- the media pool claims story jobs, and a story's ledger rows are generate_video rows (a story is a video);
- every scene's real-model clip and the voiceover each become their own remote row, charged with the attempt
  (the story's cost is the sum of its clips plus the voice); back-to-back clips share one warm container, so the
  scaledown tail is charged once per warm stretch, not once per clip;
- the media pool's job budget covers the longest story and the longest story video (MEDIA_JOB_MAX_S, the Modal
  timeout and the stale rule);
- the media pool runs up to three containers and mounts the weights Volume for the story's face check.
"""

from __future__ import annotations

from decimal import Decimal

from test_cloud_drain import MediaHarness
from test_cloud_talking import _Eng, _TimedEng

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs, drain
from clipcart_worker.cloud.drain import Loaded, MeteredEngine

VID = "00000000-0000-4000-8000-0000000000bb"


class _TimedVideo(_Eng):
    def __init__(self, name, clock, secs):
        super().__init__(name, [])
        self.clock, self.secs, self.calls = clock, secs, 0

    def make_video(self, *a, **k):
        self.calls += 1
        self.clock.advance(self.secs)
        return "clip"


def test_the_media_pool_claims_stories():
    assert "generate_story" in c.MEDIA_POOL.types
    assert c.MEDIA_POOL.ledger_kind_of("generate_story") == "generate_video"
    types = [t for p in c.POOLS for t in p.types]
    assert types.count("generate_story") == 1


def test_the_media_job_budget_covers_the_longest_story():
    from clipcart_local import story_policy
    from clipcart_local.worker import DEFAULT_TALKING_DEADLINE_S, DEFAULT_VIDEO_DEADLINE_S

    from clipcart_core.video import story

    from clipcart_local import script_policy

    assert c.MEDIA_JOB_MAX_S >= story_policy.max_story_job_s()
    assert story_policy.max_story_job_s() == story_policy.story_deadline_s(story.MAX_SCENES, True) + 120
    assert c.STORY_JOB_MAX_S == story_policy.story_deadline_s(36, True) + 120 == 6630  # 36 scenes is the web's max
    # a story video (kind "script"): 160 scenes / 12 minutes, SCENE_PARALLEL at a time
    assert c.SCRIPT_JOB_MAX_S == script_policy.max_script_job_s()
    assert c.MEDIA_JOB_MAX_S == max(c.STORY_JOB_MAX_S, c.SCRIPT_JOB_MAX_S) == c.SCRIPT_JOB_MAX_S
    # one video or talking job (the claim reserve)
    assert c.MEDIA_JOB_MAX_S >= c.MEDIA_CLIP_JOB_S >= max(DEFAULT_VIDEO_DEADLINE_S, DEFAULT_TALKING_DEADLINE_S) + 120
    assert c.MEDIA_TIMEOUT_S == c.MEDIA_DRAIN_STOP_S + c.MEDIA_JOB_MAX_S + 60
    assert c.MEDIA_TIMEOUT_S <= 24 * 3600
    # every AI attempt refreshes the job's lock, so one attempt (one remote call at its cap at most, plus its
    # checks) must end well inside the stale rule; the whole story may run longer than STALE_AFTER_S
    assert c.REMOTE_ENGINES["ltx_modal"]["cap_s"] < c.STALE_AFTER_S
    assert DEFAULT_VIDEO_DEADLINE_S + story_policy.CHECK_S < c.STALE_AFTER_S
    assert story_policy.STORY_SCENE_BUDGET_S < c.STALE_AFTER_S
    # phase 2 touches the lock after every piece; its longest single step (the final encode) fits the stale rule
    assert story_policy.join_budget_s(36) < c.STALE_AFTER_S


def test_the_media_pool_runs_three_containers_and_reads_the_face_models():
    assert c.MEDIA_MAX_CONTAINERS == c.MEDIA_POOL.max_containers == 3
    assert c.MEDIA_MEMORY_MIB == c.MEDIA_POOL.memory_mib == 8192
    assert c.GPU_POOL.max_containers == c.ANALYZE_POOL.max_containers == c.RUN_WORKER_MAX_CONTAINERS == 1


def test_a_story_charges_one_remote_row_per_clip_and_one_for_the_voice(monkeypatch):
    """Three back-to-back LTX clips: the first pays the scaledown tail, the next two start inside it (gap 0)."""
    from clipcart_local import worker as lw

    def fake_story(rt, job):
        rt.tts_engine.speak()  # the voiceover on Kokoro (a Modal CPU container)
        for _ in range(3):  # three scenes on LTX (a Modal L4)
            rt.video_engine.make_video()
        rt.repo.finish_skipped(job, "test")
        return lw.JobResult("skipped")

    monkeypatch.setitem(lw.HANDLERS, "generate_story", fake_story)
    h = MediaHarness(load_s=1)
    monkeypatch.setattr(drain.time, "monotonic", h.clock)
    ltx = MeteredEngine(_TimedVideo("ltx_modal", h.clock, 40), c.REMOTE_ENGINES["ltx_modal"], drain.VIDEO_METHODS)
    tts = MeteredEngine(_TimedEng("kokoro_modal", h.clock, 5), c.REMOTE_ENGINES["kokoro_modal"], drain.TTS_METHODS)
    h._load = lambda: Loaded(ltx, None, 5, tts=tts, talker=_Eng("audiopulse", []))
    jid, _ = h.db.add_job(job={"type": "generate_story", "payload": {"videoId": VID}})
    out = h.run()
    assert out["pool"] == "media" and out["processed"] == 1
    rows = h.db.job_rows(jid)
    assert {r["kind"] for r in rows} == {"generate_video"}
    clips = [r for r in rows if r["gpu_type"] == "L4"]
    assert len(clips) == 3
    assert sorted(r["gpu_seconds"] for r in clips) == [Decimal(40), Decimal(40), Decimal(40 + 60)]
    spec = c.REMOTE_ENGINES["ltx_modal"]
    assert sum(r["cost_usd"] for r in clips) == costs.remote_cost_of(100, spec) + 2 * costs.remote_cost_of(40, spec)
    voice = [r for r in rows if r["gpu_type"] == "cpu" and r["gpu_seconds"] == Decimal(5 + 30)]
    assert len(voice) == 1 and voice[0]["cost_usd"] == costs.remote_cost_of(35, c.REMOTE_ENGINES["kokoro_modal"])


class _Sink:
    def __init__(self):
        self.rows = []

    def add_remote(self, secs, spec):
        self.rows.append(round(secs, 3))


class _Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def test_the_tail_is_charged_once_per_warm_stretch(monkeypatch):
    """d + tail for the first call; d + the idle gap for a call inside the previous call's tail; d + tail again
    after the container scaled down. The sum is the real container time plus one tail per warm stretch."""
    clock = _Clock()
    monkeypatch.setattr(drain.time, "monotonic", clock)

    class Inner:
        def make_video(self, secs, fail=False):
            clock.t += secs
            if fail:
                raise RuntimeError("remote failed")
            return "clip"

    m = MeteredEngine(Inner(), c.REMOTE_ENGINES["ltx_modal"], drain.VIDEO_METHODS)
    m.sink = sink = _Sink()
    m.make_video(30)  # first: 30 + 60
    clock.t += 10
    m.make_video(20)  # 10 s after: 20 + 10
    try:
        m.make_video(5, fail=True)  # back to back, and it raises: 5 + 0, its end still counts
    except RuntimeError:
        pass
    clock.t += 59
    m.make_video(1)  # 59 s after the failed call ended: 1 + 59
    clock.t += 61
    m.make_video(2)  # after the tail: a new warm stretch, 2 + 60
    assert sink.rows == [90.0, 30.0, 5.0, 60.0, 62.0]
