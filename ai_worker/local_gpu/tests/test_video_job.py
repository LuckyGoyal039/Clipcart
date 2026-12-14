"""generate_video jobs (clipcart_local.video_job) with fakes: no DB, no storage, no ffmpeg (except the
`ffmpeg`-marked end-to-end run with the real Ken Burns engine)."""

from __future__ import annotations

import io
import shutil
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from conftest import CHAR, USER, FakeRepo, FakeStorage

import imgutil
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg
from clipcart_local import policy, video_job, worker
from clipcart_local.db import LostLock, PgRepo
from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_OK, Runtime, StopFlag, run_loop

VID = "11111111-2222-4333-8444-555555555555"
VJOB = "vjob-1"
SRC_KEY = f"u/{USER}/c/{CHAR}/gen/g1/0.webp"


class FakeVideoRepo:
    """Same methods as videos_db.VideoRepo, over FakeRepo's jobs and videos dicts."""

    def __init__(self, repo: FakeRepo) -> None:
        self.repo = repo
        self.worker_id = repo.worker_id
        self.writes: list[tuple[str, int]] = []
        self.touches = 0
        self.before_finish = None  # a hook to simulate a delete between the upload and finish_success
        self.end_sources: dict[str, str] = {}  # end image/photo id -> storage key (rows that exist)
        self.events: list[str] = []

    def _own(self, job):
        return self.repo._own(job)

    def load_video(self, vid):
        v = self.repo.videos.get(vid)
        return dict(v) if v else None

    def load_end_source(self, video, ref):
        self.events.append(f"end_lookup:{ref.kind}")
        return self.end_sources.get(ref.image_id or ref.photo_id)

    def mark_started(self, vid, stage, p, engine, gpu_type):
        v = self.repo.videos.get(vid)
        if v and v["status"] in ("queued", "running"):
            v.update(status="running", stage=stage, progress=p, engine=engine, gpu_type=gpu_type)
        self.writes.append((stage, p))

    def write_progress(self, vid, stage, p):
        v = self.repo.videos.get(vid)
        if v and v["status"] == "running":
            v.update(stage=stage, progress=p)
        self.writes.append((stage, p))

    def touch(self, job, vid):
        self.touches += 1
        j = self.repo.jobs.get(job["id"])
        v = self.repo.videos.get(vid)
        if not j or j["status"] != "running" or j["locked_by"] != self.worker_id or not v or v["status"] != "running":
            raise LostLock(job["id"])

    def finish_success(self, job, vid, stats, sql=None):
        self.finish_sql = sql
        if self.before_finish:
            self.before_finish()
        j = self._own(job)
        v = self.repo.videos.get(vid)
        if not v or v["status"] != "running":
            raise LostLock(job["id"])
        j.update(status="done", result=stats["jobResult"])
        v.update(status="succeeded", stage="done", progress=100, **stats["video"])

    def finish_failure(self, job, vid, failure, delay):
        j = self._own(job)
        v = self.repo.videos.get(vid) if vid else None
        if delay is not None:
            j.update(status="waiting", locked_by=None, last_error=failure.last_error, delay=delay)
            if v and v["status"] in ("queued", "running"):
                v.update(status="queued", stage="queued", progress=0)
            return "waiting"
        j.update(status="failed", last_error=failure.last_error)
        if v and v["status"] in ("queued", "running"):
            v.update(status="failed", error_code=failure.code, error_message=failure.message)
        return "failed"

    def finish_skipped(self, job, why):
        self._own(job).update(status="done", result={"skipped": why})


class FakeVideoEngine:
    name = "fake"
    version = "1"
    needs_gpu = False

    def __init__(self, fault: Exception | None = None, capabilities: vapi.VideoCapabilities = vapi.FULL_CAPABILITIES) -> None:
        self.fault = fault
        self.calls = 0
        self.capabilities = capabilities
        self.requests: list[vapi.VideoRequest] = []

    def check(self):
        return None

    def load(self):
        return None

    def unload(self):
        return None

    def plan(self, src_w, src_h, req):
        self.requests.append(req)
        motion = vapi.CAMERA_TO_MOTION[req.camera]
        return vapi.VideoSettings(width=768, height=768, fps=24, frames=24 * req.duration_s, duration_s=req.duration_s,
                                  motion="zoom_in" if motion == "auto" else motion, seed=req.seed, camera=req.camera,
                                  intensity=req.intensity, end_image=req.end_image)

    def make_video(self, image, prompt, settings, out_path, ctx):
        self.calls += 1
        for i in range(1, 6):
            ctx.on_progress("rendering", i / 5)
        if self.fault is not None:
            raise self.fault
        out_path.write_bytes(b"\x00\x00\x00\x08ftyp" + b"x" * 5000)
        return vapi.VideoFile(out_path, settings.width, settings.height, settings.fps, settings.frames,
                              round(settings.frames * 1000 / settings.fps))


