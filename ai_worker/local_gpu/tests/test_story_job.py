"""generate_story jobs (clipcart_local.story_job) with fakes: no DB, no storage, no ffmpeg. The engines are the
video and voice fakes of the V2 / V4 tests; probe, poster and the ffmpeg join are replaced (the real join is
tested in ai_worker/core/tests/test_story_core.py)."""

from __future__ import annotations

from typing import Any

import pytest
from conftest import CHAR, USER, FakeRepo, FakeStorage
from test_talking_job import FakeTts
from test_video_job import VID, VJOB, FakeVideoEngine, FakeVideoRepo

import imgutil
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg, story
from clipcart_local import story_job, story_policy, video_job
from clipcart_local.db import LostLock
from clipcart_local.worker import FAILERS, HANDLERS, Runtime

G = "11111111-1111-4111-8111-000000000001"
IMGS = ["11111111-1111-4111-8111-0000000000a1", "11111111-1111-4111-8111-0000000000a2",
        "11111111-1111-4111-8111-0000000000a3"]
KEYS = {i: f"u/{USER}/c/{CHAR}/gen/{G}/{n}.webp" for n, i in enumerate(IMGS)}
SCRIPT = "SENTINEL voiceover: once upon a time in the park"


class StoryRepo(FakeVideoRepo):
    def __init__(self, repo: FakeRepo) -> None:
        super().__init__(repo)
        self.scenes: dict[str, Any] = {}
        self.sources = dict(KEYS)

    def load_scenes(self, vid):
        return self.scenes.get(vid)

    def load_scene_sources(self, video, ids):
        assert video["user_id"] == USER
        return {i.lower(): self.sources[i] for i in ids if i in self.sources}


class RecordingEngine(FakeVideoEngine):
    def __init__(self, fault_on: int | None = None, fault: Exception | None = None, **kw) -> None:
        super().__init__(**kw)
        self.fault_on, self.fault_at = fault_on, fault
        self.prompts: list[str] = []
        self.sizes: list[tuple[int, int]] = []

    def make_video(self, image, prompt, settings, out_path, ctx):
        self.prompts.append(prompt)
        self.sizes.append(image.size)
        if self.fault_on is not None and len(self.prompts) == self.fault_on:
            self.calls += 1
            raise self.fault_at
        return super().make_video(image, prompt, settings, out_path, ctx)


@pytest.fixture
def tmp_root(monkeypatch, tmp_path):
    root = tmp_path / "video-tmp"
    monkeypatch.setattr(video_job, "video_tmp_root", lambda: root)
    return root


@pytest.fixture
def fake_ff(monkeypatch):
    """probe / moov / audio probe / poster / the join without ffmpeg."""
    state: dict[str, Any] = {"joins": [], "frames": None}

    def probe(p, tools=None):
        if p.name == "clip.mp4":
            return {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768, "duration_s": 4.0,
                    "size": p.stat().st_size}
        return {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768,
                "duration_s": state["frames"] / 24, "size": p.stat().st_size}

    def probe_audio(p, tools=None):
        return {"codec": "aac", "sample_rate": 48000, "channels": 1, "duration_s": state["frames"] / 24}

    def poster(mp4, png, tools=None):
        from PIL import Image

        Image.fromarray(imgutil.face_like_rgb(768, 768)).save(png, format="PNG")

    def join(clips, durations, w, h, fps, out, audio, ctx):
        assert all(c.is_file() for c in clips)
        state["joins"].append({"clips": len(clips), "durations": list(durations), "size": (w, h, fps),
                               "audio": audio is not None and audio.is_file()})
        out.write_bytes(b"\x00\x00\x00\x08ftyp" + b"s" * 8000)
        state["frames"] = round(story.joined_seconds(durations) * fps)
        return state["frames"]

    monkeypatch.setattr(ffmpeg, "probe", probe)
    monkeypatch.setattr(ffmpeg, "moov_before_mdat", lambda p: True)
    monkeypatch.setattr(ffmpeg, "extract_poster", poster)
    monkeypatch.setattr(story_job.av, "probe_audio", probe_audio)
    monkeypatch.setattr(story_job, "join_clips", join)
    return state


