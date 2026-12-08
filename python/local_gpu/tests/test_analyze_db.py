"""Edge cases from the hostile test round (track A, tester 3), kept as regression tests.

Hostile tester 3: the analyze job's SQL on the REAL dev Postgres (PhotoRepo / PgRepo / CLAIM_SQL).

Rows are seeded for one throwaway user e2e-h3-<ts>@test.clipcart.local (deleted at the end, cascading to its
characters and photos; its jobs are deleted by characterId). Object storage is an in-memory fake, so no S3 call
is made. Jobs are inserted already `running` under this test's own worker id (never `waiting`), except in the
claim tests, which claim them immediately with this user's email filter. Secrets are never printed.
"""

from __future__ import annotations

import json
import math
import threading
import time
import uuid
from datetime import timedelta

import numpy as np
import pytest

from clipcart_core.photo_analysis import ANALYZER_VERSION, REJECT_REASONS
from clipcart_local import db
from clipcart_local.analyze import process_analyze
from clipcart_local.db import CLAIM_SQL, LostLock, PgRepo
from clipcart_local.photos_db import PhotoRepo, to_vec
from clipcart_local.storage import StorageError
from clipcart_local.worker import Runtime
from fake_photos import FlakyStorage, IdentityFaces, person_png

import imgutil

pytestmark = [pytest.mark.integration, pytest.mark.timeout(600)]

WID = f"h3-hostile-host:{uuid.uuid4().hex[:6]}"
RESULT_KEYS = {"analyzed", "accepted", "rejected", "byReason", "holdout", "referencePhotoId", "durationMs"}


# --------------------------------------------------------------------------- fixtures
class World(dict):
    """Test state; its repr never shows the DB URL or connections (pytest prints fixture values on failure)."""

    def __repr__(self) -> str:
        return f"World(uid={self.get('uid')!r}, chars={len(self.get('chars', []))})"


@pytest.fixture(scope="module")
def world():
    from clipcart_local.config import Settings

    settings = Settings.from_env()
    conn = db.connect(settings.database_url)
    ok = conn.execute("SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='character_photos' "
                      "AND column_name='analysis') AS ok").fetchone()["ok"]
    if not ok:
        pytest.skip("migration 0003 not applied")
    ts = int(time.time() * 1000)
    w = World({"url": settings.database_url, "conn": conn, "uid": f"e2e-h3-{ts}",
               "email": f"e2e-h3-{ts}@test.clipcart.local", "chars": [], "conns": []})
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)', (w["uid"], "H3 hostile", w["email"]))
    try:
        yield w
    finally:
        for c in w["conns"]:
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass
        if w["chars"]:
            conn.execute("DELETE FROM jobs WHERE payload->>'characterId' = ANY(%s)", ([str(c) for c in w["chars"]],))
        conn.execute("DELETE FROM jobs WHERE payload->>'generationId' IN "
                     "(SELECT id::text FROM generations WHERE user_id = %s)", (w["uid"],))
        conn.execute('DELETE FROM "user" WHERE id = %s', (w["uid"],))
        left = conn.execute("SELECT count(*) AS n FROM characters WHERE user_id = %s", (w["uid"],)).fetchone()["n"]
        conn.close()
        assert left == 0


@pytest.fixture
def cid(world):
    row = world["conn"].execute(
        "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s, %s, 'h3', now()) "
        "RETURNING id", (world["uid"], f"h3-{uuid.uuid4().hex[:10]}")).fetchone()
    world["chars"].append(row["id"])
    return str(row["id"])


@pytest.fixture
def store():
    return FlakyStorage()


def new_conn(world):
    c = db.connect(world["url"])
    world["conns"].append(c)
    return c