GOOD_PROBE = {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768, "duration_s": 3.0, "size": 5012}


@pytest.fixture
def no_ffmpeg(monkeypatch):
    """probe / moov check / poster without ffmpeg (the fake engine writes a stand-in file)."""
    state = {"probe": dict(GOOD_PROBE), "faststart": True}
    monkeypatch.setattr(ffmpeg, "probe", lambda p, tools=None: dict(state["probe"]))
    monkeypatch.setattr(ffmpeg, "moov_before_mdat", lambda p: state["faststart"])

    def poster(mp4, png, tools=None):
        from PIL import Image

        Image.fromarray(imgutil.face_like_rgb(768, 768)).save(png, format="PNG")

    monkeypatch.setattr(ffmpeg, "extract_poster", poster)
    return state


@pytest.fixture
def tmp_root(monkeypatch, tmp_path):
    root = tmp_path / "video-tmp"
    monkeypatch.setattr(video_job, "video_tmp_root", lambda: root)
    return root


@pytest.fixture
def vrt(tmp_root):
    repo = FakeRepo()
    storage = FakeStorage()
    storage.objects[SRC_KEY] = (imgutil.encode(imgutil.face_like_rgb(900, 700), "WEBP"), "image/webp")
    vrepo = FakeVideoRepo(repo)
    rt = Runtime(repo=repo, storage=storage, engine=None, faces=None, progress_interval=0.0,
                 video_engine=FakeVideoEngine(), video_repo=lambda _rt: vrepo)
    rt.vrepo = vrepo  # type: ignore[attr-defined]
    return rt


def add_video(rt, *, video: dict[str, Any] | None = None, job: dict[str, Any] | None = None, claimed=True):
    v = {"id": VID, "user_id": USER, "character_id": CHAR, "source_kind": "generation_image",
         "source_generation_id": "g1", "source_image_id": "img-1", "source_photo_id": None,
         "source_storage_key": SRC_KEY, "prompt": "a secret prompt", "duration_s": 3, "motion": "auto",
         "aspect": "square", "seed": 5, "settings": {}, "status": "queued", "stage": "queued", "progress": 0}
    v.update(video or {})
    rt.repo.videos[v["id"]] = v
    j = {"id": VJOB, "type": "generate_video", "status": "running" if claimed else "waiting",
         "payload": {"videoId": v["id"], "characterId": CHAR}, "attempts": 1 if claimed else 0, "max_attempts": 3,
         "request_id": "req-v", "locked_by": rt.repo.worker_id if claimed else None}
    j.update(job or {})
    rt.repo.jobs[j["id"]] = j
    return dict(j)


def keys():
    base = f"u/{USER}/c/{CHAR}/vid/{VID}/"
    return base + "video.mp4", base + "poster.webp", base + "poster-thumb.webp"


# ------------------------------------------------------------------ success
def test_success_uploads_three_objects_and_finishes(vrt, no_ffmpeg, tmp_root):
    job = add_video(vrt)
    res = video_job.process_video(vrt, job)
    assert res.status == "succeeded"
    mp4, poster, thumb = keys()
    assert vrt.storage.objects[mp4][1] == "video/mp4"
    assert vrt.storage.objects[poster][1] == "image/webp" and vrt.storage.objects[thumb][1] == "image/webp"
    from PIL import Image

    with Image.open(io.BytesIO(vrt.storage.objects[thumb][0])) as im:
        assert max(im.size) == 256
    v = vrt.repo.videos[VID]
    assert v["status"] == "succeeded" and v["stage"] == "done" and v["progress"] == 100
    assert (v["storage_key"], v["poster_key"], v["thumb_key"]) == (mp4, poster, thumb)
    assert (v["width"], v["height"], v["fps"], v["frames"], v["duration_ms"]) == (768, 768, 24, 72, 3000)
    assert v["size_bytes"] == len(vrt.storage.objects[mp4][0]) and v["engine"] == "fake@1"
    j = vrt.repo.jobs[VJOB]
    assert j["status"] == "done" and j["result"]["videoId"] == VID and j["result"]["engine"] == "fake@1"
    assert vrt.vrepo.touches == 1
    assert list(tmp_root.iterdir()) == []  # the temp dir is gone


