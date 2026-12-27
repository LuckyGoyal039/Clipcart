"""Test helpers: an in-memory FakeRepo (same methods as db.PgRepo) and FakeStorage.

The core fakes (FakeEngine / FakeFaceAnalyzer from ai_worker/core/tests) are reused so run_job runs
unchanged: no GPU, no weights, no network.
"""

from __future__ import annotations

import sys
from datetime import timedelta
from pathlib import Path
from typing import Any

import pytest

CORE_TESTS = Path(__file__).resolve().parents[2] / "core" / "tests"
if str(CORE_TESTS) not in sys.path:
    sys.path.insert(0, str(CORE_TESTS))

import fakes  # noqa: E402  (ai_worker/core/tests)
import imgutil  # noqa: E402

from clipcart_local.db import LostLock  # noqa: E402
from clipcart_local.policy import Failure  # noqa: E402
from clipcart_local.storage import StorageError  # noqa: E402

USER = "user-1"
CHAR = "char-1"
GEN = "gen-1"
JOB = "job-1"


class FakeRepo:
    def __init__(self, worker_id: str = "host:1") -> None:
        self.worker_id = worker_id
        self.jobs: dict[str, dict[str, Any]] = {}
        self.generations: dict[str, dict[str, Any]] = {}
        self.photos: list[dict[str, Any]] = []
        self.ref_images: dict[tuple[str, str], dict[str, Any]] = {}  # (user id, image id) -> row (reference_image)
        self.images: dict[tuple[str, int], dict[str, Any]] = {}
        self.videos: dict[str, dict[str, Any]] = {}  # shared with test_video_job.FakeVideoRepo
        self.progress: list[tuple[str, int]] = []
        self.calls: list[str] = []
        self.fail_claim: Exception | None = None
        self.heartbeats = 0

    # setup helpers
    def add(self, *, job: dict[str, Any] | None = None, gen: dict[str, Any] | None = None, photo: bool = True) -> None:
        g = {
            "id": GEN, "user_id": USER, "character_id": CHAR, "base_model": "sdxl", "face_method": "instantid",
            "prompt": "portrait photo of the person", "negative_prompt": None, "num_images": 1, "seed": 42,
            "settings": {"steps": 3, "width": 768, "height": 768, "guidanceScale": 5, "identityStrength": 0.8},
            "status": "queued", "stage": "queued", "progress": 0,
        }
        g.update(gen or {})
        self.generations[g["id"]] = g
        j = {"id": JOB, "type": "generate", "status": "waiting", "payload": {"generationId": g["id"]}, "attempts": 0,
             "max_attempts": 3, "request_id": "req-1", "locked_by": None}
        j.update(job or {})
        self.jobs[j["id"]] = j
        if photo:
            self.photos.append({"id": "p1", "character_id": CHAR, "storage_key": f"u/{USER}/c/{CHAR}/photos/p1.png"})

    # PgRepo surface
    def claim(self) -> dict[str, Any] | None:
        self.calls.append("claim")
        if self.fail_claim is not None:
            exc, self.fail_claim = self.fail_claim, None
            raise exc
        for j in self.jobs.values():
            if j["type"] == "generate" and j["status"] == "waiting" and not j.get("delay"):
                j.update(status="running", locked_by=self.worker_id, attempts=j["attempts"] + 1)
                return dict(j)
        return None

    def load_generation(self, gid: str) -> dict[str, Any] | None:
        g = self.generations.get(gid)
        return dict(g) if g else None

    def reference_photo(self, character_id: str) -> dict[str, Any] | None:
        return next((p for p in self.photos if p["character_id"] == character_id), None)

    def reference_image(self, user_id: str, image_id: str) -> dict[str, Any] | None:
        self.calls.append("reference_image")
        return self.ref_images.get((user_id, image_id))

    def mark_started(self, gid: str, stage: str, progress: int) -> None:
        self.generations[gid].update(status="running", stage=stage, progress=progress)
        self.progress.append((stage, progress))

    def write_progress(self, gid: str, stage: str, progress: int) -> None:
        self.generations[gid].update(stage=stage, progress=progress)
        self.progress.append((stage, progress))

    def _own(self, job: dict[str, Any]) -> dict[str, Any]:
        j = self.jobs[job["id"]]
        if j["status"] != "running" or j["locked_by"] != self.worker_id:
            raise LostLock(job["id"])
        return j

    def saved_images(self, gid: str) -> dict[int, dict[str, Any]]:
        return {pos: dict(row) for (g, pos), row in sorted(self.images.items()) if g == gid}

    def save_image(self, job, gid, image) -> None:
        j = self._own(job)  # same lock check as PgRepo (raises LostLock)
        self.heartbeats += 1
        j["heartbeats"] = j.get("heartbeats", 0) + 1
        self.images[(gid, image["position"])] = dict(image)

    def finish_success(self, job, gen, stats, partial: Failure | None = None) -> bool:
        j = self._own(job)
        j.update(status="done", result=stats["jobResult"], last_error=partial.last_error if partial else None)
        self.generations[gen["id"]].update(
            status="succeeded", stage="done", progress=100, run_ms=stats["runMs"], cold_start_ms=stats["coldStartMs"],
            gpu_type=stats["gpuType"], cost_usd=0, error_code=partial.code if partial else None,
            error_message=partial.message if partial else None,
        )
        return True

    def finish_failure(self, job, gid, failure: Failure, delay: timedelta | None) -> str:
        j = self._own(job)
        if delay is not None:
            j.update(status="waiting", locked_by=None, last_error=failure.last_error, delay=delay)
            if gid is not None:
                self.generations[gid].update(status="queued", stage="queued", progress=0)
            return "waiting"
        j.update(status="failed", last_error=failure.last_error)
        if gid is not None:
            self.generations[gid].update(status="failed", error_code=failure.code, error_message=failure.message)
        return "failed"

    def finish_skipped(self, job, why: str) -> None:
        self._own(job).update(status="done", result={"skipped": why})

    def release(self, job, gid=None) -> None:
        if job.get("type") in ("generate_video", "generate_talking"):
            j = self._own(job)
            j.update(status="waiting", locked_by=None, attempts=j["attempts"] - 1)
            v = self.videos.get((job.get("payload") or {}).get("videoId"))
            if v is not None and v["status"] == "running":
                v.update(status="queued", stage="queued", progress=0)
            return
        if gid is None and job.get("type", "generate") == "generate":
            gid = (job.get("payload") or {}).get("generationId")
        j = self._own(job)
        j.update(status="waiting", locked_by=None, attempts=j["attempts"] - 1)
        if gid is not None:
            self.generations[gid].update(status="queued", stage="queued", progress=0)