def add_photo(world, store, cid, minute, data=None, *, status="uploaded", pid=None, **cols):
    pid = pid or str(uuid.uuid4())
    key = f"u/{world['uid']}/c/{cid}/photos/{pid}.png"
    if data is not None:
        store.objects[key] = (data, "image/png")
    vals = {"id": pid, "character_id": cid, "storage_key": key, "content_type": "image/png", "size_bytes": 1000,
            "status": status, **cols}
    names = list(vals)
    sql = (f"INSERT INTO character_photos ({', '.join(names)}, created_at) VALUES "
           f"({', '.join('%s' for _ in names)}, '2026-12-01T00:00:00Z'::timestamptz + make_interval(secs => %s))")
    params = [json.dumps(v) if isinstance(v, dict) else v for v in vals.values()] + [minute]
    world["conn"].execute(sql, params)
    return pid


def running_job(world, cid, payload=None, *, worker=WID, attempts=1):
    payload = payload or {"characterId": cid, "reason": "upload"}
    return world["conn"].execute(
        "INSERT INTO jobs (type, status, payload, attempts, locked_at, locked_by, request_id) "
        "VALUES ('analyze_photos', 'running', %s::jsonb, %s, now(), %s, 'h3-req') RETURNING *",
        (json.dumps(payload), attempts, worker)).fetchone()


def runtime(world, store, clock=None):
    repo = PgRepo(world["conn"], WID, types=("analyze_photos",), email_like=world["email"])
    kw = {"clock": clock} if clock else {}
    return Runtime(repo=repo, storage=store, engine=None, faces=IdentityFaces(), **kw)


def photos(world, cid):
    return {str(r["id"]): r for r in world["conn"].execute(
        "SELECT id, status, reject_reason, role, quality, analysis, analyzed_at, sha256, width, height, face_bbox, "
        "face_pose, arcface_embedding IS NOT NULL AS emb FROM character_photos WHERE character_id = %s", (cid,))}


def job_row(world, jid):
    return world["conn"].execute("SELECT * FROM jobs WHERE id = %s", (jid,)).fetchone()


class Clock:
    def __init__(self, step=0.0):
        self.t, self.step = 1000.0, step

    def __call__(self):
        self.t += self.step
        return self.t


# --------------------------------------------------------------------------- full job on real SQL
def test_full_job_on_real_sql_matches_the_contract(world, store, cid):
    """Plan §3.2-§3.5 on the real schema: statuses, snake reasons (A8 CHECK), roles, analyzed_at, arcface_ref norm 1,
    job done with the §3.5 result, pending_upload untouched, and A7: PgRepo.reference_photo == result.referencePhotoId."""
    a = [add_photo(world, store, cid, i, person_png(1, i)) for i in (1, 2, 3)]
    other = add_photo(world, store, cid, 4, person_png(2, 4))
    flat = add_photo(world, store, cid, 5, imgutil.uniform_png(512, 512))
    gone = add_photo(world, store, cid, 6, None)
    pending = add_photo(world, store, cid, 7, person_png(1, 7), status="pending_upload")
    job = running_job(world, cid)
    res = process_analyze(runtime(world, store), job)
    assert res.status == "succeeded"
    rows = photos(world, cid)
    assert all((rows[x]["status"], rows[x]["role"]) == ("accepted", "train") for x in a)
    assert (rows[other]["status"], rows[other]["reject_reason"]) == ("rejected", "different_person")
    assert rows[flat]["reject_reason"] == "no_face" and rows[gone]["reject_reason"] == "unreadable"
    assert rows[gone]["sha256"] is None
    for x in a + [other, flat, gone]:
        assert rows[x]["analyzed_at"] is not None and rows[x]["analysis"]["v"] == ANALYZER_VERSION
    for x in a:
        r = rows[x]
        assert r["emb"] and 0 < r["quality"] <= 1 and r["analysis"]["consistency"] >= 0.28
        assert r["analysis"]["thumbKey"] == f"u/{world['uid']}/c/{cid}/photos/{x}-thumb.webp"
        assert r["width"] == 512 and set(r["face_pose"]) == {"yaw", "pitch", "roll"} and r["face_bbox"]["w"] > 0
        assert len(r["sha256"]) == 64
    p = rows[pending]
    assert p["status"] == "pending_upload" and p["analysis"] is None and p["analyzed_at"] is None
    n = world["conn"].execute("SELECT vector_norm(arcface_ref) AS n FROM characters WHERE id = %s", (cid,)).fetchone()["n"]
    assert abs(n - 1.0) < 1e-4
    j = job_row(world, job["id"])
    assert j["status"] == "done" and j["finished_at"] is not None and j["last_error"] is None
    assert set(j["result"]) == RESULT_KEYS
    assert (j["result"]["analyzed"], j["result"]["accepted"], j["result"]["rejected"]) == (6, 3, 3)
    ref = PgRepo(world["conn"], WID).reference_photo(cid)
    assert str(ref["id"]) == j["result"]["referencePhotoId"]