def test_progress_never_goes_down_and_ends_at_uploading(vrt, no_ffmpeg):
    job = add_video(vrt)
    video_job.process_video(vrt, job)
    values = [p for _, p in vrt.vrepo.writes]
    assert values == sorted(values)
    stages = [s for s, _ in vrt.vrepo.writes]
    assert stages[0] == "preparing" and "rendering" in stages and stages[-1] == "uploading"


def test_progress_writes_are_throttled(vrt, no_ffmpeg):
    vrt.progress_interval = 1.0
    vrt.clock = lambda: 0.0  # every update inside one window
    job = add_video(vrt)
    video_job.process_video(vrt, job)
    assert len(vrt.vrepo.writes) == 2  # the first write and the flush before the upload


def test_logs_never_carry_the_prompt(vrt, no_ffmpeg, capsys):
    job = add_video(vrt)
    video_job.process_video(vrt, job)
    out = capsys.readouterr()
    assert "a secret prompt" not in out.out + out.err


# ------------------------------------------------------------------ source checks
@pytest.mark.parametrize("video", [
    {"source_image_id": None},
    {"source_kind": "character_photo", "source_image_id": None, "source_generation_id": None, "source_photo_id": None},
])
def test_deleted_source_row_fails_final_without_downloading(vrt, no_ffmpeg, video):
    job = add_video(vrt, video=video)
    gets = []
    vrt.storage.get = lambda key: gets.append(key)  # type: ignore[method-assign]
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and res.failure.code == "SOURCE_MISSING"
    assert gets == [] and vrt.video_engine.calls == 0
    assert vrt.repo.videos[VID]["status"] == "failed" and vrt.repo.videos[VID]["error_code"] == "SOURCE_MISSING"


def test_source_file_missing_is_final(vrt, no_ffmpeg):
    job = add_video(vrt)
    del vrt.storage.objects[SRC_KEY]
    from clipcart_local.storage import StorageNotFound

    def get(key):
        raise StorageNotFound("NoSuchKey")

    vrt.storage.get = get  # type: ignore[method-assign]
    res = video_job.process_video(vrt, job)
    assert res.failure.code == "SOURCE_MISSING" and res.status == "failed"


def test_source_storage_error_is_retried_with_backoff(vrt, no_ffmpeg):
    job = add_video(vrt)
    vrt.storage.fail_get = True
    res = video_job.process_video(vrt, job)
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert vrt.repo.jobs[VJOB]["delay"] == timedelta(seconds=60)
    assert vrt.repo.videos[VID]["status"] == "queued" and vrt.repo.videos[VID]["progress"] == 0


@pytest.mark.parametrize(("data", "reason"), [(b"not an image", "source_unreadable"),
                                              (imgutil.encode(imgutil.face_like_rgb(40, 40), "PNG"), "source_too_small")])
def test_bad_source_is_a_final_validation_failure(vrt, no_ffmpeg, data, reason):
    job = add_video(vrt)
    vrt.storage.objects[SRC_KEY] = (data, "image/png")
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and (res.failure.code, res.failure.reason) == ("VALIDATION_FAILED", reason)


# ------------------------------------------------------------------ engine errors
@pytest.mark.parametrize(("fault", "status", "code"), [
    (vapi.VideoTimeout(), "waiting", "TIMEOUT"),
    (vapi.EngineUnavailable("ffmpeg_missing"), "waiting", "ENGINE_UNAVAILABLE"),
    (vapi.GpuOutOfMemory(), "waiting", "GPU_OUT_OF_MEMORY"),
    (vapi.EngineFailed(), "failed", "INTERNAL"),
])
def test_engine_errors_map_to_failures(vrt, no_ffmpeg, fault, status, code):
    vrt.video_engine = FakeVideoEngine(fault)
    job = add_video(vrt)
    res = video_job.process_video(vrt, job)
    assert res.status == status and res.failure.code == code
    assert vrt.repo.videos[VID]["status"] == ("queued" if status == "waiting" else "failed")
    assert not vrt.storage.objects.keys() - {SRC_KEY}