class FakeStorage:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.fail_get = False
        self.fail_put = False
        self.fail_put_suffix: str | None = None

    def get(self, key: str) -> bytes:
        if self.fail_get or key not in self.objects:
            raise StorageError("NoSuchKey")
        return self.objects[key][0]

    def put(self, key: str, data: bytes, content_type: str) -> None:
        if self.fail_put or (self.fail_put_suffix is not None and key.endswith(self.fail_put_suffix)):
            raise StorageError("EndpointConnectionError")
        self.objects[key] = (bytes(data), content_type)

    def delete(self, key: str) -> None:
        self.objects.pop(key, None)


@pytest.fixture
def world():
    return fakes.FakeWorld()


@pytest.fixture
def repo() -> FakeRepo:
    return FakeRepo()


@pytest.fixture
def storage() -> FakeStorage:
    s = FakeStorage()
    s.objects[f"u/{USER}/c/{CHAR}/photos/p1.png"] = (imgutil.face_png(512, 512, seed=1), "image/png")
    return s


@pytest.fixture
def runtime(repo, storage, world):
    from clipcart_local.worker import Runtime

    return Runtime(repo=repo, storage=storage, engine=fakes.FakeEngine(world), faces=fakes.FakeFaceAnalyzer(world),
                   cold_start_ms=1234, progress_interval=0.0)


@pytest.fixture(autouse=True)
def _ffmpeg_gate(request):
    """`ffmpeg`-marked tests skip when ffmpeg/ffprobe are missing; CLIPCART_REQUIRE_FFMPEG=1 (CI) fails them instead."""
    if request.node.get_closest_marker("ffmpeg") is None:
        return
    import os
    import shutil

    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        return
    if os.environ.get("CLIPCART_REQUIRE_FFMPEG") == "1":
        pytest.fail("ffmpeg/ffprobe not on PATH and CLIPCART_REQUIRE_FFMPEG=1")
    pytest.skip("ffmpeg/ffprobe not on PATH")