def test_rerun_on_real_sql_is_finalize_only_and_stable(world, store, cid):
    """Plan A4 (zero downloads) + A6 (no reshuffle) on the real DB: re-decide from stored facts gives the same rows
    (float4 quality round trip included) and the same arcface_ref."""
    for i in range(1, 10):
        add_photo(world, store, cid, i, person_png(1, i))
    process_analyze(runtime(world, store), running_job(world, cid))
    q = "SELECT id, status, reject_reason, role, quality FROM character_photos WHERE character_id = %s ORDER BY id"
    before = world["conn"].execute(q, (cid,)).fetchall()
    ref_before = world["conn"].execute("SELECT arcface_ref::text AS r FROM characters WHERE id=%s", (cid,)).fetchone()["r"]
    store.gets.clear()
    j2 = running_job(world, cid, {"characterId": cid, "reason": "reanalyze"})
    assert process_analyze(runtime(world, store), j2).status == "succeeded"
    assert store.gets == []
    assert world["conn"].execute(q, (cid,)).fetchall() == before
    ref_after = world["conn"].execute("SELECT arcface_ref::text AS r FROM characters WHERE id=%s", (cid,)).fetchone()["r"]
    assert ref_after == ref_before
    assert sum(1 for r in before if r["role"] == "holdout") == 2


def test_lost_lock_rolls_back_the_whole_finalize(world, store, cid):
    """Plan §3.4: job done is guarded by locked_by; a lost lock raises LostLock and the decision is rolled back
    (no status/role/quality/analyzed_at/arcface_ref written, the job row untouched)."""
    ids = [add_photo(world, store, cid, i, person_png(1, i)) for i in (1, 2)]
    job = running_job(world, cid, worker="someone-else:1")
    with pytest.raises(LostLock):
        process_analyze(runtime(world, store), job)
    rows = photos(world, cid)
    for x in ids:
        assert rows[x]["status"] == "analyzing" and rows[x]["role"] == "unassigned"
        assert rows[x]["analyzed_at"] is None and rows[x]["reject_reason"] is None
        assert "consistency" not in rows[x]["analysis"]  # facts are written, the verdict is not
    c = world["conn"].execute("SELECT arcface_ref IS NULL AS n FROM characters WHERE id=%s", (cid,)).fetchone()
    assert c["n"]
    j = job_row(world, job["id"])
    assert (j["status"], j["locked_by"], j["result"]) == ("running", "someone-else:1", None)