@pytest.fixture
def srt(tmp_root):
    repo = FakeRepo()
    storage = FakeStorage()
    for n, key in enumerate(KEYS.values()):
        storage.objects[key] = (imgutil.encode(imgutil.face_like_rgb(900 - 100 * n, 700), "WEBP"), "image/webp")
    vrepo = StoryRepo(repo)
    rt = Runtime(repo=repo, storage=storage, engine=None, faces=None, progress_interval=0.0,
                 video_engine=RecordingEngine(), video_repo=lambda _rt: vrepo)
    rt.vrepo = vrepo  # type: ignore[attr-defined]
    rt.tts_engine = FakeTts()
    return rt


def add_story(rt, *, n: int = 3, video: dict[str, Any] | None = None, scenes: Any = "default", claimed=True,
              job: dict[str, Any] | None = None):
    v = {"id": VID, "user_id": USER, "character_id": CHAR, "source_kind": "generation_image",
         "source_generation_id": G, "source_image_id": IMGS[0], "source_photo_id": None,
         "source_storage_key": KEYS[IMGS[0]], "prompt": "", "duration_s": story.duration_s(n), "motion": "auto",
         "aspect": "square", "seed": 7, "settings": {}, "status": "queued", "stage": "queued", "progress": 0,
         "kind": "story", "voice": None}
    v.update(video or {})
    rt.repo.videos[v["id"]] = v
    rt.vrepo.scenes[v["id"]] = ([{"generationId": G, "imageId": IMGS[i], "motion": f"SENTINEL motion {i + 1}",
                                   "camera": ["zoom_in", "pan_left", "auto"][i]} for i in range(n)]
                                 if scenes == "default" else scenes)
    j = {"id": VJOB, "type": "generate_story", "status": "running" if claimed else "waiting",
         "payload": {"videoId": v["id"], "characterId": CHAR}, "attempts": 1 if claimed else 0, "max_attempts": 3,
         "request_id": "req-s", "locked_by": rt.repo.worker_id if claimed else None}
    j.update(job or {})
    rt.repo.jobs[j["id"]] = j
    return dict(j)


def keys():
    base = f"u/{USER}/c/{CHAR}/vid/{VID}/"
    return base + "video.mp4", base + "poster.webp", base + "poster-thumb.webp"


# ------------------------------------------------------------------ wiring
def test_the_worker_dispatches_story_jobs():
    assert HANDLERS["generate_story"] is story_job.process_story
    assert FAILERS["generate_story"] is video_job.fail


# ------------------------------------------------------------------ success
def test_three_scenes_render_in_order_and_join_into_one_video(srt, fake_ff, tmp_root):
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    eng = srt.video_engine
    assert eng.prompts == ["SENTINEL motion 1", "SENTINEL motion 2", "SENTINEL motion 3"]
    assert [r.camera for r in eng.requests] == ["zoom_in", "pan_left", "auto"]
    assert [r.duration_s for r in eng.requests] == [story.CLIP_S] * 3
    assert [r.seed for r in eng.requests] == [7, 8, 9]
    assert eng.requests[0].aspect == "square" and {r.aspect for r in eng.requests[1:]} == {"source"}
    assert eng.sizes[1:] == [(768, 768), (768, 768)]  # every later image is cropped to scene 1's size first
    assert fake_ff["joins"] == [{"clips": 3, "durations": [4.0, 4.0, 4.0], "size": (768, 768, 24), "audio": False}]
    mp4, poster, thumb = keys()
    assert {mp4, poster, thumb} <= set(srt.storage.objects)
    assert srt.storage.objects[mp4][1] == "video/mp4"
    v = srt.repo.videos[VID]
    assert v["status"] == "succeeded" and v["progress"] == 100 and v["engine"] == "fake@1"
    assert v["duration_s"] == 12 and v["frames"] == round(11.2 * 24) and v["duration_ms"] == round(v["frames"] * 1000 / 24)
    assert v["audio_duration_ms"] is None and v["tts_engine"] is None
    assert srt.vrepo.finish_sql == story_job.FINISH_STORY_SQL
    assert srt.repo.jobs[VJOB]["result"]["scenes"] == 3
    assert srt.tts_engine.calls == []  # no voiceover: the voice engine is never called
    assert srt.vrepo.touches >= 4  # after every scene, and before the upload
    assert list(tmp_root.iterdir()) == []