def test_third_engine_unavailable_is_final(vrt, no_ffmpeg):
    vrt.video_engine = FakeVideoEngine(vapi.EngineUnavailable("ffmpeg_missing"))
    job = add_video(vrt, job={"attempts": 3})
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and res.failure.code == "ENGINE_UNAVAILABLE"
    assert vrt.repo.videos[VID]["error_code"] == "ENGINE_UNAVAILABLE"


def test_no_engine_loaded_is_retryable(vrt, no_ffmpeg):
    vrt.video_engine = None
    res = video_job.process_video(vrt, add_video(vrt))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"


@pytest.mark.parametrize("change", [{"pix_fmt": "yuv444p"}, {"codec": "hevc"}, {"width": 770},
                                    {"duration_s": 3.5}, {"size": 60_000_000}])
def test_invalid_output_is_final(vrt, no_ffmpeg, change):
    no_ffmpeg["probe"].update(change)
    res = video_job.process_video(vrt, add_video(vrt))
    assert res.status == "failed" and (res.failure.code, res.failure.reason) == ("INTERNAL", "output_invalid")
    assert not vrt.storage.objects.keys() - {SRC_KEY}


def test_moov_after_mdat_is_invalid(vrt, no_ffmpeg):
    no_ffmpeg["faststart"] = False
    res = video_job.process_video(vrt, add_video(vrt))
    assert res.failure.reason == "output_invalid"


# ------------------------------------------------------------------ upload and lock
def test_upload_error_is_retryable(vrt, no_ffmpeg):
    vrt.storage.fail_put_suffix = "poster.webp"
    res = video_job.process_video(vrt, add_video(vrt))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert vrt.repo.videos[VID]["status"] == "queued"


def test_row_deleted_after_claim_means_lost_lock_and_no_upload(vrt, no_ffmpeg):
    job = add_video(vrt)
    real = vrt.vrepo.mark_started

    def mark_then_delete(*a):
        real(*a)
        del vrt.repo.videos[VID]  # a character delete cascades the video row, the job stays

    vrt.vrepo.mark_started = mark_then_delete
    with pytest.raises(LostLock):
        video_job.process_video(vrt, job)
    assert not vrt.storage.objects.keys() - {SRC_KEY}


def test_row_deleted_before_finish_deletes_the_uploads(vrt, no_ffmpeg):
    job = add_video(vrt)
    vrt.vrepo.before_finish = lambda: vrt.repo.videos.pop(VID)
    with pytest.raises(LostLock):
        video_job.process_video(vrt, job)
    assert not vrt.storage.objects.keys() - {SRC_KEY}  # all three keys removed again


def test_lost_lock_in_run_loop_ends_as_lost(vrt, no_ffmpeg, monkeypatch):
    add_video(vrt, claimed=False)
    vrt.vrepo.before_finish = lambda: vrt.repo.jobs[VJOB].update(locked_by="someone-else")

    def claim():
        j = vrt.repo.jobs[VJOB]
        j.update(status="running", locked_by=vrt.repo.worker_id, attempts=j["attempts"] + 1)
        return dict(j)

    monkeypatch.setattr(vrt.repo, "claim", claim)
    assert run_loop(vrt, StopFlag(), once=True) == EXIT_OK
    assert not vrt.storage.objects.keys() - {SRC_KEY}


@pytest.mark.parametrize("status", ["canceled", "succeeded", "failed"])
def test_final_video_is_skipped(vrt, no_ffmpeg, status):
    res = video_job.process_video(vrt, add_video(vrt, video={"status": status}))
    assert res.status == "skipped"
    assert vrt.repo.jobs[VJOB]["result"] == {"skipped": f"video_{status}"}
    assert vrt.video_engine.calls == 0


@pytest.mark.parametrize("payload", [{}, {"videoId": "not-a-uuid"}, {"videoId": 7}, None])
def test_malformed_payload_fails_only_the_job(vrt, no_ffmpeg, payload):
    job = add_video(vrt, job={"payload": payload})
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and res.failure.reason == "invalid_payload"
    assert vrt.repo.videos[VID]["status"] == "queued"


def test_v2_row_plans_the_motion_column_at_intensity_50(vrt, no_ffmpeg):
    res = video_job.process_video(vrt, add_video(vrt, video={"motion": "pan_left", "settings": {}}))
    assert res.status == "succeeded"
    assert vrt.video_engine.requests == [vapi.VideoRequest(aspect="square", duration_s=3, seed=5, camera="pan_left",
                                                           intensity=50)]


