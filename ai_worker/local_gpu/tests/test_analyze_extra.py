"""Edge cases from the hostile test round (track A, tester 3), kept as regression tests.

Hostile tester 3: the analyze_photos worker job with fakes (FakePhotoRepo / FlakyStorage / IdentityFaces).

No DB, no network, no GPU. Every test cites the plan (try1-planB.md) section it checks.
"""

from __future__ import annotations

import io
import json
from datetime import timedelta

import numpy as np
import pytest
from PIL import Image

import imgutil
from clipcart_core.photo_analysis import ANALYZER_VERSION
from clipcart_local import analyze
from clipcart_local.analyze import parse_payload, photo_thumb_key, process_analyze
from clipcart_local.db import LostLock
from clipcart_local.photos_db import from_vec
from clipcart_local.storage import StorageError
from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_OK, Runtime, StopFlag, run_loop
from fake_photos import CHAR, USER, FakePhotoRepo, FlakyStorage, IdentityFaces, person_png, pid

CHAR2 = "33333333-3333-4333-8333-333333333333"
RESULT_KEYS = {"analyzed", "accepted", "rejected", "byReason", "holdout", "referencePhotoId", "durationMs"}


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


def put(prepo, store, i, data, **kw) -> str:
    p = prepo.add_photo(i, **kw)
    store.objects[prepo.photos[p]["storage_key"]] = (data, "image/png")
    return p


def claim(prepo) -> dict:
    j = prepo.claim()
    assert j is not None
    return j


def snapshot(prepo) -> dict:
    return {k: (p["status"], p["reject_reason"], p["role"], p["quality"]) for k, p in prepo.photos.items()}


def undelay(prepo, jid):
    prepo.jobs[jid].pop("delay", None)


