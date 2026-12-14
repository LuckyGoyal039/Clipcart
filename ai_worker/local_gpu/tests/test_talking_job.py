"""generate_talking jobs (clipcart_local.talking_job) with fakes: no DB, no storage, no SAPI. The `ffmpeg`-marked
test runs the real tones voice and the real audiopulse engine end to end (still no DB)."""

from __future__ import annotations

import math
from typing import Any

import pytest
from conftest import CHAR, USER, FakeRepo, FakeStorage
from test_video_job import SRC_KEY, VID, VJOB, FakeVideoRepo, _Conn

import imgutil
from clipcart_core.talking import api as tapi
from clipcart_core.talking.tones import TonesTts
from clipcart_core.talking.wav import write_pcm16
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg
from clipcart_local import talking_job, talking_policy, video_job
from clipcart_local.db import LostLock
from clipcart_local.worker import Runtime

SCRIPT = "SENTINEL script: hello there, friends of the talking test"


class FakeTts:
    name = "faketts"
    version = "1"
    needs_gpu = False

    def __init__(self, fault: BaseException | None = None, pcm: bytes | None = None) -> None:
        self.fault = fault
        self.pcm = pcm
        self.calls: list[tuple[str, str]] = []

    def check(self):
        return None

    def voices(self):
        return ()

    def speak(self, text, voice, settings, out_path, ctx):
        self.calls.append((text, voice))
        ctx.on_progress("speaking", 0.0)
        if self.fault is not None:
            raise self.fault
        if self.pcm is not None:
            write_pcm16(out_path, self.pcm, 22050)
            return tapi.AudioFile(out_path, 22050, 1, len(self.pcm) // 2 * 1000 // 22050)
        a = TonesTts().speak(text, voice, settings, out_path, ctx)
        ctx.on_progress("speaking", 1.0)
        return a


class FakeTalker:
    name = "faketalk"
    version = "1"
    needs_gpu = False

    def __init__(self, fault: Exception | None = None, during=None) -> None:
        self.fault = fault
        self.during = during
        self.calls = 0
        self.last: tapi.TalkingSettings | None = None

    def check(self):
        return None

    def load(self):
        return None

    def unload(self):
        return None

    def plan(self, src_w, src_h, aspect, audio_ms, seed):
        frames = max(2, math.ceil(audio_ms * 25 / 1000))
        self.last = tapi.TalkingSettings(width=768, height=768, fps=25, frames=frames, audio_ms=audio_ms, seed=seed)
        return self.last

    def animate_talking(self, image, wav, settings, out_path, ctx):
        self.calls += 1
        assert wav.is_file()
        for i in range(1, 6):
            ctx.on_progress("rendering", i / 5)
        if self.during:
            self.during()
        if self.fault is not None:
            raise self.fault
        out_path.write_bytes(b"\x00\x00\x00\x08ftyp" + b"x" * 5000)
        return vapi.VideoFile(out_path, settings.width, settings.height, settings.fps, settings.frames,
                              round(settings.frames * 1000 / settings.fps))


@pytest.fixture
def tmp_root(monkeypatch, tmp_path):
    root = tmp_path / "video-tmp"
    monkeypatch.setattr(video_job, "video_tmp_root", lambda: root)
    return root


@pytest.fixture
def fake_av(monkeypatch, trt):
    """probe / moov / audio probe / poster without ffmpeg, matching what the fake talker planned."""
    state: dict[str, Any] = {"audio": "ok"}

    def probe(p, tools=None):
        s = trt.talking_engine.last
        return {"codec": "h264", "pix_fmt": "yuv420p", "width": s.width, "height": s.height,
                "duration_s": s.frames / s.fps, "size": p.stat().st_size}

    def probe_audio(p, tools=None):
        if state["audio"] is None:
            return None
        s = trt.talking_engine.last
        return {"codec": "aac", "sample_rate": 48000, "channels": 1, "duration_s": s.frames / s.fps}

    def poster(mp4, png, tools=None):
        from PIL import Image

        Image.fromarray(imgutil.face_like_rgb(768, 768)).save(png, format="PNG")

    monkeypatch.setattr(ffmpeg, "probe", probe)
    monkeypatch.setattr(ffmpeg, "moov_before_mdat", lambda p: True)
    monkeypatch.setattr(ffmpeg, "extract_poster", poster)
    monkeypatch.setattr(talking_job.av, "probe_audio", probe_audio)
    return state


@pytest.fixture
def trt(tmp_root):
    repo = FakeRepo()
    storage = FakeStorage()
    storage.objects[SRC_KEY] = (imgutil.encode(imgutil.face_like_rgb(900, 700), "WEBP"), "image/webp")
    vrepo = FakeVideoRepo(repo)
    rt = Runtime(repo=repo, storage=storage, engine=None, faces=None, progress_interval=0.0,
                 video_repo=lambda _rt: vrepo)
    rt.vrepo = vrepo  # type: ignore[attr-defined]
    rt.tts_engine = FakeTts()
    rt.talking_engine = FakeTalker()
    return rt


def add_talking(rt, *, video: dict[str, Any] | None = None, job: dict[str, Any] | None = None, claimed=True):
    v = {"id": VID, "user_id": USER, "character_id": CHAR, "source_kind": "generation_image",
         "source_generation_id": "g1", "source_image_id": "img-1", "source_photo_id": None,
         "source_storage_key": SRC_KEY, "prompt": SCRIPT, "duration_s": 4, "motion": "auto",
         "aspect": "square", "seed": 5, "settings": {}, "status": "queued", "stage": "queued", "progress": 0,
         "kind": "talking", "voice": "en_us_female"}
    v.update(video or {})
    rt.repo.videos[v["id"]] = v
    j = {"id": VJOB, "type": "generate_talking", "status": "running" if claimed else "waiting",
         "payload": {"videoId": v["id"], "characterId": CHAR}, "attempts": 1 if claimed else 0, "max_attempts": 3,
         "request_id": "req-t", "locked_by": rt.repo.worker_id if claimed else None}
    j.update(job or {})
    rt.repo.jobs[j["id"]] = j
    return dict(j)


def keys():
    base = f"u/{USER}/c/{CHAR}/vid/{VID}/"
    return base + "video.mp4", base + "poster.webp", base + "poster-thumb.webp"


# ------------------------------------------------------------------ success
def test_success_uploads_three_objects_and_records_the_audio(trt, fake_av, tmp_root):
    job = add_talking(trt)
    res = talking_job.process_talking(trt, job)
    assert res.status == "succeeded"
    mp4, poster, thumb = keys()
    assert set(trt.storage.objects) == {SRC_KEY, mp4, poster, thumb}  # no speech.wav is stored
    assert trt.storage.objects[mp4][1] == "video/mp4"
    assert trt.storage.objects[poster][1] == trt.storage.objects[thumb][1] == "image/webp"
    v = trt.repo.videos[VID]
    s = trt.talking_engine.last
    assert v["status"] == "succeeded" and v["stage"] == "done" and v["progress"] == 100
    assert v["engine"] == "faketalk@1" and v["tts_engine"] == "faketts@1"
    assert v["audio_duration_ms"] == s.audio_ms > 300
    assert v["duration_s"] == math.ceil(s.audio_ms / 1000)
    assert (v["fps"], v["frames"]) == (25, s.frames)
    j = trt.repo.jobs[VJOB]
    assert j["status"] == "done" and j["result"]["ttsEngine"] == "faketts@1" and j["result"]["audioMs"] == s.audio_ms
    assert trt.tts_engine.calls == [(SCRIPT, "en_us_female")]
    assert list(tmp_root.iterdir()) == []


def test_progress_passes_speaking_and_never_goes_down(trt, fake_av):
    talking_job.process_talking(trt, add_talking(trt))
    stages = [s for s, _ in trt.vrepo.writes]
    values = [p for _, p in trt.vrepo.writes]
    assert values == sorted(values)
    assert stages[0] == "preparing" and "speaking" in stages and "rendering" in stages and stages[-1] == "uploading"
    assert stages.index("speaking") < stages.index("loading_model") < stages.index("rendering")


def test_progress_writes_are_throttled(trt, fake_av):
    trt.progress_interval = 1.0
    trt.clock = lambda: 0.0
    talking_job.process_talking(trt, add_talking(trt))
    assert len(trt.vrepo.writes) == 2


def test_logs_never_carry_the_script(trt, fake_av, capsys):
    talking_job.process_talking(trt, add_talking(trt))
    out = capsys.readouterr()
    assert "SENTINEL" not in out.out + out.err
    assert "speech_ready" in out.out + out.err


def test_the_script_is_cleaned_before_tts(trt, fake_av):
    talking_job.process_talking(trt, add_talking(trt, video={"prompt": "Café [[x]]\tnow​!"}))
    assert trt.tts_engine.calls == [("Café x now!", "en_us_female")]


# ------------------------------------------------------------------ wrong rows and sources
def test_an_animate_row_on_a_talking_job_is_final(trt, fake_av):
    res = talking_job.process_talking(trt, add_talking(trt, video={"kind": "animate", "voice": None}))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"
    assert trt.tts_engine.calls == [] and trt.repo.videos[VID]["status"] == "failed"


def test_a_row_without_kind_is_final(trt, fake_av):
    video = add_talking(trt)
    del trt.repo.videos[VID]["kind"]
    res = talking_job.process_talking(trt, video)
    assert res.failure.reason == "invalid_payload"


def test_bad_payload_and_missing_video(trt, fake_av):
    res = talking_job.process_talking(trt, add_talking(trt, job={"payload": {"videoId": "nope"}}))
    assert res.failure.reason == "invalid_payload"
    trt.repo.jobs.clear()
    trt.repo.videos.clear()
    job = add_talking(trt)
    del trt.repo.videos[VID]
    assert talking_job.process_talking(trt, job).failure.reason == "video_missing"


def test_deleted_source_row_fails_without_downloading(trt, fake_av):
    gets: list = []
    trt.storage.get = lambda key: gets.append(key)  # type: ignore[method-assign]
    res = talking_job.process_talking(trt, add_talking(trt, video={"source_image_id": None}))
    assert res.failure.code == "SOURCE_MISSING" and gets == [] and trt.tts_engine.calls == []


def test_canceled_before_the_claim_is_skipped(trt, fake_av):
    res = talking_job.process_talking(trt, add_talking(trt, video={"status": "canceled"}))
    assert res.status == "skipped" and trt.tts_engine.calls == []


def test_engines_not_loaded_is_retryable(trt, fake_av):
    trt.tts_engine = None
    res = talking_job.process_talking(trt, add_talking(trt))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"
    assert trt.repo.videos[VID]["status"] == "queued"


# ------------------------------------------------------------------ final failures (attempt 1, no retry)
def _final(trt, res, code, reason=None):
    assert res.status == "failed" and res.failure.code == code and not res.failure.retryable
    if reason:
        assert res.failure.reason == reason
    v = trt.repo.videos[VID]
    assert v["status"] == "failed" and v["error_code"] == code
    assert trt.repo.jobs[VJOB]["status"] == "failed"


def test_an_empty_wav_is_no_speech(trt, fake_av):
    trt.tts_engine = FakeTts(pcm=b"")
    _final(trt, talking_job.process_talking(trt, add_talking(trt)), "NO_SPEECH", "empty_audio")
    assert trt.talking_engine.calls == 0


def test_a_silent_wav_is_no_speech(trt, fake_av):
    trt.tts_engine = FakeTts(pcm=b"\x00\x00" * 22050)
    _final(trt, talking_job.process_talking(trt, add_talking(trt)), "NO_SPEECH", "silent_audio")


def test_speech_over_three_minutes_is_too_long(trt, fake_av):
    script = " ".join(["9"] * 600)  # 1199 code points, about 222 s with the tones voice
    _final(trt, talking_job.process_talking(trt, add_talking(trt, video={"prompt": script})), "SCRIPT_TOO_LONG")


def test_an_unknown_voice_is_final(trt, fake_av):
    _final(trt, talking_job.process_talking(trt, add_talking(trt, video={"voice": "en_gb_robot"})), "VOICE_UNAVAILABLE")
    assert trt.tts_engine.calls == []


def test_a_voice_missing_on_this_machine_is_final(trt, fake_av):
    trt.tts_engine = FakeTts(fault=tapi.VoiceUnavailable("voice_missing"))
    _final(trt, talking_job.process_talking(trt, add_talking(trt)), "VOICE_UNAVAILABLE", "voice_missing")


@pytest.mark.parametrize("script", ["مرحبا", "\U0001F600\U0001F600", "a‮b", "   "])
def test_an_invalid_script_is_final_and_never_spoken(trt, fake_av, script):
    _final(trt, talking_job.process_talking(trt, add_talking(trt, video={"prompt": script})), "VALIDATION_FAILED",
           "invalid_script")
    assert trt.tts_engine.calls == []


def test_a_tts_failure_is_final(trt, fake_av):
    trt.tts_engine = FakeTts(fault=vapi.EngineFailed("tts_failed", "The voice could not be made."))
    _final(trt, talking_job.process_talking(trt, add_talking(trt)), "INTERNAL", "tts_failed")


def test_an_mp4_without_audio_is_output_invalid(trt, fake_av):
    fake_av["audio"] = None
    _final(trt, talking_job.process_talking(trt, add_talking(trt)), "INTERNAL", "output_invalid")
    assert set(trt.storage.objects) == {SRC_KEY}


# ------------------------------------------------------------------ retries
def test_a_tts_timeout_is_retried_and_the_video_goes_back_to_queued(trt, fake_av):
    trt.tts_engine = FakeTts(fault=vapi.VideoTimeout("tts_timeout"))
    res = talking_job.process_talking(trt, add_talking(trt))
    assert res.status == "waiting" and res.failure.code == "TIMEOUT"
    assert trt.repo.videos[VID]["status"] == "queued" and trt.repo.jobs[VJOB]["status"] == "waiting"


def test_an_unavailable_tts_on_the_last_attempt_is_final(trt, fake_av):
    trt.tts_engine = FakeTts(fault=vapi.EngineUnavailable("sapi_unavailable"))
    res = talking_job.process_talking(trt, add_talking(trt, job={"attempts": 3}))
    assert res.status == "failed" and res.failure.code == "ENGINE_UNAVAILABLE"


def test_ctrl_c_in_tts_propagates_and_leaves_no_tmp(trt, fake_av, tmp_root):
    trt.tts_engine = FakeTts(fault=KeyboardInterrupt())
    with pytest.raises(KeyboardInterrupt):
        talking_job.process_talking(trt, add_talking(trt))
    assert list(tmp_root.iterdir()) == []
    assert trt.repo.videos[VID]["status"] == "running"  # the worker's release puts it back to queued


# ------------------------------------------------------------------ lost lock
def test_cancel_during_render_uploads_nothing(trt, fake_av):
    def cancel():
        trt.repo.videos[VID]["status"] = "canceled"

    trt.talking_engine = FakeTalker(during=cancel)
    with pytest.raises(LostLock):
        talking_job.process_talking(trt, add_talking(trt))
    assert set(trt.storage.objects) == {SRC_KEY}


def test_delete_between_upload_and_finish_removes_the_three_keys(trt, fake_av):
    def gone():
        del trt.repo.videos[VID]

    trt.vrepo.before_finish = gone
    with pytest.raises(LostLock):
        talking_job.process_talking(trt, add_talking(trt))
    assert set(trt.storage.objects) == {SRC_KEY}


# ------------------------------------------------------------------ policy and SQL
def test_talking_progress_mapping():
    p = talking_policy.talking_progress
    assert [p(s) for s in ("queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done")] == \
        [0, 2, 4, 15, 16, 92, 100]
    assert p("speaking", 100) == 14 and p("rendering", 100) == 90 and p("rendering", 50) == 53
    with pytest.raises(ValueError):
        p("generating")
    assert tuple(talking_policy.TALKING_STAGE_START) == tapi.STAGES


@pytest.mark.parametrize(("ms", "s"), [(1, 1), (300, 1), (1000, 1), (1001, 2), (59_999, 60), (60_000, 60), (90_000, 90),
                                       (179_001, 180), (180_000, 180), (240_000, 180)])
def test_final_duration(ms, s):
    assert talking_policy.duration_s(ms) == s


def test_talking_sql_is_v2_sql_plus_the_talking_columns():
    from clipcart_local import videos_db as V

    norm = lambda s: " ".join(s.split())  # noqa: E731
    assert "status, kind, voice FROM videos" in norm(V.LOAD_VIDEO_SQL)
    f = norm(V.FINISH_TALKING_SQL)
    assert f == norm(V.FINISH_VIDEO_SQL).replace(
        "gpu_type = %(gpu_type)s,",
        "gpu_type = %(gpu_type)s, audio_duration_ms = %(audio_duration_ms)s, tts_engine = %(tts_engine)s, "
        "duration_s = %(duration_s)s,")
    assert f.endswith("WHERE id = %(vid)s AND status = 'running'")


def test_finish_passes_the_talking_sql(trt, fake_av):
    from clipcart_local.videos_db import FINISH_TALKING_SQL

    talking_job.process_talking(trt, add_talking(trt))
    assert trt.vrepo.finish_sql == FINISH_TALKING_SQL


def test_video_repo_finish_uses_the_given_sql_and_raises_lost_lock_on_zero_rows():
    from types import SimpleNamespace

    from clipcart_local.videos_db import FINISH_TALKING_SQL, VideoRepo

    conn = _Conn()
    VideoRepo(conn, "w").finish_success({"id": "j"}, VID, {"jobResult": {}, "video": {}}, sql=FINISH_TALKING_SQL)
    assert conn.sql[-1][0] == FINISH_TALKING_SQL
    conn.execute = lambda sql, params=None: SimpleNamespace(rowcount=0)  # type: ignore[method-assign]
    with pytest.raises(LostLock):
        VideoRepo(conn, "w").finish_success({"id": "j"}, VID, {"jobResult": {}, "video": {}}, sql=FINISH_TALKING_SQL)


def test_a_partial_upload_is_deleted_and_retried(trt, fake_av):
    puts: list = []
    real_put = trt.storage.put

    def put(key, body, ctype):
        if puts:
            from clipcart_local.storage import StorageError

            raise StorageError("boom")
        puts.append(key)
        real_put(key, body, ctype)

    trt.storage.put = put  # type: ignore[method-assign]
    res = talking_job.process_talking(trt, add_talking(trt))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert set(trt.storage.objects) == {SRC_KEY}  # the mp4 that did go up was removed again


def test_progress_writes_touch_the_heartbeat(trt, fake_av):
    beats: list = []
    trt.alive = lambda: beats.append(1)
    talking_job.process_talking(trt, add_talking(trt))
    assert len(beats) == len(trt.vrepo.writes) > 0


# ------------------------------------------------------------------ real tones + audiopulse (no DB)
@pytest.mark.ffmpeg
def test_real_tones_and_audiopulse_end_to_end(trt, tmp_root):
    from clipcart_core.talking.audiopulse import AudioPulseEngine

    talker = AudioPulseEngine()
    talker.check()
    trt.tts_engine = TonesTts()
    trt.talking_engine = talker
    res = talking_job.process_talking(trt, add_talking(trt))
    assert res.status == "succeeded", res.failure
    v = trt.repo.videos[VID]
    assert v["engine"] == "audiopulse@1" and v["tts_engine"] == "tones@1" and (v["width"], v["height"]) == (576, 576)
    assert v["frames"] == math.ceil(v["audio_duration_ms"] * 25 / 1000)
    assert list(tmp_root.iterdir()) == []


def test_a_talking_row_on_an_animate_job_is_final(trt, fake_av):
    from test_video_job import FakeVideoEngine

    trt.video_engine = FakeVideoEngine()
    res = video_job.process_video(trt, add_talking(trt, job={"type": "generate_video"}))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"
    assert trt.video_engine.calls == 0 and trt.repo.videos[VID]["status"] == "failed"