# --------------------------------------------------------------------------- PhotoRepo SQL pieces
def test_mark_analyzing_selects_exactly_the_plan_set(world, store, cid, request):
    """Plan §3.2: todo = uploaded/analyzing + listed photoIds + accepted/rejected with analysis.v != version;
    never pending_upload, never another character's photo (even when listed)."""
    cur = {"v": ANALYZER_VERSION, "qualityReject": None}
    up = add_photo(world, store, cid, 1)
    an = add_photo(world, store, cid, 2, status="analyzing")
    acc_cur = add_photo(world, store, cid, 3, status="accepted", role="train", analysis=cur)
    acc_old = add_photo(world, store, cid, 4, status="accepted", role="train", analysis={"v": "a0"})
    rej_null = add_photo(world, store, cid, 5, status="rejected", reject_reason="no_face")
    listed = add_photo(world, store, cid, 6, status="rejected", reject_reason="too_blurry",
                       analysis={"v": ANALYZER_VERSION, "qualityReject": "too_blurry"})
    pend = add_photo(world, store, cid, 7, status="pending_upload")
    other_c = world["conn"].execute(
        "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s, %s, 'h3', now()) "
        "RETURNING id", (world["uid"], f"h3-o-{uuid.uuid4().hex[:8]}")).fetchone()["id"]
    world["chars"].append(other_c)
    foreign = add_photo(world, store, str(other_c), 8)
    rows = PhotoRepo(world["conn"], WID).mark_analyzing(cid, [listed, pend, foreign], ANALYZER_VERSION)
    assert sorted(str(r["id"]) for r in rows) == sorted([up, an, acc_old, rej_null, listed])
    st = photos(world, cid)
    assert st[acc_cur]["status"] == "accepted" and st[pend]["status"] == "pending_upload"
    assert all(st[x]["status"] == "analyzing" for x in (up, an, acc_old, rej_null, listed))
    assert photos(world, str(other_c))[foreign]["status"] == "uploaded"


def test_write_facts_is_scoped_to_the_character_and_skips_pending(world, store, cid):
    """Plan §3.3: write_facts is `UPDATE ... WHERE id AND character_id`; rowcount 0 (deleted / not ours) -> skip."""
    from clipcart_core.photo_analysis import PhotoFacts

    mine = add_photo(world, store, cid, 1)
    pend = add_photo(world, store, cid, 2, status="pending_upload")
    repo = PhotoRepo(world["conn"], WID)
    facts = PhotoFacts(sha256="ab" * 32, quality_reject="no_face", width=600, height=500)
    assert repo.write_facts(cid, mine, facts, None) is True
    assert repo.write_facts(str(uuid.uuid4()), mine, facts, None) is False
    assert repo.write_facts(cid, pend, facts, None) is False
    assert repo.write_facts(cid, str(uuid.uuid4()), facts, None) is False
    rows = photos(world, cid)
    assert rows[mine]["analysis"]["qualityReject"] == "no_face" and rows[mine]["width"] == 600
    assert rows[pend]["analysis"] is None and rows[pend]["sha256"] is None


def test_reset_analyzing_only_touches_analyzing_photos_and_keeps_facts(world, store, cid):
    """Plan §3.6: on a final failure photos still `analyzing` go back to `uploaded` with analysis.error = code;
    facts already stored are kept (so the re-check is finalize-only, A4); other statuses are untouched."""
    facts = {"v": ANALYZER_VERSION, "qualityReject": "no_face", "detScore": None}
    an_f = add_photo(world, store, cid, 1, status="analyzing", analysis=facts)
    an_n = add_photo(world, store, cid, 2, status="analyzing")
    acc = add_photo(world, store, cid, 3, status="accepted", role="train", analysis={"v": ANALYZER_VERSION})
    up = add_photo(world, store, cid, 4)
    n = PhotoRepo(world["conn"], WID).reset_analyzing(cid, "STORAGE_ERROR")
    assert n == 2
    rows = photos(world, cid)
    assert rows[an_f]["status"] == "uploaded" and rows[an_f]["analysis"] == {**facts, "error": "STORAGE_ERROR"}
    assert rows[an_n]["status"] == "uploaded" and rows[an_n]["analysis"] == {"error": "STORAGE_ERROR"}
    assert rows[acc]["status"] == "accepted" and "error" not in rows[acc]["analysis"]
    assert rows[up]["analysis"] is None