def test_progress_walks_the_scenes_and_never_goes_down(srt, fake_ff):
    story_job.process_story(srt, add_story(srt))
    values = [p for _, p in srt.vrepo.writes]
    stages = [s for s, _ in srt.vrepo.writes]
    assert values == sorted(values)
    assert stages[0] == "preparing" and "loading_model" in stages and stages[-1] == "uploading"
    assert "speaking" not in stages
    for k in (1, 2, 3):  # every scene's start shows up on the bar
        assert story_policy.scene_progress(k, 3, 0.0) in values


def test_a_voiceover_is_spoken_once_and_mixed_in(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, n=2, video={"prompt": SCRIPT, "voice": "en_us_male"}))
    assert res.status == "succeeded", res.failure
    assert srt.tts_engine.calls == [(SCRIPT, "en_us_male")]
    assert fake_ff["joins"][0]["audio"] is True and fake_ff["joins"][0]["clips"] == 2
    v = srt.repo.videos[VID]
    assert v["tts_engine"] == "faketts@1" and v["audio_duration_ms"] > 300 and v["duration_s"] == 8
    stages = [s for s, _ in srt.vrepo.writes]
    assert stages.index("speaking") < stages.index("loading_model")


def test_logs_never_carry_a_motion_line_or_the_script(srt, fake_ff, capsys):
    story_job.process_story(srt, add_story(srt, video={"prompt": SCRIPT, "voice": "en_us_female"}))
    out = capsys.readouterr()
    assert "SENTINEL" not in out.out + out.err
    assert "scene_ready" in out.out + out.err


# ------------------------------------------------------------------ one scene fails: the whole story fails
def test_a_failing_scene_fails_the_story_with_its_number_and_uploads_nothing(srt, fake_ff):
    srt.video_engine = RecordingEngine(fault_on=2, fault=vapi.EngineFailed("encode_failed"))
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed"
    assert res.failure.code == "INTERNAL" and res.failure.message.startswith("Scene 2 of 3: ")
    v = srt.repo.videos[VID]
    assert v["status"] == "failed" and v["error_message"].startswith("Scene 2 of 3")
    assert srt.video_engine.calls == 2 and fake_ff["joins"] == []  # scene 3 never starts, nothing is joined
    assert not [k for k in srt.storage.objects if "/vid/" in k]


def test_a_scene_timeout_is_retried_and_the_story_goes_back_to_queued(srt, fake_ff):
    srt.video_engine = RecordingEngine(fault_on=1, fault=vapi.VideoTimeout())
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.retryable
    assert srt.repo.jobs[VJOB]["status"] == "waiting" and srt.repo.videos[VID]["status"] == "queued"


def test_a_scene_with_a_bad_clip_is_output_invalid(srt, fake_ff, monkeypatch):
    real = ffmpeg.probe
    monkeypatch.setattr(ffmpeg, "probe", lambda p, tools=None: {**real(p), "codec": "vp9"})
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and res.failure.message.startswith("Scene 1 of 3: ")


def test_a_deleted_scene_image_is_final_before_any_clip(srt, fake_ff):
    del srt.vrepo.sources[IMGS[1]]
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and res.failure.code == "SOURCE_MISSING"
    assert res.failure.message.startswith("Scene 2 of 3")
    assert srt.video_engine.calls == 0


