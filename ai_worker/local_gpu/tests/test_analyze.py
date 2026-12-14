"""analyze_photos job with fakes: facts -> finalize -> job done; failures, retries, splits, re-runs."""

from __future__ import annotations

import io
from datetime import timedelta

import numpy as np
import pytest
from PIL import Image

import imgutil
from clipcart_core.photo_analysis import ANALYZER_VERSION
from clipcart_core.scoring import cosine
from clipcart_local import analyze
from clipcart_local.analyze import parse_payload, photo_thumb_key, process_analyze
from clipcart_local.db import LostLock
from clipcart_local.photos_db import from_vec, to_vec
from clipcart_local.storage import StorageError, StorageNotFound
from clipcart_local.worker import Runtime
from fake_photos import CHAR, USER, FakePhotoRepo, FlakyStorage, IdentityFaces, person_png, pid


class Clock:
    def __init__(self, step: float = 0.0) -> None:
        self.t, self.step = 1000.0, step

    def __call__(self) -> float:
        self.t += self.step
        return self.t


@pytest.fixture
def prepo() -> FakePhotoRepo:
    r = FakePhotoRepo()
    r.add_character()
    return r


@pytest.fixture
def store() -> FlakyStorage:
    return FlakyStorage()


@pytest.fixture
def rt(prepo, store):
    return Runtime(repo=prepo, storage=store, engine=None, faces=IdentityFaces(), clock=Clock())


def put_photo(prepo: FakePhotoRepo, store: FlakyStorage, i: int, data: bytes, **kw) -> str:
    p = prepo.add_photo(i, **kw)
    store.objects[prepo.photos[p]["storage_key"]] = (data, "image/png")
    return p


def claim(prepo: FakePhotoRepo) -> dict:
    job = prepo.claim()
    assert job is not None and job["type"] == "analyze_photos"
    return job


# ------------------------------------------------------------------- happy path
def test_happy_path_facts_finalize_done_and_thumbnails(prepo, store, rt):
    a1 = put_photo(prepo, store, 1, person_png(1, 1))
    a2 = put_photo(prepo, store, 2, person_png(1, 2, 640, 512))
    flat = put_photo(prepo, store, 3, imgutil.uniform_png(512, 512))
    jid = prepo.add_job()
    res = process_analyze(rt, claim(prepo))
    assert res.status == "succeeded"

    st = prepo.by_status()
    assert st[a1] == ("accepted", None, "train") and st[a2] == ("accepted", None, "train")
    assert st[flat] == ("rejected", "no_face", "unassigned")
    for p in (a1, a2):
        row = prepo.photos[p]
        assert row["analysis"]["v"] == ANALYZER_VERSION and row["analysis"]["thumbKey"] == photo_thumb_key(USER, CHAR, p)
        assert row["analysis"]["consistency"] > 0.28 and 0 < row["quality"] <= 1
        assert float(np.linalg.norm(from_vec(row["embedding"]).astype(np.float64))) == pytest.approx(1.0, abs=1e-4)
        assert row["face_bbox"]["w"] > 0 and set(row["face_pose"]) == {"yaw", "pitch", "roll"}
        data, ctype = store.objects[photo_thumb_key(USER, CHAR, p)]
        assert ctype == "image/webp"
        with Image.open(io.BytesIO(data)) as im:
            assert im.format == "WEBP" and max(im.size) == 256
    assert prepo.photos[a2]["width"] == 640
    assert photo_thumb_key(USER, CHAR, flat) in store.objects  # a no-face photo still gets a thumbnail

    ref = from_vec(prepo.characters[CHAR]["arcface_ref"])
    assert float(np.linalg.norm(ref.astype(np.float64))) == pytest.approx(1.0, abs=1e-4)
    j = prepo.jobs[jid]
    assert j["status"] == "done"
    r = j["result"]
    assert (r["analyzed"], r["accepted"], r["rejected"], r["holdout"]) == (3, 2, 1, 0)
    assert r["byReason"] == {"no_face": 1} and r["referencePhotoId"] in (a1, a2) and r["durationMs"] >= 0
    assert "embedding" not in str(r)


def test_different_person_is_rejected(prepo, store, rt):
    ids = [put_photo(prepo, store, i, person_png(1, i)) for i in range(1, 4)]
    odd = put_photo(prepo, store, 4, person_png(2, 4))
    prepo.add_job()
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    st = prepo.by_status()
    assert all(st[i][0] == "accepted" for i in ids)
    assert st[odd] == ("rejected", "different_person", "unassigned")


def test_missing_object_is_unreadable(prepo, store, rt):
    ok = put_photo(prepo, store, 1, person_png(1, 1))
    gone = prepo.add_photo(2)  # row exists, object does not
    prepo.add_job()
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert prepo.by_status()[gone] == ("rejected", "unreadable", "unassigned")
    assert prepo.by_status()[ok][0] == "accepted"
    assert prepo.photos[gone]["sha256"] is None


