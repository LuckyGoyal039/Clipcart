"""The face_compare job (the Face match game): scoring, the handler's DB states, photo deletion, the dispatch and the
sweeper's fm/ backstop. Fakes only (IdentityFaces + in-memory queue and storage): no DB, no network, no models."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import imgutil
import pytest
from fake_photos import FlakyStorage, IdentityFaces, person_png

from clipcart_local import db, face_compare, worker
from clipcart_local import sweeper as S
from clipcart_local.db import LostLock
from clipcart_local.storage import StorageError
from clipcart_local.worker import EXIT_OK, Runtime, StopFlag, run_loop

USER = "user-abc12345"
FID = "11111111-2222-4333-8444-555555555555"
KEY_A = f"u/{USER}/fm/{FID}/a.png"
KEY_B = f"u/{USER}/fm/{FID}/b.png"


def payload(**kw: Any) -> dict[str, Any]:
    return {"faceCompareId": FID, "userId": USER, "keyA": KEY_A, "keyB": KEY_B, **kw}


class FakeQueue:
    """The queue half of PgRepo plus the FaceCompareRepo surface, in memory."""

    def __init__(self) -> None:
        self.worker_id = "host:1"
        self.jobs: dict[str, dict[str, Any]] = {}
        self.rows: dict[str, dict[str, Any]] = {}
        self.calls: list[str] = []

    def add(self, *, row: bool = True, status: str = "waiting", user: str = USER, **job: Any) -> str:
        if row:
            self.rows[FID] = {"id": FID, "user_id": user, "status": status, "score": None, "face_a": None,
                              "face_b": None, "error": None}
        j = {"id": FID, "type": "face_compare", "status": "waiting", "payload": payload(), "attempts": 0,
             "max_attempts": 3, "request_id": "req-f", "locked_by": None}
        j.update(job)
        self.jobs[j["id"]] = j
        return j["id"]

    # queue
    def claim(self) -> dict[str, Any] | None:
        for j in self.jobs.values():
            if j["status"] == "waiting":
                j.update(status="running", locked_by=self.worker_id, attempts=j["attempts"] + 1)
                return dict(j)
        return None

    def _own(self, job: dict[str, Any]) -> dict[str, Any]:
        j = self.jobs[job["id"]]
        if j["status"] != "running" or j["locked_by"] != self.worker_id:
            raise LostLock(job["id"])
        return j

    def finish_failure(self, job, gid, failure, delay) -> str:
        j = self._own(job)
        if delay is not None:
            j.update(status="waiting", locked_by=None, last_error=failure.last_error)
            return "waiting"
        j.update(status="failed", last_error=failure.last_error)
        return "failed"

    def finish_skipped(self, job, why: str) -> None:
        self._own(job).update(status="done", result={"skipped": why})

    def release(self, job, gid=None) -> None:
        self._own(job).update(status="waiting", locked_by=None)

    # FaceCompareRepo
    def face_repo(self) -> FakeQueue:
        return self

    def load(self, fid: str) -> dict[str, Any] | None:
        r = self.rows.get(fid)
        return dict(r) if r else None

    def mark_running(self, fid: str) -> None:
        self.calls.append("mark_running")
        if self.rows[fid]["status"] in ("waiting", "running"):
            self.rows[fid]["status"] = "running"

    def finish(self, job, fid, score, face_a, face_b, result) -> bool:
        self._own(job).update(status="done", result=result)
        self.rows[fid].update(status="done", score=score, face_a=face_a, face_b=face_b, error=None)
        return True

    def mark_failed(self, fid: str, code: str) -> None:
        if fid in self.rows and self.rows[fid]["status"] in ("waiting", "running"):
            self.rows[fid].update(status="failed", error=code)

    def mark_waiting(self, fid: str) -> None:
        if fid in self.rows and self.rows[fid]["status"] in ("waiting", "running"):
            self.rows[fid]["status"] = "waiting"


def _run(q: FakeQueue, store: FlakyStorage) -> int:
    rt = Runtime(repo=q, storage=store, engine=None, faces=IdentityFaces())
    return run_loop(rt, StopFlag(), once=True)


def _store(a: bytes, b: bytes) -> FlakyStorage:
    s = FlakyStorage()
    s.objects[KEY_A] = (a, "image/png")
    s.objects[KEY_B] = (b, "image/png")
    return s


# ------------------------------------------------------------------- scoring
def test_same_person_scores_high_and_different_people_low():
    faces = IdentityFaces()
    same, fa, fb = face_compare.compare_faces(person_png(3, 1), person_png(3, 2), faces)
    other, _, _ = face_compare.compare_faces(person_png(3, 1), person_png(9, 2), faces)
    assert fa and fb and same is not None and other is not None
    assert same > 0.55 > 0.25 > other


def test_no_face_in_either_photo_gives_no_score_and_the_flags():
    faces = IdentityFaces()
    assert face_compare.compare_faces(person_png(1, 1), imgutil.uniform_png(), faces) == (None, True, False)
    assert face_compare.compare_faces(imgutil.uniform_png(), person_png(1, 1), faces) == (None, False, True)
    assert face_compare.compare_faces(b"not an image", b"nor this", faces) == (None, False, False)


# ------------------------------------------------------------------- the job
def test_job_scores_marks_done_and_deletes_both_photos():
    q = FakeQueue()
    q.add()
    store = _store(person_png(4, 1), person_png(4, 2))
    assert _run(q, store) == EXIT_OK
    row = q.rows[FID]
    assert q.jobs[FID]["status"] == "done" and row["status"] == "done"
    assert row["face_a"] is True and row["face_b"] is True and row["score"] > 0.55
    assert q.jobs[FID]["result"]["score"] == row["score"]
    assert "mark_running" in q.calls
    assert store.objects == {}  # both photos deleted after scoring


def test_no_face_is_done_with_a_null_score():
    q = FakeQueue()
    q.add()
    store = _store(person_png(4, 1), imgutil.uniform_png())
    _run(q, store)
    row = q.rows[FID]
    assert (row["status"], row["score"], row["face_a"], row["face_b"]) == ("done", None, True, False)
    assert q.jobs[FID]["status"] == "done" and store.objects == {}


def test_a_missing_photo_fails_for_good_and_the_other_is_deleted():
    q = FakeQueue()
    q.add()
    store = FlakyStorage()
    store.objects[KEY_A] = (person_png(1, 1), "image/png")
    _run(q, store)
    assert q.jobs[FID]["status"] == "failed" and q.jobs[FID]["last_error"].startswith("VALIDATION_FAILED/photo_missing")
    assert q.rows[FID]["status"] == "failed" and q.rows[FID]["error"] == "VALIDATION_FAILED"
    assert store.objects == {}


def test_a_storage_hiccup_is_retried_and_keeps_the_photos():
    q = FakeQueue()
    q.add()
    store = _store(person_png(1, 1), person_png(1, 2))
    store.get_error = StorageError("SlowDown")
    _run(q, store)
    assert q.jobs[FID]["status"] == "waiting" and q.rows[FID]["status"] == "waiting"
    assert set(store.objects) == {KEY_A, KEY_B}  # a retry reads them again
    store.get_error = None
    _run(q, store)
    assert q.rows[FID]["status"] == "done" and store.objects == {}


@pytest.mark.parametrize("bad", [
    {"keyA": f"u/other-user-999/fm/{FID}/a.png"},             # another user's file
    {"keyB": KEY_A},                                           # A twice
    {"keyA": f"u/{USER}/fm/{FID}/../c/x/a.png"},              # traversal
    {"keyA": f"u/{USER}/fm/22222222-2222-4222-8222-222222222222/a.png"},  # another compare
    {"faceCompareId": "not-a-uuid"},
    {"userId": "x"},
])
def test_a_payload_that_does_not_name_this_users_photos_fails_without_reading(bad):
    q = FakeQueue()
    q.add(payload=payload(**bad))
    store = _store(person_png(1, 1), person_png(1, 2))
    _run(q, store)
    assert q.jobs[FID]["status"] == "failed" and "invalid_payload" in q.jobs[FID]["last_error"]
    assert store.gets == []


def test_a_deleted_row_skips_the_job_and_deletes_the_photos():
    q = FakeQueue()
    q.add(row=False)
    store = _store(person_png(1, 1), person_png(1, 2))
    _run(q, store)
    assert q.jobs[FID]["status"] == "done" and q.jobs[FID]["result"] == {"skipped": "face_compare_deleted"}
    assert store.gets == [] and store.objects == {}


def test_a_crash_in_scoring_fails_the_job_and_the_row(monkeypatch):
    def boom(*_a: Any) -> Any:
        raise RuntimeError("bug")

    monkeypatch.setattr(face_compare, "compare_faces", boom)
    q = FakeQueue()
    q.add()
    _run(q, _store(person_png(1, 1), person_png(1, 2)))
    assert q.jobs[FID]["status"] == "failed" and q.rows[FID]["status"] == "failed" and q.rows[FID]["error"] == "INTERNAL"


# ------------------------------------------------------------------- wiring
def test_dispatch_and_types():
    assert worker.HANDLERS["face_compare"] is face_compare.process_face_compare
    assert worker.FAILERS["face_compare"] is face_compare.fail
    assert "face_compare" in db.JOB_TYPES and worker.parse_types("face_compare") == ("face_compare",)
    assert not worker.needs_gpu(("face_compare",))


def test_reset_and_release_move_the_row_with_the_job():
    class Conn:
        def __init__(self) -> None:
            self.sql: list[tuple[str, Any]] = []

        def execute(self, sql: str, params: Any = None) -> Any:
            self.sql.append((sql, params))
            return self

        def transaction(self) -> Any:
            import contextlib

            return contextlib.nullcontext()

        def fetchall(self) -> list[dict[str, Any]]:
            return [{"id": "j1", "type": "face_compare", "status": "failed", "payload": payload()},
                    {"id": "j2", "type": "face_compare", "status": "waiting", "payload": payload()}]

    conn = Conn()
    db.PgRepo(conn, "w").reset_stale("host:")
    assert (db.FAIL_FACE_COMPARE_SQL, ("WORKER_CRASHED", FID)) in conn.sql
    assert (db.REQUEUE_FACE_COMPARE_SQL, (FID,)) in conn.sql
    conn.sql.clear()
    db.PgRepo(conn, "w").release({"id": FID, "type": "face_compare", "payload": payload()})
    assert conn.sql[-1] == (db.REQUEUE_FACE_COMPARE_SQL, (FID,))
    assert "face_compares f WHERE f.id::text = j.payload->>'faceCompareId'" in db.CLAIM_SQL  # the e2e email scope


def test_key_pattern_matches_the_web_keys():
    for ext in ("jpg", "png", "webp"):
        for side in ("a", "b"):
            key = f"u/{USER}/fm/{FID}/{side}.{ext}"
            assert face_compare.KEY_PATTERN.fullmatch(key) and S.parse_key(key)[0] == "face_match"
    assert S.parse_key(f"u/{USER}/fm/{FID}/c.png") is None
    assert S.parse_key(f"u/{USER}/fm/{FID}/a.png\n") is None


# ------------------------------------------------------------------- sweeper backstop
class ListStore:
    def __init__(self, objs: dict[str, datetime]) -> None:
        self.objs = dict(objs)
        self.deleted: list[str] = []

    def list_prefix(self, prefix: str, max_keys: int) -> Any:
        return [{"key": k, "last_modified": t} for k, t in self.objs.items() if k.startswith(prefix)][:max_keys]

    def delete(self, key: str) -> None:
        self.deleted.append(key)
        self.objs.pop(key)


class NoRows:
    def user_count(self) -> int:
        return 0  # an empty user table trips the breaker; face match files are deleted all the same

    def existing_users(self, ids: list[str]) -> set[str]:
        return set()

    existing_photos = existing_generations = existing_videos = lambda self, ids: set()


@pytest.mark.parametrize("mode", ["timer", "cli"])
def test_sweeper_deletes_face_match_files_older_than_an_hour_in_every_mode(mode):
    now = datetime(2026, 12, 12, 12, tzinfo=timezone.utc)
    old_a, old_b = KEY_A, KEY_B
    young = f"u/{USER}/fm/22222222-2222-4222-8222-222222222222/a.jpg"
    photo = f"u/{USER}/c/{FID}/photos/22222222-2222-4222-8222-222222222222.png"  # an old photo: trips the breaker
    store = ListStore({old_a: now - timedelta(minutes=61), old_b: now - timedelta(hours=30),
                       young: now - timedelta(minutes=5), photo: now - timedelta(days=3)})
    rep = S.sweep_orphans(NoRows(), store, delete=True, mode=mode, now=now)
    assert rep.breaker == "empty_user_table" and photo in store.objs  # the breaker still guards row-based deletes
    assert sorted(store.deleted) == sorted([old_a, old_b]) and rep.face_match_expired == 2 and rep.young == 1
    assert rep.as_dict()["faceMatchExpired"] == 2
    dry = ListStore({old_a: now - timedelta(hours=2)})
    assert S.sweep_orphans(NoRows(), dry, delete=False, mode=mode, now=now).face_match_expired == 1
    assert dry.deleted == []