@pytest.mark.parametrize("value", ["NO_FACE", "UNREADABLE_FILE", "blurry", ""])
def test_db_check_rejects_non_snake_reasons(world, store, cid, value):
    """Plan A8 / §2: reject_reason is enforced by a DB CHECK to the 7 snake_case values."""
    import psycopg

    p = add_photo(world, store, cid, 1, status="rejected")
    with pytest.raises(psycopg.errors.CheckViolation):
        world["conn"].execute("UPDATE character_photos SET reject_reason = %s WHERE id = %s", (value, p))
    for ok in REJECT_REASONS:
        world["conn"].execute("UPDATE character_photos SET reject_reason = %s WHERE id = %s", (ok, p))


# --------------------------------------------------------------------------- rule A7 with ties
def test_reference_rule_python_and_sql_agree_on_ties(world, store, cid):
    """Plan A7: ONE rule in two places (decide in Python, REFERENCE_SQL in Postgres). 8 photos with identical facts and
    pairwise cos 0.9 (equal consistency -> equal quality, stored as float4), identical created_at, ids chosen so that
    digit/letter ordering matters. Python's referencePhotoId must be exactly what the worker's SQL returns."""
    q, _ = np.linalg.qr(np.random.default_rng(7).standard_normal((512, 9)))
    base, rs = q[:, 0], q[:, 1:]
    ids = ["f0000000-0000-4000-8000-000000000001", "0a000000-0000-4000-8000-000000000001",
           "09000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000001",
           "90000000-0000-4000-8000-000000000001", "0a000000-0000-4000-8000-000000000000",
           "b1000000-0000-4000-8000-000000000001", "1b000000-0000-4000-8000-000000000001"]
    facts = {"v": ANALYZER_VERSION, "detScore": 0.83, "faceShortSide": 180.0, "sharpness": 77.0, "qualityReject": None}
    for k, pid in enumerate(ids):
        emb = (math.sqrt(0.9) * base + math.sqrt(0.1) * rs[:, k]).astype(np.float32)
        add_photo(world, store, cid, 0, pid=pid, status="analyzing", analysis=facts, sha256=f"{k:064x}",
                  face_pose={"yaw": 3.0, "pitch": -2.0, "roll": 1.0})
        world["conn"].execute("UPDATE character_photos SET arcface_embedding = %s::vector WHERE id = %s", (to_vec(emb), pid))
    job = running_job(world, cid, {"characterId": cid, "reason": "delete"})
    result = PhotoRepo(world["conn"], WID).finalize(job, cid, 0, 1)
    rows = photos(world, cid)
    assert len({r["quality"] for r in rows.values()}) == 1, "expected a quality tie"
    assert result["holdout"] == 2
    sql_ref = str(PgRepo(world["conn"], WID).reference_photo(cid)["id"])
    assert result["referencePhotoId"] == sql_ref
    train = sorted(x for x, r in rows.items() if r["role"] == "train")
    assert sql_ref == train[0]


# --------------------------------------------------------------------------- failure paths on real SQL
def test_retry_on_real_sql_requeues_with_backoff_and_keeps_photos_analyzing(world, store, cid):
    """Plan §3.3 + §5: a 5xx is a retryable STORAGE_ERROR: the job goes back to waiting with a future run_after
    (backoff), unlocked, and the photos stay `analyzing`."""
    p = add_photo(world, store, cid, 1, person_png(1, 1))
    job = running_job(world, cid)
    store.get_error = StorageError("EndpointConnectionError")
    res = process_analyze(runtime(world, store), job)
    assert res.status == "waiting"
    j = world["conn"].execute("SELECT status, locked_by, last_error, run_after - now() AS wait FROM jobs WHERE id=%s",
                              (job["id"],)).fetchone()
    # delete it at once: a waiting job must not sit in the shared queue
    world["conn"].execute("DELETE FROM jobs WHERE id = %s", (job["id"],))
    assert j["status"] == "waiting" and j["locked_by"] is None and j["last_error"].startswith("STORAGE_ERROR")
    assert timedelta(seconds=50) < j["wait"] <= timedelta(seconds=60)
    assert photos(world, cid)[p]["status"] == "analyzing"