def test_real_storage_not_found_class_is_unreadable(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    store.get_error = StorageNotFound("NoSuchKey")
    prepo.add_job()
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert prepo.by_status()[p] == ("rejected", "unreadable", "unassigned")


def test_garbage_bytes_are_unreadable(prepo, store, rt):
    p = put_photo(prepo, store, 1, b"definitely not an image")
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert prepo.by_status()[p] == ("rejected", "unreadable", "unassigned")


# ------------------------------------------------------------------- failures
def test_storage_5xx_retries_with_backoff_and_photos_stay_analyzing(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job()
    store.get_error = StorageError("EndpointConnectionError")
    res = process_analyze(rt, claim(prepo))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
    assert prepo.jobs[jid]["delay"] == timedelta(seconds=60)
    assert prepo.photos[p]["status"] == "analyzing" and "reset_analyzing" not in prepo.calls


def test_facts_written_before_a_storage_error_are_kept(prepo, store, rt):
    first = put_photo(prepo, store, 1, person_png(1, 1))
    second = put_photo(prepo, store, 2, person_png(1, 2))
    prepo.add_job()

    def fail_second(key):
        if second in key:
            store.get_error = StorageError("ReadTimeout")

    store.on_get = fail_second
    assert process_analyze(rt, claim(prepo)).status == "waiting"
    assert prepo.photos[first]["analysis"]["v"] == ANALYZER_VERSION  # kept
    # retry: only the second photo is downloaded again
    store.on_get, store.get_error, store.gets = None, None, []
    prepo.jobs[next(iter(prepo.jobs))].pop("delay")
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == [prepo.photos[second]["storage_key"]]
    assert prepo.photos[first]["status"] == prepo.photos[second]["status"] == "accepted"


def test_final_failure_resets_photos_with_error(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job(attempts=2)
    store.get_error = StorageError("EndpointConnectionError")
    res = process_analyze(rt, claim(prepo))  # attempt 3 of 3
    assert res.status == "failed" and prepo.jobs[jid]["status"] == "failed"
    assert prepo.photos[p]["status"] == "uploaded" and prepo.photos[p]["analysis"] == {"error": "STORAGE_ERROR"}


def test_worker_bug_is_a_final_failure_and_resets_photos(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job()
    rt.faces = None  # AttributeError inside analyze_photo
    res = process_analyze(rt, claim(prepo))
    assert res.status == "failed" and res.failure.reason == "unexpected_local"
    assert prepo.jobs[jid]["status"] == "failed"
    assert prepo.photos[p]["status"] == "uploaded" and prepo.photos[p]["analysis"]["error"] == "INTERNAL"


@pytest.mark.parametrize(
    "payload",
    [None, [], {"reason": "upload"}, {"characterId": "nope"}, {"characterId": CHAR, "reason": "drop tables"},
     {"characterId": CHAR, "photoIds": ["x"]}, {"characterId": CHAR, "photoIds": "abc"}],
)
def test_bad_payload_is_a_final_validation_failure(prepo, rt, payload):
    jid = prepo.add_job(payload if payload is not None else {})
    if payload is None:
        prepo.jobs[jid]["payload"] = None
    res = process_analyze(rt, claim_any(prepo))
    assert res.status == "failed" and res.failure.code == "VALIDATION_FAILED" and not res.failure.retryable
    assert prepo.jobs[jid]["status"] == "failed"


def claim_any(prepo):
    job = prepo.claim()
    assert job is not None
    return job


def test_parse_payload_normalizes():
    cid, ids, err = parse_payload({"characterId": CHAR.upper(), "reason": "reanalyze", "photoIds": [pid(1).upper()]})
    assert err is None and cid == CHAR and ids == [pid(1)]
    assert parse_payload({"characterId": CHAR, "photoIds": None})[2] is None


# ------------------------------------------------------------------- concurrency and lifecycle
def test_photo_deleted_mid_run_is_skipped(prepo, store, rt):
    keep = put_photo(prepo, store, 1, person_png(1, 1))
    gone = put_photo(prepo, store, 2, person_png(1, 2))
    prepo.add_job()

    def delete_gone(key):
        if keep in key:
            prepo.photos.pop(gone)

    store.on_get = delete_gone
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert gone not in prepo.photos and prepo.photos[keep]["status"] == "accepted"
    assert prepo.jobs[next(iter(prepo.jobs))]["result"]["analyzed"] == 1


def test_deleted_character_is_skipped(prepo, store, rt):
    jid = prepo.add_job({"characterId": "22222222-2222-4222-8222-222222222222", "reason": "upload"})
    res = process_analyze(rt, claim(prepo))
    assert res.status == "skipped" and prepo.jobs[jid]["result"] == {"skipped": "character_deleted"}


def test_lost_lock_during_finalize_writes_nothing(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job()

    def steal(repo, job):
        repo.jobs[job["id"]].update(status="waiting", locked_by=None)  # reset by a sweeper

    prepo.on_finalize = steal
    with pytest.raises(LostLock):
        process_analyze(rt, claim(prepo))
    assert prepo.photos[p]["status"] == "analyzing"  # facts written, verdict not
    assert prepo.characters[CHAR]["arcface_ref"] is None and prepo.jobs[jid]["status"] == "waiting"
    assert "reset_analyzing" not in prepo.calls


def test_finalize_only_job_makes_zero_downloads(prepo, store, rt):
    a = [put_photo(prepo, store, i, person_png(1, i)) for i in range(1, 6)]
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert all(prepo.photos[x]["status"] == "accepted" for x in a)
    # the user deletes one accepted photo: the web queues reason=delete
    prepo.photos.pop(a[0])
    store.gets.clear()
    jid = prepo.add_job({"characterId": CHAR, "reason": "delete"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == []
    assert prepo.jobs[jid]["result"]["analyzed"] == 0 and prepo.jobs[jid]["result"]["accepted"] == 4
    # a re-check of an analysed photo (reset to uploaded by the web) is finalize-only as well
    prepo.photos[a[1]].update(status="uploaded", reject_reason=None)
    prepo.add_job({"characterId": CHAR, "reason": "reanalyze", "photoIds": [a[1]]})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == [] and prepo.photos[a[1]]["status"] == "accepted"


def test_holdouts_are_sticky_across_jobs(prepo, store, rt):
    first = [put_photo(prepo, store, i, person_png(1, i)) for i in range(1, 9)]
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    hold1 = {k for k, v in prepo.by_status().items() if v[2] == "holdout"}
    assert len(hold1) == 2
    for i in range(9, 13):
        put_photo(prepo, store, i, person_png(1, i))
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    hold2 = {k for k, v in prepo.by_status().items() if v[2] == "holdout"}
    assert hold1 < hold2 and len(hold2) == 3
    assert prepo.jobs[list(prepo.jobs)[-1]]["result"]["referencePhotoId"] not in hold2
    assert len(first) == 8


def test_version_bump_reanalyzes(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert prepo.photos[p]["status"] == "accepted"
    prepo.photos[p]["analysis"]["v"] = "a0"  # facts from an older analyzer
    store.gets.clear()
    prepo.add_job({"characterId": CHAR, "reason": "backfill"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert len(store.gets) == 1 and prepo.photos[p]["analysis"]["v"] == ANALYZER_VERSION


def test_deadline_split_enqueues_a_followup(prepo, store, rt):
    ids = [put_photo(prepo, store, i, person_png(1, i)) for i in range(1, 5)]
    first = prepo.add_job()
    rt.clock = Clock(step=100.0)  # each clock read is 100 s later: only the first photos fit in 240 s
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    r = prepo.jobs[first]["result"]
    assert r["deferred"] > 0 and r["analyzed"] + r["deferred"] == 4
    left = [i for i in ids if prepo.photos[i]["status"] == "analyzing"]
    assert len(left) == r["deferred"]
    follow = [j for j in prepo.jobs.values() if j["payload"].get("reason") == "followup"]
    assert len(follow) == 1 and follow[0]["status"] == "waiting"
    rt.clock = Clock()
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert all(prepo.photos[i]["status"] == "accepted" for i in ids)


def test_followup_reuses_a_waiting_job(prepo, store, rt):
    for i in range(1, 4):
        put_photo(prepo, store, i, person_png(1, i))
    prepo.add_job()
    job = claim(prepo)
    waiting = prepo.add_job()  # the web queued another one meanwhile (new upload)
    rt.clock = Clock(step=200.0)
    process_analyze(rt, job)
    assert [j["id"] for j in prepo.jobs.values() if j["status"] == "waiting"] == [waiting]


def test_thumbnail_upload_failure_is_not_a_failure(prepo, store, rt):
    p = put_photo(prepo, store, 1, person_png(1, 1))
    store.put_error = StorageError("AccessDenied")
    prepo.add_job()
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert prepo.photos[p]["status"] == "accepted" and "thumbKey" not in prepo.photos[p]["analysis"]


def test_running_analyze_job_blocks_a_second_one_for_the_same_character(prepo):
    prepo.add_job()
    prepo.add_job()
    assert prepo.claim() is not None
    assert prepo.claim() is None


def test_vec_codec_round_trip_and_guards():
    v = np.random.default_rng(0).standard_normal(512)
    v = (v / np.linalg.norm(v)).astype(np.float32)
    back = from_vec(to_vec(v))
    assert cosine(back, v) == pytest.approx(1.0, abs=1e-6)
    assert to_vec(None) is None and from_vec(None) is None
    for bad in (np.ones(511) / np.sqrt(511), np.full(512, np.nan), np.ones(512)):
        with pytest.raises(ValueError):
            to_vec(bad)
    with pytest.raises(ValueError):
        from_vec("[1,2,3]")


def test_module_constants():
    assert analyze.ANALYZE_DEADLINE_S < 300
    assert photo_thumb_key("u1", "c1", "p1") == "u/u1/c/c1/photos/p1-thumb.webp"


def test_a_long_merged_photo_id_list_is_accepted():
    """The web merges ids into a waiting job; a list over 100 must not fail the job for good."""
    ids = [pid(i) for i in range(120)]
    cid, got, err = parse_payload({"characterId": CHAR, "reason": "upload", "photoIds": ids})
    assert err is None and got == ids
    assert parse_payload({"characterId": CHAR, "photoIds": [pid(i) for i in range(analyze.MAX_PAYLOAD_PHOTO_IDS + 1)]})[2]
