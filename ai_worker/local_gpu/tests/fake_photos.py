"""In-memory stand-ins for the analyze job: FakePhotoRepo (queue + photo SQL) and FlakyStorage.

FakePhotoRepo mirrors photos_db.PhotoRepo and the queue half of db.PgRepo, and re-uses the same
pure helpers (has_facts, row_to_photo_in, facts_columns, to_vec, photo_set.decide), so the fake
cannot drift from the real decision logic.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from clipcart_core.photo_set import decide

from clipcart_local.db import LostLock
from clipcart_local.photos_db import facts_columns, has_facts, job_result, row_to_photo_in, to_vec
from clipcart_local.storage import StorageError

T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)
USER = "user-1"
CHAR = "11111111-1111-4111-8111-111111111111"


def pid(i: int) -> str:
    return f"00000000-0000-4000-8000-{i:012d}"


class FakePhotoRepo:
    def __init__(self, worker_id: str = "host:1") -> None:
        self.worker_id = worker_id
        self.jobs: dict[str, dict[str, Any]] = {}
        self.characters: dict[str, dict[str, Any]] = {}
        self.photos: dict[str, dict[str, Any]] = {}
        self.calls: list[str] = []
        self.on_finalize = None  # hook: called at the start of finalize (e.g. to steal the lock)

    # ------------------------------------------------------------------ setup
    def add_character(self, cid: str = CHAR, user_id: str = USER) -> None:
        self.characters[cid] = {"id": cid, "user_id": user_id, "arcface_ref": None}

    def add_photo(self, i: int, *, cid: str = CHAR, status: str = "uploaded", **kw: Any) -> str:
        p = {"id": pid(i), "character_id": cid, "storage_key": f"u/{USER}/c/{cid}/photos/{pid(i)}.png",
             "status": status, "role": "unassigned", "reject_reason": None, "created_at": T0 + timedelta(minutes=i),
             "analysis": None, "embedding": None, "sha256": None, "face_pose": None, "quality": None,
             "analyzed_at": None}
        p.update(kw)
        self.photos[p["id"]] = p
        return p["id"]

    def add_job(self, payload: dict[str, Any] | None = None, *, jid: str | None = None, **kw: Any) -> str:
        j = {"id": jid or str(uuid.uuid4()), "type": "analyze_photos", "status": "waiting",
             "payload": payload if payload is not None else {"characterId": CHAR, "reason": "upload"},
             "attempts": 0, "max_attempts": 3, "request_id": "req-a", "locked_by": None, "created": len(self.jobs)}
        j.update(kw)
        self.jobs[j["id"]] = j
        return j["id"]

    def photo_repo(self) -> FakePhotoRepo:
        return self

    def by_status(self) -> dict[str, tuple[str, str | None, str]]:
        return {k: (p["status"], p["reject_reason"], p["role"]) for k, p in self.photos.items()}

    # ------------------------------------------------------------------ queue (PgRepo surface)
    def claim(self) -> dict[str, Any] | None:
        self.calls.append("claim")
        running = {j["payload"].get("characterId") for j in self.jobs.values()
                   if j["type"] == "analyze_photos" and j["status"] == "running"}
        waiting = [j for j in self.jobs.values() if j["status"] == "waiting" and not j.get("delay")
                   and not (j["type"] == "analyze_photos" and (j["payload"] or {}).get("characterId") in running)]
        waiting.sort(key=lambda j: (j["type"] != "analyze_photos", j["created"]))
        if not waiting:
            return None
        j = waiting[0]
        j.update(status="running", locked_by=self.worker_id, attempts=j["attempts"] + 1)
        return dict(j)

    def _own(self, job: dict[str, Any]) -> dict[str, Any]:
        j = self.jobs[job["id"]]
        if j["status"] != "running" or j["locked_by"] != self.worker_id:
            raise LostLock(job["id"])
        return j

    def finish_failure(self, job, gid, failure, delay) -> str:
        j = self._own(job)
        if delay is not None:
            j.update(status="waiting", locked_by=None, last_error=failure.last_error, delay=delay)
            return "waiting"
        j.update(status="failed", last_error=failure.last_error, result={"error": {"code": failure.code}})
        return "failed"

    def finish_skipped(self, job, why: str) -> None:
        self._own(job).update(status="done", result={"skipped": why})

    def release(self, job, gid=None) -> None:
        j = self._own(job)
        j.update(status="waiting", locked_by=None, attempts=j["attempts"] - 1)

    # ------------------------------------------------------------------ PhotoRepo surface
    def load_character(self, cid: str) -> dict[str, Any] | None:
        self.calls.append("load_character")
        c = self.characters.get(cid)
        return dict(c) if c else None

    def mark_analyzing(self, cid: str, photo_ids, version) -> list[dict[str, Any]]:
        self.calls.append("mark_analyzing")
        out = []
        for p in self.photos.values():
            if p["character_id"] != cid or p["status"] == "pending_upload":
                continue
            if (p["status"] in ("uploaded", "analyzing") or p["id"] in photo_ids
                    or (p["analysis"] or {}).get("v", "") != version):
                p["status"] = "analyzing"
                out.append({"id": p["id"], "storage_key": p["storage_key"], "created_at": p["created_at"],
                            "analysis": p["analysis"], "has_embedding": p["embedding"] is not None})
        return sorted(out, key=lambda r: (r["created_at"], r["id"]))

    def write_facts(self, cid: str, photo_id: str, facts, thumb_key) -> bool:
        self.calls.append("write_facts")
        p = self.photos.get(photo_id)
        if p is None or p["character_id"] != cid or p["status"] == "pending_upload":
            return False
        cols = facts_columns(facts, thumb_key)
        p.update(sha256=cols["sha256"], width=cols["width"], height=cols["height"], face_count=cols["face_count"],
                 face_bbox=json.loads(cols["face_bbox"]) if cols["face_bbox"] else None,
                 face_pose=json.loads(cols["face_pose"]) if cols["face_pose"] else None,
                 embedding=cols["embedding"], quality=cols["quality"], analysis=json.loads(cols["analysis"]))
        return True

    def finalize(self, job, cid: str, analyzed: int, duration_ms: int, deferred: int = 0) -> dict[str, Any]:
        self.calls.append("finalize")
        if self.on_finalize is not None:
            self.on_finalize(self, job)
        rows = sorted((p for p in self.photos.values() if p["character_id"] == cid and p["status"] != "pending_upload"),
                      key=lambda p: (p["created_at"], p["id"]))
        ready = [p for p in rows if has_facts(p["analysis"], p["embedding"] is not None)]
        decision = decide(cid, [row_to_photo_in(p) for p in ready])
        result = job_result(decision, analyzed, duration_ms, deferred)
        j = self.jobs[job["id"]]
        if j["status"] != "running" or j["locked_by"] != self.worker_id:
            raise LostLock(job["id"])  # the real one rolls the transaction back: write nothing
        for k, o in decision.photos.items():
            p = self.photos[k]
            a = dict(p["analysis"] or {})
            a.pop("error", None)
            a["consistency"] = o.consistency
            p.update(status=o.status, reject_reason=o.reject_reason, role=o.role, quality=o.quality, analysis=a,
                     analyzed_at="now")
        self.characters[cid]["arcface_ref"] = to_vec(decision.arcface_ref)
        j.update(status="done", result=result, last_error=None)
        return result

    def enqueue_followup(self, cid: str, request_id=None) -> str:
        self.calls.append("enqueue_followup")
        for j in self.jobs.values():
            if j["type"] == "analyze_photos" and j["status"] == "waiting" and j["payload"].get("characterId") == cid:
                return j["id"]
        return self.add_job({"characterId": cid, "reason": "followup"})

    def reset_analyzing(self, cid: str, code: str) -> int:
        self.calls.append("reset_analyzing")
        n = 0
        for p in self.photos.values():
            if p["character_id"] == cid and p["status"] == "analyzing":
                p["status"] = "uploaded"
                p["analysis"] = {**(p["analysis"] or {}), "error": code}
                n += 1
        return n


class FlakyStorage:
    """Object store whose get/put can fail with a chosen error, and that counts calls."""

    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.gets: list[str] = []
        self.get_error: BaseException | None = None
        self.put_error: BaseException | None = None
        self.on_get = None

    def get(self, key: str) -> bytes:
        self.gets.append(key)
        if self.on_get is not None:
            self.on_get(key)
        if self.get_error is not None:
            raise self.get_error
        if key not in self.objects:
            raise StorageError("NoSuchKey")
        return self.objects[key][0]

    def put(self, key: str, data: bytes, content_type: str) -> None:
        if self.put_error is not None:
            raise self.put_error
        self.objects[key] = (bytes(data), content_type)

    def delete(self, key: str) -> None:
        self.objects.pop(key, None)


# ------------------------------------------------------------------------- identity-aware faces
MARK = 77


def person_png(person: int, variant: int, w: int = 512, h: int = 512) -> bytes:
    """A face-like PNG whose top-left pixel encodes (person, variant) for IdentityFaces."""
    import imgutil

    rgb = imgutil.face_like_rgb(w, h, seed=variant % 1000)
    rgb[0, 0] = (person, variant % 256, MARK)
    return imgutil.encode(rgb, "PNG")


class IdentityFaces:
    """FakeFaceAnalyzer whose scoring embedding is person-base + per-photo noise (cos ~0.8 within a
    person, ~0 across people), read from the marker pixel; unmarked images use the plain fake."""

    def __init__(self) -> None:
        import fakes

        self._fake = fakes.FakeFaceAnalyzer()

    def detect(self, rgb):
        return self._fake.detect(rgb)

    def cond_embedding_raw(self, rgb, face):
        return self._fake.cond_embedding_raw(rgb, face)

    def score_embedding_norm(self, rgb, face):
        import numpy as np

        r, g, b = (int(x) for x in rgb[0, 0])
        if b != MARK:
            return self._fake.score_embedding_norm(rgb, face)
        base = np.random.default_rng(1000 + r).standard_normal(512)
        base /= np.linalg.norm(base)
        noise = np.random.default_rng(5000 + 256 * r + g).standard_normal(512)
        noise /= np.linalg.norm(noise)
        v = base + 0.5 * noise
        return (v / np.linalg.norm(v)).astype(np.float32)