def test_final_failure_on_real_sql_resets_photos_and_records_the_error(world, store, cid):
    """Plan §3.6: on the FINAL attempt the job is failed (result.error.code) and photos still analyzing go back to
    uploaded with analysis.error = code; facts written earlier in the job are kept."""
    ok = add_photo(world, store, cid, 1, person_png(1, 1))
    bad = add_photo(world, store, cid, 2, person_png(1, 2))
    bad_key = f"u/{world['uid']}/c/{cid}/photos/{bad}.png"
    store.on_get = lambda k: setattr(store, "get_error", StorageError("ReadTimeout") if k == bad_key else None)
    job = running_job(world, cid, attempts=3)
    assert process_analyze(runtime(world, store), job).status == "failed"
    j = job_row(world, job["id"])
    assert j["status"] == "failed" and j["finished_at"] is not None
    assert j["result"]["error"]["code"] == "STORAGE_ERROR" and j["last_error"].startswith("STORAGE_ERROR")
    rows = photos(world, cid)
    assert rows[ok]["status"] == rows[bad]["status"] == "uploaded"
    assert rows[ok]["analysis"]["error"] == "STORAGE_ERROR" and rows[ok]["analysis"]["v"] == ANALYZER_VERSION
    assert rows[bad]["analysis"] == {"error": "STORAGE_ERROR"}


def test_deadline_split_on_real_sql_followup_is_claimable_only_after_the_first_job(world, store, cid):
    """Plan §3.7 + A3: the over-deadline job queues ONE follow-up (reason followup) and finalizes; the follow-up is not
    claimable while the first job runs, and finishing it accepts the deferred photos."""
    ids = [add_photo(world, store, cid, i, person_png(1, i)) for i in range(1, 6)]
    job = running_job(world, cid)
    # follow-up claim attempted while job 1 is still running (between the split and finalize)
    seen = {}
    real_finalize = PhotoRepo.finalize

    def spy(self, job_, cid_, *a, **kw):
        fu = world["conn"].execute("SELECT id FROM jobs WHERE type='analyze_photos' AND status='waiting' "
                                   "AND payload->>'characterId' = %s", (cid,)).fetchall()
        seen["waiting"] = [r["id"] for r in fu]
        if fu:
            other = PgRepo(new_conn(world), WID + "-b", types=("analyze_photos",), email_like=world["email"],
                           only_job=str(fu[0]["id"]))
            seen["claimed_while_running"] = other.claim()
        return real_finalize(self, job_, cid_, *a, **kw)

    PhotoRepo.finalize = spy
    try:
        assert process_analyze(runtime(world, store, Clock(step=70.0)), job).status == "succeeded"
    finally:
        PhotoRepo.finalize = real_finalize
    assert len(seen["waiting"]) == 1 and seen["claimed_while_running"] is None
    r1 = job_row(world, job["id"])["result"]
    assert r1["deferred"] >= 1 and r1["analyzed"] + r1["deferred"] == 5
    fu = job_row(world, seen["waiting"][0])
    assert fu["payload"] == {"characterId": cid, "reason": "followup"} and fu["status"] == "waiting"
    claimed = PgRepo(world["conn"], WID, types=("analyze_photos",), email_like=world["email"],
                     only_job=str(fu["id"])).claim()
    assert claimed is not None
    store.gets.clear()
    assert process_analyze(runtime(world, store), claimed).status == "succeeded"
    assert len(store.gets) == r1["deferred"]
    assert all(r["status"] == "accepted" for r in photos(world, cid).values())
    assert {str(x) for x in ids} == set(photos(world, cid))


def test_enqueue_followup_reuses_the_waiting_job(world, store, cid):
    """Plan §3.7 / A3: follow-ups are deduped (at most one waiting analyze job per character)."""
    repo = PhotoRepo(world["conn"], WID)
    try:
        j1 = repo.enqueue_followup(cid, "h3-req")
        j2 = repo.enqueue_followup(cid, "h3-req")
        n = world["conn"].execute("SELECT count(*) AS n FROM jobs WHERE type='analyze_photos' AND status='waiting' "
                                  "AND payload->>'characterId' = %s", (cid,)).fetchone()["n"]
    finally:
        world["conn"].execute("DELETE FROM jobs WHERE payload->>'characterId' = %s AND status = 'waiting'", (cid,))
    assert j1 == j2 and n == 1