def test_a_scene_download_error_is_retried(srt, fake_ff):
    srt.storage.fail_get = True
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR" and srt.video_engine.calls == 0


@pytest.mark.parametrize("scenes", [None, [], "x", [{"imageId": "nope"}]])
def test_a_tampered_scene_list_is_final(srt, fake_ff, scenes):
    res = story_job.process_story(srt, add_story(srt, scenes=scenes))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"
    assert srt.video_engine.calls == 0


def test_an_unsupported_camera_is_final_before_any_download(srt, fake_ff):
    srt.video_engine = RecordingEngine(capabilities=vapi.LEGACY_CAPABILITIES)  # the five V2 motions only
    srt.storage.fail_get = True  # would fail with STORAGE_ERROR if anything were downloaded
    scenes = [{"generationId": G, "imageId": IMGS[0], "motion": "m", "camera": "zoom_in"},
              {"generationId": G, "imageId": IMGS[1], "motion": "m", "camera": "orbit_left"}]
    res = story_job.process_story(srt, add_story(srt, scenes=scenes))
    assert res.status == "failed" and res.failure.reason == "unsupported_setting"
    assert srt.video_engine.calls == 0


def test_other_kinds_on_a_story_job_are_final(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, video={"kind": "animate"}))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"


def test_a_story_row_on_an_animate_job_is_final(srt, fake_ff):
    res = video_job.process_video(srt, add_story(srt, job={"type": "generate_video"}))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"


def test_engines_not_loaded_is_retryable(srt, fake_ff):
    srt.video_engine = None
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"


def test_a_voiceover_without_a_voice_engine_is_retryable(srt, fake_ff):
    srt.tts_engine = None
    res = story_job.process_story(srt, add_story(srt, video={"prompt": SCRIPT, "voice": "en_us_female"}))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"


def test_an_unknown_voice_is_final_and_no_clip_is_made(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, video={"prompt": SCRIPT, "voice": "zira"}))
    assert res.status == "failed" and res.failure.code == "VOICE_UNAVAILABLE"
    assert srt.video_engine.calls == 0


def test_canceled_before_the_claim_is_skipped(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, video={"status": "canceled"}))
    assert res.status == "skipped" and srt.video_engine.calls == 0


def test_a_delete_during_the_scenes_uploads_nothing(srt, fake_ff):
    def gone():
        srt.repo.videos.pop(VID, None)

    eng = RecordingEngine()
    orig = eng.make_video

    def make(*a, **k):
        out = orig(*a, **k)
        gone()
        return out

    eng.make_video = make  # type: ignore[method-assign]
    srt.video_engine = eng
    with pytest.raises(LostLock):
        story_job.process_story(srt, add_story(srt))
    assert not [k for k in srt.storage.objects if "/vid/" in k]


# ------------------------------------------------------------------ pure rules
def test_the_deadline_grows_with_the_scenes():
    assert story_policy.story_deadline_s(2, False) == 2 * story_policy.STORY_CLIP_BUDGET_S + story_policy.STORY_JOIN_S
    assert story_policy.story_deadline_s(6, True) == 6 * 300 + 120 + 120
    assert story_policy.max_story_job_s() == 2160


def test_scene_progress_stays_inside_the_render_span_and_rises():
    values = [story_policy.scene_progress(k, 4, f) for k in range(1, 5) for f in (0.0, 0.5, 1.0)]
    assert values == sorted(values)
    assert values[0] == story_policy.RENDER_START and values[-1] == story_policy.RENDER_END
    assert story_policy.speaking_progress(1.0) < story_policy.RENDER_START
    assert story_policy.RENDER_END <= story_policy.joining_progress(0.5) < story_policy.UPLOADING
    with pytest.raises(ValueError):
        story_policy.scene_progress(5, 4, 0.0)


@pytest.mark.parametrize("seconds, s", [(7.6, 8), (11.2, 12), (22.0, 22), (0.5, 2), (99, 40)])
def test_final_duration(seconds, s):
    assert story_policy.duration_s(seconds) == s