def test_v3_settings_reach_plan(vrt, no_ffmpeg):
    job = add_video(vrt, video={"motion": "zoom_in", "settings": {"v": 1, "camera": "dolly_in", "intensity": 70}})
    assert video_job.process_video(vrt, job).status == "succeeded"
    (req,) = vrt.video_engine.requests
    assert (req.camera, req.intensity, req.end_image) == ("dolly_in", 70, None)


@pytest.mark.parametrize("settings", [
    {"camera": "spin"}, {"intensity": -1}, {"intensity": 101}, {"intensity": 50.5}, {"intensity": "50"},
    {"intensity": True}, {"intensity": None}, {"end": [1]}, {"end": {"kind": "video"}},
    {"end": {"kind": "generation_image", "imageId": "nope"}},
    {"end": {"kind": "character_photo", "photoId": "11111111-2222-4333-8444-555555555555", "imageId": "x"}},
    "camera=static",
])
def test_malformed_settings_fail_final_before_any_download(vrt, no_ffmpeg, settings):
    gets = []
    vrt.storage.get = lambda key: gets.append(key)  # type: ignore[method-assign]
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": settings}))
    assert res.status == "failed" and (res.failure.code, res.failure.reason) == ("VALIDATION_FAILED", "invalid_payload")
    assert gets == [] and vrt.video_engine.calls == 0
    assert vrt.repo.videos[VID]["status"] == "failed"


def test_job_claimed_logs_the_controls_but_never_the_prompt(vrt, no_ffmpeg, capsys):
    video_job.process_video(vrt, add_video(vrt, video={"settings": {"v": 1, "camera": "handheld", "intensity": 80}}))
    out = capsys.readouterr()
    text = out.out + out.err
    line = next(ln for ln in text.splitlines() if "job_claimed" in ln)
    assert "handheld" in line and "80" in line and "endFrame" in line
    assert "a secret prompt" not in text


# ------------------------------------------------------------------ V3: end frame and capabilities
END_IMG = "33333333-2222-4333-8444-555555555555"
END_GEN = "44444444-2222-4333-8444-555555555555"
END_KEY = f"u/{USER}/c/{CHAR}/gen/g2/0.webp"
END_SETTINGS = {"v": 1, "camera": "dolly_in", "intensity": 70,
                "end": {"kind": "generation_image", "imageId": END_IMG, "generationId": END_GEN}}


def add_end_video(vrt, settings=None, data=None):
    vrt.vrepo.end_sources[END_IMG] = END_KEY
    vrt.storage.objects[END_KEY] = (data or imgutil.encode(imgutil.face_like_rgb(640, 640), "WEBP"), "image/webp")
    return add_video(vrt, video={"motion": "zoom_in", "settings": settings or END_SETTINGS})


def _record_gets(vrt):
    gets = []
    real = vrt.storage.get

    def get(key):
        gets.append(key)
        vrt.vrepo.events.append(f"get:{key}")
        return real(key)

    vrt.storage.get = get  # type: ignore[method-assign]
    return gets


def test_end_frame_success_downloads_both_and_plans_with_the_end_image(vrt, no_ffmpeg, capsys):
    job = add_end_video(vrt)
    gets = _record_gets(vrt)
    res = video_job.process_video(vrt, job)
    assert res.status == "succeeded"
    assert gets == [SRC_KEY, END_KEY]
    assert vrt.vrepo.events[0] == "end_lookup:generation_image"  # the lookup comes before ANY download
    (req,) = vrt.video_engine.requests
    assert (req.camera, req.intensity) == ("dolly_in", 70)
    assert req.end_image is not None and req.end_image.mode == "RGB" and req.end_image.size == (640, 640)
    assert set(vrt.storage.objects) - {SRC_KEY, END_KEY} == set(keys())
    text = "".join(capsys.readouterr())
    line = next(ln for ln in text.splitlines() if "job_claimed" in ln)
    assert "dolly_in" in line and "70" in line and "endFrame" in line and "a secret prompt" not in text