# --------------------------------------------------------------------------- claim + advisory lock
def test_claim_prioritises_analysis_and_holds_back_a_second_job_of_the_character(world, store, cid):
    """Plan A10 (default mode claims both types and prioritises analyze_photos) and A3 (the claim skips an analyze job
    while another one of the same character is running)."""
    conn = world["conn"]
    gen = conn.execute(
        "INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status) "
        "VALUES (%s, %s, 'sdxl', 'instantid', 'h3 test', 1, '{}'::jsonb, 'queued') RETURNING id",
        (world["uid"], cid)).fetchone()["id"]
    ids = []
    try:
        ids.append(conn.execute("INSERT INTO jobs (type, payload, created_at) VALUES ('generate', %s::jsonb, "
                                "now() - interval '1 hour') RETURNING id",
                                (json.dumps({"generationId": str(gen)}),)).fetchone()["id"])
        for k in range(2):
            ids.append(conn.execute("INSERT INTO jobs (type, payload, created_at) VALUES ('analyze_photos', %s::jsonb, "
                                    "now() - make_interval(mins => %s)) RETURNING id",
                                    (json.dumps({"characterId": cid, "reason": "upload"}), 10 - k)).fetchone()["id"])
        r1 = PgRepo(conn, WID, types=("generate", "analyze_photos"), email_like=world["email"])
        r2 = PgRepo(new_conn(world), WID + "-2", types=("generate", "analyze_photos"), email_like=world["email"])
        first = r1.claim()
        second = r2.claim()
        third = r2.claim()
    finally:
        conn.execute("DELETE FROM jobs WHERE id = ANY(%s)", (ids,))
    assert first["id"] == ids[1]  # oldest analyze job beats the even older generate job
    # The other analyze job of the same character is held back, so the generate job comes next.
    # (A GPU worker running on the shared dev DB may take that generate job first: then nothing is left.)
    assert second is None or second["id"] == ids[0]
    assert third is None


def test_concurrent_claims_get_only_one_job_per_character(world, store, cid):
    """Plan §5 (integration): '2 PgRepos claiming concurrently get only one job per character' (A3). The first claim
    is still in flight (its transaction not committed) when the second worker claims."""
    conn = world["conn"]
    ids = [conn.execute("INSERT INTO jobs (type, payload) VALUES ('analyze_photos', %s::jsonb) RETURNING id",
                        (json.dumps({"characterId": cid, "reason": "upload"}),)).fetchone()["id"] for _ in range(2)]
    c1, c2 = new_conn(world), new_conn(world)
    params = {"types": ["analyze_photos"], "only": None, "email": world["email"]}
    try:
        with c1.transaction():
            a = c1.execute(CLAIM_SQL, {**params, "worker": WID + "-c1"}).fetchone()
            b = c2.execute(CLAIM_SQL, {**params, "worker": WID + "-c2"}).fetchone()
        running = conn.execute("SELECT count(*) AS n FROM jobs WHERE id = ANY(%s) AND status='running'",
                               (ids,)).fetchone()["n"]
    finally:
        conn.execute("DELETE FROM jobs WHERE id = ANY(%s)", (ids,))
    assert a is not None
    assert b is None and running == 1, f"two analyze jobs of one character running at once ({running})"