# --------------------------------------------------------------------------- retries vs final errors
def test_full_retry_cycle_backoff_then_final_reset_then_recovery(prepo, store, rt):
    """Plan §3.3 (5xx -> retryable STORAGE_ERROR, facts kept), §5 'retry with backoff', §3.6 (final failure resets
    photos still analyzing to uploaded with analysis.error = code), A4 (the next job only downloads what is missing)
    and §3.4 (finalize clears the error)."""
    ok = put(prepo, store, 1, person_png(1, 1))
    bad = put(prepo, store, 2, person_png(1, 2))
    jid = prepo.add_job()
    bad_key = prepo.photos[bad]["storage_key"]

    def flaky(key):
        store.get_error = StorageError("EndpointConnectionError") if key == bad_key else None

    store.on_get = flaky
    delays = []
    for attempt in (1, 2, 3):
        res = process_analyze(rt, claim(prepo))
        if attempt < 3:
            assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR"
            delays.append(prepo.jobs[jid]["delay"])
            assert prepo.photos[ok]["status"] == prepo.photos[bad]["status"] == "analyzing"
            undelay(prepo, jid)
        else:
            assert res.status == "failed"
    assert delays == [timedelta(seconds=60), timedelta(seconds=120)]  # 30 s * 2^attempts, growing
    assert prepo.jobs[jid]["status"] == "failed"
    # both photos back to uploaded with the code; the analysed one keeps its facts (A4: no re-download later)
    assert prepo.photos[ok]["status"] == prepo.photos[bad]["status"] == "uploaded"
    assert prepo.photos[ok]["analysis"]["error"] == "STORAGE_ERROR" and prepo.photos[ok]["analysis"]["v"] == ANALYZER_VERSION
    assert prepo.photos[bad]["analysis"] == {"error": "STORAGE_ERROR"}
    # the first photo was downloaded exactly once over 3 attempts
    assert store.gets.count(prepo.photos[ok]["storage_key"]) == 1

    # the user presses Re-check: storage is healthy again
    store.on_get, store.get_error = None, None
    store.gets.clear()
    j2 = prepo.add_job({"characterId": CHAR, "reason": "reanalyze"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == [bad_key]
    assert prepo.photos[ok]["status"] == prepo.photos[bad]["status"] == "accepted"
    assert all("error" not in p["analysis"] for p in prepo.photos.values())
    assert prepo.jobs[j2]["result"]["analyzed"] == 1


def test_worker_bug_mid_set_is_final_and_resets_every_analyzing_photo(prepo, store, rt):
    """Plan §3.6 + risk 'Photos stuck in analyzing': an unexpected exception on photo 2 of 3 is a final failure and no
    photo is left spinning in `analyzing`."""
    ids = [put(prepo, store, i, person_png(1, i)) for i in (1, 2, 3)]
    jid = prepo.add_job()
    real = rt.faces
    calls = {"n": 0}

    class Boom:
        def detect(self, rgb):
            calls["n"] += 1
            if calls["n"] == 2:
                raise RuntimeError("onnxruntime exploded")
            return real.detect(rgb)

        def score_embedding_norm(self, rgb, face):
            return real.score_embedding_norm(rgb, face)

    rt.faces = Boom()
    res = process_analyze(rt, claim(prepo))
    assert res.status == "failed" and not res.failure.retryable
    assert prepo.jobs[jid]["status"] == "failed"
    assert [prepo.photos[i]["status"] for i in ids] == ["uploaded"] * 3
    assert all(prepo.photos[i]["analysis"]["error"] == res.failure.code for i in ids)


def test_lost_lock_while_recording_a_failure_propagates_and_never_resets_photos(prepo, store, rt):
    """Plan §3.4: 'A lost lock raises LostLock and the existing loop handles it'. If the job was taken away (sweeper)
    before a storage error is recorded, this worker must not reset the photos another worker now owns."""
    p = put(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job()

    def stolen(key):
        prepo.jobs[jid].update(status="running", locked_by="other-host:9")
        store.get_error = StorageError("ReadTimeout")

    store.on_get = stolen
    with pytest.raises(LostLock):
        process_analyze(rt, claim(prepo))
    assert "reset_analyzing" not in prepo.calls
    assert prepo.photos[p]["status"] == "analyzing" and prepo.jobs[jid]["locked_by"] == "other-host:9"


def test_reset_failure_never_masks_the_failed_status(prepo, store, rt):
    """Plan §3.6: the final failure is recorded even if the photo reset itself fails."""
    put(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job(attempts=2)
    store.get_error = StorageError("EndpointConnectionError")

    def broken(cid, code):
        raise RuntimeError("db gone")

    prepo.reset_analyzing = broken
    res = process_analyze(rt, claim(prepo))
    assert res.status == "failed" and prepo.jobs[jid]["status"] == "failed"


@pytest.mark.parametrize("payload", [
    {"characterId": CHAR, "reason": "upload", "photoIds": [pid(i) for i in range(analyze.MAX_PAYLOAD_PHOTO_IDS + 1)]},
    {"characterId": f" {CHAR}", "reason": "upload"},
    {"characterId": CHAR, "reason": None},
    {"characterId": 12345, "reason": "upload"},
    {"characterId": CHAR, "reason": "upload", "photoIds": [pid(1), None]},
    "not-an-object",
])
def test_bad_payloads_are_final_and_touch_no_photo(prepo, store, rt, payload):
    """Plan §3.1 + risk register: a bad payload is a final VALIDATION failure (no retry) and nothing is read or marked."""
    p = put(prepo, store, 1, person_png(1, 1))
    jid = prepo.add_job({"characterId": CHAR})
    prepo.jobs[jid]["payload"] = payload
    job = dict(prepo.jobs[jid])
    prepo.jobs[jid].update(status="running", locked_by=prepo.worker_id, attempts=1)
    job.update(status="running", locked_by=prepo.worker_id, attempts=1)
    res = process_analyze(rt, job)
    assert res.status == "failed" and res.failure.code == "VALIDATION_FAILED" and not res.failure.retryable
    assert prepo.photos[p]["status"] == "uploaded" and store.gets == []
    assert "mark_analyzing" not in prepo.calls and "load_character" not in prepo.calls


def test_payload_limits_and_defaults():
    """Plan A2 payload {characterId, reason, photoIds?}: 100 ids is fine, uppercase ids normalised, reason optional."""
    ids = [pid(i).upper() for i in range(100)]
    cid, out, err = parse_payload({"characterId": CHAR.upper(), "photoIds": ids})
    assert err is None and cid == CHAR and out == [x.lower() for x in ids]
    for reason in ("upload", "delete", "reanalyze", "backfill", "followup"):
        assert parse_payload({"characterId": CHAR, "reason": reason})[2] is None


# --------------------------------------------------------------------------- scope of a job
def test_deleted_character_reads_and_writes_nothing(prepo, store, rt):
    """Plan §3.1: character missing -> finish_skipped('character_deleted'), nothing else."""
    jid = prepo.add_job({"characterId": CHAR2, "reason": "upload"})
    before = snapshot(prepo)
    res = process_analyze(rt, claim(prepo))
    assert res.status == "skipped" and prepo.jobs[jid]["status"] == "done"
    assert prepo.jobs[jid]["result"] == {"skipped": "character_deleted"}
    assert store.gets == [] and store.objects == {} and snapshot(prepo) == before
    assert "mark_analyzing" not in prepo.calls and "finalize" not in prepo.calls


def test_pending_upload_and_other_characters_photos_are_never_touched(prepo, store, rt):
    """Plan §3.2 (todo = this character's uploaded/analyzing photos + listed ones) and §3.3 (WHERE id AND character_id):
    a pending_upload photo and another character's photo listed in photoIds are neither downloaded nor changed."""
    prepo.add_character(CHAR2)
    mine = put(prepo, store, 1, person_png(1, 1))
    pending = put(prepo, store, 2, person_png(1, 2), status="pending_upload")
    theirs = put(prepo, store, 3, person_png(2, 3), cid=CHAR2)
    jid = prepo.add_job({"characterId": CHAR, "reason": "reanalyze", "photoIds": [mine, pending, theirs]})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == [prepo.photos[mine]["storage_key"]]
    assert prepo.photos[pending]["status"] == "pending_upload" and prepo.photos[pending]["analysis"] is None
    assert prepo.photos[theirs]["status"] == "uploaded" and prepo.photos[theirs]["analysis"] is None
    r = prepo.jobs[jid]["result"]
    assert (r["analyzed"], r["accepted"], r["rejected"]) == (1, 1, 0)
    assert prepo.characters[CHAR2]["arcface_ref"] is None


def test_two_characters_on_one_runtime_do_not_leak_state(prepo, store, rt):
    """Plan A2 (jobs are per character): one long-lived Runtime runs char1 then char2; char2's verdict and arcface_ref
    come from char2's photos only, and char1's rows are untouched by char2's job."""
    prepo.add_character(CHAR2, user_id="user-2")
    c1 = [put(prepo, store, i, person_png(1, i)) for i in (1, 2, 3)]
    c2 = [put(prepo, store, i, person_png(2, i), cid=CHAR2) for i in (4, 5)]
    j1 = prepo.add_job({"characterId": CHAR, "reason": "upload"})
    j2 = prepo.add_job({"characterId": CHAR2, "reason": "upload"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    after1 = {k: dict(prepo.photos[k]) for k in c1}
    assert all(prepo.photos[k]["status"] == "uploaded" for k in c2)
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert {k: dict(prepo.photos[k]) for k in c1} == after1
    assert all(prepo.photos[k]["status"] == "accepted" for k in c2)  # person 2 is the only identity in char2
    r1, r2 = prepo.jobs[j1]["result"], prepo.jobs[j2]["result"]
    assert r1["referencePhotoId"] in c1 and r2["referencePhotoId"] in c2
    assert (r1["accepted"], r2["accepted"]) == (3, 2)
    ref1 = from_vec(prepo.characters[CHAR]["arcface_ref"])
    ref2 = from_vec(prepo.characters[CHAR2]["arcface_ref"])
    assert float(ref1 @ ref2) < 0.5  # two different people
    for k in c2:
        assert prepo.photos[k]["analysis"]["thumbKey"] == photo_thumb_key("user-2", CHAR2, k)


def test_rerun_with_no_new_photos_is_finalize_only_and_identical(prepo, store, rt):
    """Plan A4 (finalize-only re-runs, zero downloads) + A6 (no reshuffle): a second job over an unchanged set changes
    nothing: same statuses, roles, quality and arcface_ref; result.analyzed == 0."""
    for i in range(1, 10):
        put(prepo, store, i, person_png(1, i))
    put(prepo, store, 10, person_png(2, 10))
    put(prepo, store, 11, imgutil.uniform_png(512, 512))
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    before, ref_before = snapshot(prepo), prepo.characters[CHAR]["arcface_ref"]
    r1 = prepo.jobs[list(prepo.jobs)[-1]]["result"]
    store.gets.clear()
    j2 = prepo.add_job({"characterId": CHAR, "reason": "reanalyze"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == []
    assert snapshot(prepo) == before and prepo.characters[CHAR]["arcface_ref"] == ref_before
    r2 = prepo.jobs[j2]["result"]
    assert r2["analyzed"] == 0
    assert {k: r2[k] for k in ("accepted", "rejected", "byReason", "holdout", "referencePhotoId")} == \
        {k: r1[k] for k in ("accepted", "rejected", "byReason", "holdout", "referencePhotoId")}


def test_new_upload_during_a_run_is_left_for_the_next_job(prepo, store, rt):
    """Plan §6 'upload during analysis': finalize reads the set fresh; a photo that arrived after this job marked its
    photos (no facts yet) is not decided by it and stays `uploaded` for the waiting job, which then analyses it."""
    a = put(prepo, store, 1, person_png(1, 1))
    prepo.add_job()
    late = {}

    def upload_late(key):
        if not late:
            late["id"] = put(prepo, store, 2, person_png(1, 2))
            late["job"] = prepo.add_job()  # the web's enqueue for the new upload

    store.on_get = upload_late
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    store.on_get = None
    assert prepo.photos[a]["status"] == "accepted"
    assert prepo.photos[late["id"]]["status"] == "uploaded" and prepo.photos[late["id"]]["reject_reason"] is None
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert prepo.photos[late["id"]]["status"] == "accepted"
    assert prepo.jobs[late["job"]]["result"]["analyzed"] == 1


def test_deleting_a_holdout_recomputes_roles_and_ref_without_downloads(prepo, store, rt):
    """Plan §4 DELETE of an accepted photo -> reason 'delete' finalize-only job that recomputes roles and arcface_ref
    (A4: zero downloads); A6: with 7 accepted the target is 1 and the surviving stored holdout is kept;
    §1.6: arcface_ref is then that holdout's embedding."""
    for i in range(1, 9):
        put(prepo, store, i, person_png(1, i))
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    holds = sorted(k for k, p in prepo.photos.items() if p["role"] == "holdout")
    assert len(holds) == 2
    prepo.photos.pop(holds[0])
    store.gets.clear()
    jid = prepo.add_job({"characterId": CHAR, "reason": "delete"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert store.gets == []
    now_hold = [k for k, p in prepo.photos.items() if p["role"] == "holdout"]
    assert now_hold == [holds[1]]
    ref = from_vec(prepo.characters[CHAR]["arcface_ref"]).astype(np.float64)
    emb = from_vec(prepo.photos[holds[1]]["embedding"]).astype(np.float64)
    assert float(ref @ (emb / np.linalg.norm(emb))) == pytest.approx(1.0, abs=1e-5)
    assert prepo.jobs[jid]["result"]["holdout"] == 1 and prepo.jobs[jid]["result"]["referencePhotoId"] != holds[1]


def test_deleting_every_photo_clears_arcface_ref(prepo, store, rt):
    """Plan §1.6: arcface_ref is NULL when 0 accepted; a finalize-only job over an empty set must clear it."""
    ids = [put(prepo, store, i, person_png(1, i)) for i in (1, 2)]
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert prepo.characters[CHAR]["arcface_ref"] is not None
    for k in ids:
        prepo.photos.pop(k)
    jid = prepo.add_job({"characterId": CHAR, "reason": "delete"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert prepo.characters[CHAR]["arcface_ref"] is None
    r = prepo.jobs[jid]["result"]
    assert (r["accepted"], r["rejected"], r["referencePhotoId"]) == (0, 0, None)


def test_version_bump_also_reanalyses_rejected_photos(prepo, store, rt):
    """Plan §3.2: accepted AND rejected photos whose analysis.v != ANALYZER_VERSION are re-analysed (downloaded)."""
    flat = put(prepo, store, 1, imgutil.uniform_png(512, 512))
    good = put(prepo, store, 2, person_png(1, 2))
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert prepo.photos[flat]["reject_reason"] == "no_face"
    for k in (flat, good):
        prepo.photos[k]["analysis"]["v"] = "a0"
    store.gets.clear()
    prepo.add_job({"characterId": CHAR, "reason": "backfill"})
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert sorted(store.gets) == sorted(prepo.photos[k]["storage_key"] for k in (flat, good))
    assert all(prepo.photos[k]["analysis"]["v"] == ANALYZER_VERSION for k in (flat, good))


# --------------------------------------------------------------------------- deadline split
def test_deadline_split_leaves_deferred_photos_undecided_and_followup_finishes_them(prepo, store, rt):
    """Plan §3.7: past the 240 s soft deadline the job finalizes what is done and queues a follow-up for the rest
    (deduped per A3). Deferred photos are neither decided nor reset; the follow-up only downloads those."""
    ids = [put(prepo, store, i, person_png(1, i)) for i in range(1, 7)]
    first = prepo.add_job()
    rt.clock = Clock(step=70.0)
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    r = prepo.jobs[first]["result"]
    assert r["deferred"] >= 1 and r["analyzed"] + r["deferred"] == 6 and r["accepted"] == r["analyzed"]
    deferred = [i for i in ids if prepo.photos[i]["status"] == "analyzing"]
    assert len(deferred) == r["deferred"] and all(prepo.photos[i]["analysis"] is None for i in deferred)
    follow = [j for j in prepo.jobs.values() if j["status"] == "waiting"]
    assert len(follow) == 1 and follow[0]["payload"]["reason"] == "followup"
    assert "reset_analyzing" not in prepo.calls
    rt.clock = Clock()
    store.gets.clear()
    assert process_analyze(rt, claim(prepo)).status == "succeeded"
    assert sorted(store.gets) == sorted(prepo.photos[i]["storage_key"] for i in deferred)
    assert all(prepo.photos[i]["status"] == "accepted" for i in ids)
    assert [j for j in prepo.jobs.values() if j["status"] == "waiting"] == []


# --------------------------------------------------------------------------- facts, thumbnails, result
def test_result_has_exactly_the_contract_keys_and_no_embeddings(prepo, store, rt):
    """Plan §3.5: jobs.result = {analyzed, accepted, rejected, byReason, holdout, referencePhotoId, durationMs},
    JSON-serialisable, with no embeddings."""
    for i in range(1, 5):
        put(prepo, store, i, person_png(1, i))
    put(prepo, store, 5, imgutil.uniform_png(512, 512))
    prepo.add_photo(6)  # 404 in storage
    jid = prepo.add_job()
    rt.clock = Clock(step=0.25)
    process_analyze(rt, claim(prepo))
    r = prepo.jobs[jid]["result"]
    assert set(r) == RESULT_KEYS
    assert json.loads(json.dumps(r)) == r and len(json.dumps(r)) < 600
    assert r["byReason"] == {"no_face": 1, "unreadable": 1} and r["holdout"] == 1 and r["accepted"] == 4
    assert isinstance(r["durationMs"], int) and r["durationMs"] > 0


def test_missing_object_gets_no_thumbnail_and_no_sha(prepo, store, rt):
    """Plan §3.3: a 404 is a fact qualityReject='unreadable'; there are no pixels, so no thumbnail is written."""
    gone = prepo.add_photo(1)
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert prepo.photos[gone]["reject_reason"] == "unreadable" and prepo.photos[gone]["sha256"] is None
    assert photo_thumb_key(USER, CHAR, gone) not in store.objects
    assert "thumbKey" not in prepo.photos[gone]["analysis"]


def test_thumbnail_of_exif_rotated_photo_is_upright_256_webp(prepo, store, rt):
    """Plan A9 (256 px WebP thumbnail at u/{u}/c/{c}/photos/{photoId}-thumb.webp, used by the grid) and §5 EXIF
    rotation: the thumbnail is made from the analysed (EXIF-transposed) pixels, so a portrait phone photo stays
    portrait in the grid."""
    portrait = imgutil.face_like_rgb(400, 600, seed=4)
    stored = Image.fromarray(portrait).transpose(Image.Transpose.ROTATE_90)  # sensor 600x400 + orientation 6
    exif = Image.Exif()
    exif[0x0112] = 6
    buf = io.BytesIO()
    stored.save(buf, format="JPEG", quality=92, exif=exif.tobytes())
    p = put(prepo, store, 1, buf.getvalue())
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    key = photo_thumb_key(USER, CHAR, p)
    assert key == f"u/{USER}/c/{CHAR}/photos/{p}-thumb.webp"
    data, ctype = store.objects[key]
    with Image.open(io.BytesIO(data)) as im:
        assert ctype == "image/webp" and im.format == "WEBP"
        assert im.size[1] == 256 and im.size[0] < im.size[1]  # portrait, long side 256
        assert "exif" not in im.info or not im.info.get("exif")
    assert (prepo.photos[p]["width"], prepo.photos[p]["height"]) == (400, 600)


def test_duplicate_reupload_is_rejected_and_the_original_kept(prepo, store, rt):
    """Plan §1.2: the same bytes uploaded twice -> the newer one is `duplicate`, the older stays accepted."""
    data = person_png(1, 1)
    a = put(prepo, store, 1, data)
    put(prepo, store, 2, person_png(1, 2))
    b = put(prepo, store, 3, data)
    prepo.add_job()
    process_analyze(rt, claim(prepo))
    assert prepo.photos[a]["status"] == "accepted"
    assert (prepo.photos[b]["status"], prepo.photos[b]["reject_reason"], prepo.photos[b]["role"]) == \
        ("rejected", "duplicate", "unassigned")
    assert prepo.photos[a]["sha256"] == prepo.photos[b]["sha256"]


# --------------------------------------------------------------------------- the loop
def test_ctrl_c_during_finalize_releases_and_the_rerun_downloads_nothing(prepo, store, rt):
    """Plan §5 'Ctrl-C mid-job is released, and the photos are re-picked next time' + A4: the facts written before
    the interrupt are reused by the re-run (zero downloads)."""
    ids = [put(prepo, store, i, person_png(1, i)) for i in (1, 2)]
    jid = prepo.add_job()

    def interrupt(repo, job):
        repo.on_finalize = None
        raise KeyboardInterrupt

    prepo.on_finalize = interrupt
    assert run_loop(rt, StopFlag(), once=True) == EXIT_INTERRUPTED
    j = prepo.jobs[jid]
    assert j["status"] == "waiting" and j["attempts"] == 0
    assert all(prepo.photos[i]["status"] == "analyzing" for i in ids)
    store.gets.clear()
    assert run_loop(rt, StopFlag(), once=True) == EXIT_OK
    assert store.gets == [] and all(prepo.photos[i]["status"] == "accepted" for i in ids)


def test_unknown_job_type_does_not_stop_the_loop(prepo, store, rt):
    """Plan §3 worker.py: an unknown type is a final failure (HANDLERS.get(..., _unknown)); the loop keeps going and
    runs the next (analyze) job."""
    p = put(prepo, store, 1, person_png(1, 1))
    bad = prepo.add_job({"characterId": CHAR}, type="train_lora")
    good = prepo.add_job()
    prepo.jobs[bad]["created"], prepo.jobs[good]["created"] = 0, 1
    # analyze jobs are prioritised by the claim, so make the unknown one an analyze-priority peer: run it first
    prepo.jobs[bad]["type"] = "mystery"
    assert run_loop(rt, StopFlag(), max_jobs=2) == EXIT_OK
    assert prepo.jobs[bad]["status"] == "failed" and prepo.jobs[bad]["last_error"].startswith("VALIDATION_FAILED")
    assert prepo.jobs[good]["status"] == "done" and prepo.photos[p]["status"] == "accepted"


def test_module_deadline_is_under_the_design_300s():
    """Plan §3.7: soft deadline 240 s, under the design's analyze 300 s."""
    assert analyze.ANALYZE_DEADLINE_S == 240.0