def test_end_frame_photo_kind(vrt, no_ffmpeg):
    vrt.vrepo.end_sources[END_IMG] = END_KEY
    vrt.storage.objects[END_KEY] = (imgutil.encode(imgutil.face_like_rgb(300, 300), "PNG"), "image/png")
    job = add_video(vrt, video={"settings": {"v": 1, "camera": "auto", "intensity": 50,
                                             "end": {"kind": "character_photo", "photoId": END_IMG}}})
    assert video_job.process_video(vrt, job).status == "succeeded"
    assert vrt.vrepo.events[0] == "end_lookup:character_photo"


def test_end_row_missing_fails_final_with_zero_downloads(vrt, no_ffmpeg):
    job = add_end_video(vrt)
    del vrt.vrepo.end_sources[END_IMG]  # the generation was deleted (rows gone, maybe the file too)
    gets = _record_gets(vrt)
    res = video_job.process_video(vrt, job)
    assert res.status == "failed"
    assert (res.failure.code, res.failure.reason) == ("SOURCE_MISSING", "end_source_deleted")
    assert res.failure.message == "The end image was deleted before the video started."
    assert gets == [] and vrt.video_engine.calls == 0
    assert vrt.repo.videos[VID]["error_code"] == "SOURCE_MISSING"


def test_end_file_gone_is_source_missing(vrt, no_ffmpeg):
    job = add_end_video(vrt)
    del vrt.storage.objects[END_KEY]
    from clipcart_local.storage import StorageNotFound

    real = vrt.storage.get

    def get(key):
        if key == END_KEY:
            raise StorageNotFound("NoSuchKey")
        return real(key)

    vrt.storage.get = get  # type: ignore[method-assign]
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and (res.failure.code, res.failure.reason) == ("SOURCE_MISSING", "end_source_deleted")


def test_end_storage_error_is_retried(vrt, no_ffmpeg):
    job = add_end_video(vrt)
    from clipcart_local.storage import StorageError

    real = vrt.storage.get

    def get(key):
        if key == END_KEY:
            raise StorageError("timeout")
        return real(key)

    vrt.storage.get = get  # type: ignore[method-assign]
    res = video_job.process_video(vrt, job)
    assert res.status == "waiting" and (res.failure.code, res.failure.reason) == ("STORAGE_ERROR", "end_source_download_failed")
    assert vrt.repo.videos[VID]["status"] == "queued"


def _png_header(w: int, h: int) -> bytes:
    """A PNG whose IHDR claims w x h with almost no pixel data."""
    import struct
    import zlib

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00")) + chunk(b"IEND", b""))


@pytest.mark.parametrize(("data", "reason"), [
    (b"not an image", "end_source_unreadable"),
    (imgutil.encode(imgutil.face_like_rgb(40, 40), "PNG"), "end_source_too_small"),
    (_png_header(8000, 8000), "end_source_too_large"),
])
def test_bad_end_image_is_a_final_validation_failure(vrt, no_ffmpeg, data, reason):
    job = add_end_video(vrt, data=data)
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and (res.failure.code, res.failure.reason) == ("VALIDATION_FAILED", reason)
    assert res.failure.message == policy.SOURCE_INVALID_MESSAGES[reason]
    assert vrt.video_engine.calls == 0