def test_finalize_waits_for_the_web_enqueue_advisory_lock(world, store, cid):
    """Plan A3: the web enqueue runs under pg_advisory_xact_lock(hashtext('analyze:'||characterId)) and finalize takes
    the same lock: while a web transaction holds it, finalize must wait, then complete."""
    add_photo(world, store, cid, 1, person_png(1, 1))
    pr = PhotoRepo(world["conn"], WID)
    from clipcart_core.photo_analysis import analyze_photo
    [row] = pr.mark_analyzing(cid, [], ANALYZER_VERSION)
    pr.write_facts(cid, row["id"], analyze_photo(person_png(1, 1), IdentityFaces()), None)
    job = running_job(world, cid)
    web = new_conn(world)
    done = {}
    with web.transaction():
        web.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", ("analyze:" + cid,))  # the web's exact form
        t = threading.Thread(target=lambda: done.setdefault("r", PhotoRepo(new_conn(world), WID).finalize(job, cid, 1, 1)))
        t.start()
        t.join(2.0)
        blocked = t.is_alive()
        status_while = job_row(world, job["id"])["status"]
    t.join(30)
    assert blocked and status_while == "running", "finalize did not wait for the advisory lock"
    assert done["r"]["accepted"] == 1 and job_row(world, job["id"])["status"] == "done"


# --------------------------------------------------------------------------- crashed workers (reset_stale)
PREFIX = "h3-hostile-crashed:"


def _stale_job(world, cid, jtype, payload, attempts, max_attempts=3):
    return world["conn"].execute(
        "INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_at, locked_by) "
        "VALUES (%s, 'running', %s::jsonb, %s, %s, now() - interval '30 minutes', %s) RETURNING id",
        (jtype, json.dumps(payload), attempts, max_attempts, PREFIX + "1")).fetchone()["id"]


def test_analyzer_startup_resets_only_its_types_and_keeps_photos_for_the_retry(world, store, cid):
    """Plan §3 db.py: reset_stale filters type = ANY(types) (a CPU analyzer never touches generate jobs); risk register:
    'The startup reset_stale now covers analyze jobs' -> back to waiting, photos still analyzing for the re-run."""
    conn = world["conn"]
    p = add_photo(world, store, cid, 1, person_png(1, 1), status="analyzing")
    aj = _stale_job(world, cid, "analyze_photos", {"characterId": cid, "reason": "upload"}, attempts=1)
    gj = _stale_job(world, cid, "generate", {"generationId": str(uuid.uuid4())}, attempts=1)
    try:
        reset = PgRepo(conn, WID, types=("analyze_photos",)).reset_stale(PREFIX)
        a = job_row(world, aj)
        g = job_row(world, gj)
    finally:
        conn.execute("DELETE FROM jobs WHERE id = ANY(%s)", ([aj, gj],))
    assert [r["id"] for r in reset] == [aj]
    assert a["status"] == "waiting" and a["locked_by"] is None
    assert g["status"] == "running" and g["locked_by"] == PREFIX + "1"
    assert photos(world, cid)[p]["status"] == "analyzing"


def test_crash_on_the_final_attempt_does_not_leave_photos_spinning(world, store, cid):
    """Plan §3.6 ('On a FINAL failure ... photos still analyzing go back to uploaded with analysis.error = code, so the
    UI shows a check-failed state instead of spinning forever') and risk register row 1 ('Photos stuck in analyzing
    (worker crashed) -> startup reset_stale now covers analyze jobs. A final failure resets photos to uploaded').
    A worker that died during the LAST attempt: on the next startup reset_stale marks the job failed; the character's
    analyzing photos must not stay `analyzing` forever."""
    conn = world["conn"]
    p = add_photo(world, store, cid, 1, person_png(1, 1), status="analyzing")
    aj = _stale_job(world, cid, "analyze_photos", {"characterId": cid, "reason": "upload"}, attempts=3)
    try:
        PgRepo(conn, WID, types=("analyze_photos",)).reset_stale(PREFIX)
        a = job_row(world, aj)
        row = photos(world, cid)[p]
    finally:
        conn.execute("DELETE FROM jobs WHERE id = %s", (aj,))
    assert a["status"] == "failed"
    assert row["status"] == "uploaded" and (row["analysis"] or {}).get("error"), \
        f"photo left as {row['status']!r} with analysis {row['analysis']!r} after the job was failed by reset_stale"