@pytest.mark.parametrize("settings", [
    {"v": 1, "camera": "dolly_in", "intensity": 50},
    {"v": 1, "camera": "auto", "intensity": 50, "end": {"kind": "character_photo", "photoId": END_IMG}},
])
def test_legacy_engine_refuses_v3_options_before_any_download(vrt, no_ffmpeg, settings):
    vrt.video_engine = FakeVideoEngine(capabilities=vapi.LEGACY_CAPABILITIES)
    vrt.vrepo.end_sources[END_IMG] = END_KEY
    gets = _record_gets(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": settings}))
    assert res.status == "failed"
    assert (res.failure.code, res.failure.reason) == ("VALIDATION_FAILED", "unsupported_setting")
    assert "cannot make this video" in res.failure.message
    assert gets == [] and vrt.vrepo.events == [] and vrt.video_engine.calls == 0


def test_engine_without_intensity_renders_the_default(vrt, no_ffmpeg, capsys):
    vrt.video_engine = FakeVideoEngine(capabilities=vapi.VideoCapabilities(frozenset(vapi.CAMERAS), False, True))
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": {"v": 1, "camera": "tilt_up", "intensity": 80}}))
    assert res.status == "succeeded"
    assert vrt.video_engine.requests[0].intensity == 50 and vrt.video_engine.requests[0].camera == "tilt_up"
    assert "intensity_ignored" in "".join(capsys.readouterr())


def test_v2_start_path_is_untouched_by_an_end_frame(vrt, no_ffmpeg):
    """A deleted START source still fails first (V2 order), without the end lookup costing a download."""
    job = add_end_video(vrt)
    vrt.repo.videos[VID]["source_image_id"] = None
    gets = _record_gets(vrt)
    res = video_job.process_video(vrt, job)
    assert (res.failure.code, res.failure.reason) == ("SOURCE_MISSING", "source_deleted") and gets == []


def test_missing_video_row_fails_only_the_job(vrt, no_ffmpeg):
    job = add_video(vrt)
    del vrt.repo.videos[VID]
    res = video_job.process_video(vrt, job)
    assert res.status == "failed" and res.failure.reason == "video_missing"


# ------------------------------------------------------------------ run_loop crash / Ctrl-C
def _claiming(vrt, monkeypatch):
    def claim():
        j = vrt.repo.jobs[VJOB]
        if j["status"] != "waiting":
            return None
        j.update(status="running", locked_by=vrt.repo.worker_id, attempts=j["attempts"] + 1)
        return dict(j)

    monkeypatch.setattr(vrt.repo, "claim", claim)


def test_unexpected_exception_fails_the_video_not_only_the_job(vrt, no_ffmpeg, monkeypatch):
    add_video(vrt, claimed=False)
    _claiming(vrt, monkeypatch)
    vrt.video_engine = FakeVideoEngine(RuntimeError("engine bug"))
    assert run_loop(vrt, StopFlag(), once=True) == EXIT_OK
    assert vrt.repo.jobs[VJOB]["status"] == "failed"
    v = vrt.repo.videos[VID]
    assert v["status"] == "failed" and v["error_code"] == "INTERNAL"


def test_keyboard_interrupt_releases_the_video(vrt, no_ffmpeg, monkeypatch):
    add_video(vrt, claimed=False)
    _claiming(vrt, monkeypatch)
    vrt.video_engine = FakeVideoEngine(KeyboardInterrupt())
    assert run_loop(vrt, StopFlag(), once=True) == EXIT_INTERRUPTED
    j = vrt.repo.jobs[VJOB]
    assert j["status"] == "waiting" and j["attempts"] == 0
    assert vrt.repo.videos[VID]["status"] == "queued" and vrt.repo.videos[VID]["progress"] == 0


# ------------------------------------------------------------------ SQL shape (PgRepo with a recording conn)
class _Conn:
    def __init__(self, rows=None):
        self.sql = []
        self.rows = rows or []

    def execute(self, sql, params=None):
        self.sql.append((sql, params))
        rows = self.rows if "RETURNING" in sql else []
        return SimpleNamespace(fetchone=lambda: rows[0] if rows else None, fetchall=lambda: rows, rowcount=1)

    def transaction(self):
        class _T:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        return _T()


def test_pgrepo_release_requeues_the_video_and_restores_the_attempt():
    conn = _Conn()
    PgRepo(conn, "w").release({"id": "j", "type": "generate_video", "payload": {"videoId": VID}})
    flat = " ".join(" ".join(s.split()) for s, _ in conn.sql)
    assert "attempts = GREATEST(0, attempts - 1)" in flat
    assert "UPDATE videos SET status = 'queued', stage = 'queued', progress = 0" in flat
    assert not any("UPDATE generations" in s for s, _ in conn.sql)


def test_reset_stale_handles_video_jobs():
    from clipcart_local.sweeper_sql import FAIL_VIDEO_SQL, REQUEUE_VIDEO_SQL

    rows = [{"id": "a", "type": "generate_video", "status": "waiting", "payload": {"videoId": VID}},
            {"id": "b", "type": "generate_video", "status": "failed", "payload": {"videoId": VID}},
            {"id": "c", "type": "generate_video", "status": "failed", "payload": {"videoId": "bad"}}]
    conn = _Conn(rows)
    PgRepo(conn, "host:1").reset_stale("host:")
    assert [(s, p) for s, p in conn.sql[1:]] == [(REQUEUE_VIDEO_SQL, (VID,)), (FAIL_VIDEO_SQL, (VID,))]


def test_video_repo_sql_guards():
    from clipcart_local import videos_db as V

    t = " ".join(V.TOUCH_SQL.split())
    assert "locked_by = %(worker)s" in t and "EXISTS (SELECT 1 FROM videos WHERE id = %(vid)s AND status = 'running')" in t
    assert "WHERE id = %(vid)s AND status = 'running'" in " ".join(V.FINISH_VIDEO_SQL.split())
    conn = _Conn()
    conn.execute = lambda sql, params=None: SimpleNamespace(rowcount=0)  # type: ignore[method-assign]
    with pytest.raises(LostLock):
        V.VideoRepo(conn, "w").touch({"id": "j"}, VID)


def test_video_repo_finish_success_raises_when_the_video_update_misses():
    from clipcart_local import videos_db as V

    counts = iter([1, 0])
    conn = _Conn()
    conn.execute = lambda sql, params=None: SimpleNamespace(rowcount=next(counts))  # type: ignore[method-assign]
    stats = {"jobResult": {}, "video": {k: None for k in ("storage_key", "poster_key", "thumb_key", "width", "height",
                                                         "fps", "frames", "duration_ms", "size_bytes", "run_ms",
                                                         "engine", "gpu_type")}}
    with pytest.raises(LostLock):
        V.VideoRepo(conn, "w").finish_success({"id": "j"}, VID, stats)


# ------------------------------------------------------------------ policy and tmp purge
def test_keys_and_progress_map():
    assert policy.video_key("u1", "c1", "v1") == "u/u1/c/c1/vid/v1/video.mp4"
    assert policy.poster_key("u1", "c1", "v1") == "u/u1/c/c1/vid/v1/poster.webp"
    assert policy.poster_thumb_key("u1", "c1", "v1") == "u/u1/c/c1/vid/v1/poster-thumb.webp"
    assert [policy.video_progress(s) for s in vapi.STAGES] == [0, 2, 4, 5, 92, 100]
    assert policy.video_progress("rendering", 100) == 90
    with pytest.raises(ValueError):
        policy.video_progress("generating")


def test_purge_video_tmp(tmp_path):
    import os
    import time

    root = tmp_path / "video-tmp"
    old, new = root / "v-old", root / "v-new"
    old.mkdir(parents=True)
    new.mkdir()
    (old / "progress.txt").write_text("x")
    past = time.time() - 2 * 86400
    os.utime(old, (past, past))
    assert video_job.purge_video_tmp(root) == 1
    assert not old.exists() and new.exists()
    assert video_job.purge_video_tmp(tmp_path / "missing") == 0


# ------------------------------------------------------------------ the real Ken Burns engine
@pytest.mark.ffmpeg
def test_real_kenburns_end_to_end(vrt, tmp_root):
    from clipcart_core.video.kenburns import KenBurnsEngine

    eng = KenBurnsEngine()
    eng.check()
    vrt.video_engine = eng
    job = add_video(vrt, video={"aspect": "landscape", "duration_s": 4, "motion": "pan_right"})
    res = video_job.process_video(vrt, job)
    assert res.status == "succeeded", res
    mp4 = keys()[0]
    data = vrt.storage.objects[mp4][0]
    assert data[4:8] == b"ftyp"
    p = tmp_root.parent / "check.mp4"
    p.write_bytes(data)
    info = ffmpeg.probe(p)
    assert (info["width"], info["height"], info["frames"]) == (1024, 576, 96)
    assert ffmpeg.moov_before_mdat(p)
    v = vrt.repo.videos[VID]
    assert v["engine"] == "kenburns@2" and v["duration_ms"] == 4000
    shutil.rmtree(tmp_root, ignore_errors=True)


@pytest.mark.ffmpeg
def test_real_kenburns_end_frame_end_to_end(vrt, tmp_root):
    from PIL import Image

    from clipcart_core.video.kenburns import KenBurnsEngine

    eng = KenBurnsEngine()
    eng.check()
    vrt.video_engine = eng
    job = add_end_video(vrt, data=imgutil.encode(Image.new("RGB", (512, 512), (255, 0, 0)), "PNG"))
    res = video_job.process_video(vrt, job)
    assert res.status == "succeeded", res
    p = tmp_root.parent / "end.mp4"
    p.write_bytes(vrt.storage.objects[keys()[0]][0])
    info = ffmpeg.probe(p)
    assert (info["width"], info["height"], info["frames"]) == (768, 768, 72)
    assert vrt.repo.videos[VID]["engine"] == "kenburns@2"
    shutil.rmtree(tmp_root, ignore_errors=True)
