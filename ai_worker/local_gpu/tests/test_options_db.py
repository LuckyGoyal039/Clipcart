"""(Adopted from the hostile test round, tester 3. Opt-in: `pytest -m db`.) Hostile tester 3: PgRepo.save_image / saved_images / finish_success(partial) and the whole loop
against the real dev Postgres (direct SQL, own rows only).

Safety: never calls PgRepo.claim / reset_stale (they act on other people's rows). Jobs are inserted
already 'running' and locked by a worker id unique to this run, so no real worker can take them.
Every row hangs off one test user e2e-h3-<ts>@test.clipcart.local and is deleted at the end.
DATABASE_URL comes from CLIPCART_ENV_FILE and is never printed.
"""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path

import pytest

import fakes
import imgutil
import conftest as lg
from clipcart_local.db import LostLock, PgRepo
from clipcart_local.policy import Failure
from clipcart_local.worker import Runtime, process_job

pytestmark = [pytest.mark.db, pytest.mark.timeout(300)]

WORKER = f"h3test:{uuid.uuid4().hex[:12]}"


def _db_url() -> str | None:
    """CLIPCART_ENV_FILE, else <repo root>/.env.local (clipcart_local.config); never printed."""
    from clipcart_local.config import default_env_file, load_env

    path = default_env_file()
    if not Path(path).is_file():
        return None
    return load_env(Path(path)).get("DATABASE_URL")


@pytest.fixture(scope="module")
def conn():
    from clipcart_local import db

    url = _db_url()
    if not url:
        pytest.skip("no DATABASE_URL in the env file")
    c = db.connect(url)
    yield c
    c.close()


@pytest.fixture(scope="module")
def owner(conn):
    """One user + character + accepted photo row for the whole module; everything cascades from the user."""
    ts = int(time.time() * 1000)
    uid = f"e2e-h3-{ts}-{uuid.uuid4().hex[:6]}"
    email = f"e2e-h3-{ts}@test.clipcart.local"
    job_ids: list = []
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)', (uid, "H3 worker test", email))
    try:
        cid = conn.execute(
            "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s,%s,%s,now()) RETURNING id",
            (uid, f"h3-{ts}", "h3-test")).fetchone()["id"]
        ref = imgutil.face_png(512, 512, seed=1)
        key = f"u/{uid}/c/{cid}/photos/{uuid.uuid4()}.png"
        conn.execute(
            "INSERT INTO character_photos (character_id, storage_key, content_type, size_bytes, status, role) "
            "VALUES (%s,%s,'image/png',%s,'accepted','train')", (cid, key, len(ref)))
        yield {"uid": uid, "cid": cid, "photo_key": key, "ref": ref, "jobs": job_ids}
    finally:
        if job_ids:
            conn.execute("DELETE FROM jobs WHERE id = ANY(%s)", (job_ids,))
        conn.execute('DELETE FROM "user" WHERE id = %s', (uid,))


def make(conn, owner, *, n=3, face_method="instantid", seed=42, attempts=1, max_attempts=3, status="running",
         locked_by=WORKER):
    g = conn.execute(
        """INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, num_images, seed, settings,
                                    status, stage, progress)
           VALUES (%s,%s,'sdxl',%s,'portrait photo of the person',%s,%s,%s,'queued','queued',0) RETURNING *""",
        (owner["uid"], owner["cid"], face_method, n, seed,
         json.dumps({"steps": 2, "width": 768, "height": 768, "guidanceScale": 5, "identityStrength": 0.8}))).fetchone()
    j = conn.execute(
        """INSERT INTO jobs (type, status, payload, attempts, max_attempts, locked_at, locked_by, request_id)
           VALUES ('generate', %s, %s, %s, %s, now(), %s, 'h3') RETURNING *""",
        (status, json.dumps({"generationId": str(g["id"])}), attempts, max_attempts, locked_by)).fetchone()
    owner["jobs"].append(j["id"])
    return g, j


def row(pos, gid, seed=None, arc=0.5):
    return {"position": pos, "seed": 42 + pos if seed is None else seed,
            "storage_key": f"h3/{gid}/{pos}.webp", "thumb_key": f"h3/{gid}/{pos}-thumb.webp",
            "width": 768, "height": 768, "face_detected": True, "arcface_score": arc}


def job_row(conn, jid):
    return conn.execute("SELECT * FROM jobs WHERE id=%s", (jid,)).fetchone()


def gen_row(conn, gid):
    return conn.execute("SELECT * FROM generations WHERE id=%s", (gid,)).fetchone()


def img_positions(conn, gid):
    return [r["position"] for r in conn.execute(
        "SELECT position FROM generation_images WHERE generation_id=%s ORDER BY position", (gid,)).fetchall()]


@pytest.fixture
def repo(conn):
    return PgRepo(conn, WORKER)


# ----------------------------------------------------------------------------- save_image / saved_images (section 1 db.py)
def test_saved_images_empty(conn, owner, repo):
    g, _ = make(conn, owner)
    assert repo.saved_images(g["id"]) == {}


def test_save_image_inserts_and_refreshes_lock(conn, owner, repo):
    g, j = make(conn, owner)
    conn.execute("UPDATE jobs SET locked_at = now() - interval '1 hour' WHERE id=%s", (j["id"],))
    old = job_row(conn, j["id"])["locked_at"]
    repo.save_image(j, g["id"], row(1, g["id"], arc=0.62))
    assert job_row(conn, j["id"])["locked_at"] > old  # heartbeat (rule 4, risk table STALE_AFTER)
    saved = repo.saved_images(g["id"])
    assert list(saved) == [1]
    r = saved[1]
    assert set(r) == {"position", "seed", "storage_key", "thumb_key", "face_detected", "arcface_score"}
    assert (r["seed"], r["storage_key"], r["face_detected"]) == (43, f"h3/{g['id']}/1.webp", True)
    assert abs(r["arcface_score"] - 0.62) < 1e-6


def test_save_image_same_position_upserts(conn, owner, repo):
    g, j = make(conn, owner)
    repo.save_image(j, g["id"], row(0, g["id"], arc=0.31))
    repo.save_image(j, g["id"], row(0, g["id"], arc=0.48))
    assert img_positions(conn, g["id"]) == [0]
    assert abs(repo.saved_images(g["id"])[0]["arcface_score"] - 0.48) < 1e-6


@pytest.mark.parametrize("how", ["failed", "other_worker", "waiting"])
def test_save_image_without_the_lock_raises_lostlock_and_writes_nothing(conn, owner, repo, how):
    g, j = make(conn, owner)
    if how == "failed":
        conn.execute("UPDATE jobs SET status='failed' WHERE id=%s", (j["id"],))
    elif how == "other_worker":
        conn.execute("UPDATE jobs SET locked_by='someone-else' WHERE id=%s", (j["id"],))
    else:
        conn.execute("UPDATE jobs SET status='waiting', locked_by=NULL WHERE id=%s", (j["id"],))
    before = job_row(conn, j["id"])["locked_at"]
    with pytest.raises(LostLock):
        repo.save_image(j, g["id"], row(0, g["id"]))
    assert img_positions(conn, g["id"]) == []
    assert job_row(conn, j["id"])["locked_at"] == before


def test_save_image_after_generation_deleted_is_lostlock(conn, owner, repo):
    g, j = make(conn, owner)
    conn.execute("DELETE FROM generations WHERE id=%s", (g["id"],))
    before = job_row(conn, j["id"])["locked_at"]
    with pytest.raises(LostLock):
        repo.save_image(j, g["id"], row(0, g["id"]))
    # the heartbeat update is in the same transaction, so it rolled back too
    assert job_row(conn, j["id"])["locked_at"] == before


def test_db_checks_accept_prompt_only_x4_and_reject_bad_position(conn, owner, repo):
    import psycopg

    g, j = make(conn, owner, n=4, face_method="prompt_only")
    assert (g["face_method"], g["num_images"]) == ("prompt_only", 4)
    with pytest.raises(psycopg.errors.CheckViolation):
        repo.save_image(j, g["id"], row(4, g["id"]))
    with pytest.raises(psycopg.errors.CheckViolation):
        make(conn, owner, n=5)


# ----------------------------------------------------------------------------- finish_success(partial)
def _stats(gid):
    return {"runMs": 10, "coldStartMs": 0, "gpuType": "test", "jobResult": {"generationId": str(gid), "images": []}}


def test_finish_success_partial_records_error(conn, owner, repo):
    g, j = make(conn, owner)
    partial = Failure("GPU_OUT_OF_MEMORY", "cuda_oom", "Made 1 of 3 images. The GPU ran out of memory.", False)
    assert repo.finish_success(j, g, _stats(g["id"]), partial) is True
    gr, jr = gen_row(conn, g["id"]), job_row(conn, j["id"])
    assert (gr["status"], gr["stage"], gr["progress"]) == ("succeeded", "done", 100)
    assert (gr["error_code"], gr["error_message"]) == ("GPU_OUT_OF_MEMORY", partial.message)
    assert jr["status"] == "done" and jr["last_error"] == partial.last_error and jr["finished_at"] is not None


def test_finish_success_clean_clears_error_fields(conn, owner, repo):
    g, j = make(conn, owner)
    conn.execute("UPDATE generations SET error_code='X', error_message='old' WHERE id=%s", (g["id"],))
    repo.finish_success(j, g, _stats(g["id"]))
    gr = gen_row(conn, g["id"])
    assert (gr["status"], gr["error_code"], gr["error_message"]) == ("succeeded", None, None)
    assert job_row(conn, j["id"])["last_error"] is None


def test_finish_success_without_lock_changes_nothing(conn, owner, repo):
    g, j = make(conn, owner, locked_by="someone-else")
    with pytest.raises(LostLock):
        repo.finish_success(j, g, _stats(g["id"]))
    assert gen_row(conn, g["id"])["status"] == "queued"


# ----------------------------------------------------------------------------- the whole loop on real SQL
def runtime_for(owner, repo, engine=None, disabled=frozenset()):
    world = fakes.FakeWorld()
    st = lg.FakeStorage()
    st.objects[owner["photo_key"]] = (owner["ref"], "image/png")
    return Runtime(repo=repo, storage=st, engine=engine or fakes.FakeEngine(world),
                   faces=fakes.FakeFaceAnalyzer(world), progress_interval=0.0, cold_start_ms=55,
                   disabled_face_methods=disabled), world


def test_process_job_three_images_real_sql(conn, owner, repo):
    g, j = make(conn, owner, n=3, face_method="prompt_only")
    rt, _ = runtime_for(owner, repo)
    assert process_job(rt, j).status == "succeeded"
    rows = conn.execute("SELECT position, seed, storage_key, arcface_score FROM generation_images "
                        "WHERE generation_id=%s ORDER BY position", (g["id"],)).fetchall()
    assert [(r["position"], r["seed"]) for r in rows] == [(0, 42), (1, 43), (2, 44)]
    assert all(r["storage_key"].endswith(f"/{r['position']}.webp") for r in rows)
    gr, jr = gen_row(conn, g["id"]), job_row(conn, j["id"])
    assert (gr["status"], gr["stage"], gr["progress"], gr["error_code"], gr["cold_start_ms"]) == (
        "succeeded", "done", 100, None, 55)
    assert jr["status"] == "done"
    res = jr["result"]
    assert [i["position"] for i in res["images"]] == [0, 1, 2] and res["failed"] is None
    assert res["storageKey"] == rows[0]["storage_key"]


def test_process_job_partial_on_last_attempt_real_sql(conn, owner, repo):
    import torch

    g, j = make(conn, owner, n=3, attempts=3, max_attempts=3)

    class OomOn2(fakes.FakeEngine):
        def generate(self, *a, **kw):
            if len(self.calls) == 1:
                self.calls.append({"seed": a[1]})
                raise torch.OutOfMemoryError("x")
            return super().generate(*a, **kw)

    rt, world = runtime_for(owner, repo)
    rt.engine = OomOn2(world)
    res = process_job(rt, j)
    assert res.status == "succeeded" and res.failure.code == "GPU_OUT_OF_MEMORY"
    gr, jr = gen_row(conn, g["id"]), job_row(conn, j["id"])
    assert (gr["status"], gr["error_code"]) == ("succeeded", "GPU_OUT_OF_MEMORY")
    assert gr["error_message"].startswith("Made 1 of 3 images.")
    assert jr["status"] == "done" and jr["result"]["failed"]["position"] == 1
    assert img_positions(conn, g["id"]) == [0]


def test_process_job_retry_then_resume_real_sql(conn, owner, repo):
    import torch

    g, j = make(conn, owner, n=3, attempts=1, max_attempts=3)

    class OomOn2(fakes.FakeEngine):
        def generate(self, *a, **kw):
            if len(self.calls) == 1:
                self.calls.append({"seed": a[1]})
                raise torch.OutOfMemoryError("x")
            return super().generate(*a, **kw)

    rt, world = runtime_for(owner, repo)
    rt.engine = OomOn2(world)
    assert process_job(rt, j).status == "waiting"
    jr, gr = job_row(conn, j["id"]), gen_row(conn, g["id"])
    assert (jr["status"], jr["locked_by"]) == ("waiting", None)
    assert (gr["status"], gr["stage"], gr["progress"]) == ("queued", "queued", 0)
    assert img_positions(conn, g["id"]) == [0]

    # emulate the next claim of THIS job only (claim() itself would touch other rows)
    j2 = conn.execute("UPDATE jobs SET status='running', locked_by=%s, locked_at=now(), attempts=attempts+1 "
                      "WHERE id=%s RETURNING *", (WORKER, j["id"])).fetchone()
    eng = fakes.FakeEngine(world)
    rt.engine = eng
    assert process_job(rt, j2).status == "succeeded"
    assert [c["seed"] for c in eng.calls] == [43, 44]
    assert img_positions(conn, g["id"]) == [0, 1, 2]
    assert gen_row(conn, g["id"])["error_code"] is None


def test_process_job_lock_lost_mid_loop_real_sql(conn, owner, repo):
    g, j = make(conn, owner, n=3)

    class FlipOn2(fakes.FakeEngine):
        def generate(self, *a, **kw):
            if len(self.calls) == 1:
                conn.execute("UPDATE jobs SET status='failed', last_error='canceled by user' WHERE id=%s", (j["id"],))
            return super().generate(*a, **kw)

    rt, world = runtime_for(owner, repo)
    rt.engine = FlipOn2(world)
    with pytest.raises(LostLock):
        process_job(rt, j)
    assert img_positions(conn, g["id"]) == [0]
    assert len(rt.engine.calls) == 2


def test_kill_switch_real_sql(conn, owner, repo):
    g, j = make(conn, owner, n=2, face_method="prompt_only")
    eng = fakes.FakeEngine()
    rt, _ = runtime_for(owner, repo, engine=eng, disabled=frozenset({"prompt_only"}))
    assert process_job(rt, j).status == "failed" and eng.calls == []
    gr, jr = gen_row(conn, g["id"]), job_row(conn, j["id"])
    assert (gr["status"], gr["error_code"]) == ("failed", "VALIDATION_FAILED")
    assert jr["status"] == "failed"
    assert jr["result"] == {"error": {"code": "VALIDATION_FAILED", "reason": "invalid_request"}}


# ----------------------------------------------------------------------------- heartbeat vs the stale sweeper
# Risk table: "4 images x 133 s ~ 9 min, close to STALE_AFTER (10 min). save_image refreshes locked_at
# after every image." reset_stale is scoped by locked_by prefix, so with this run's unique WORKER id it
# can only ever touch this module's rows.
def test_heartbeat_keeps_a_long_multi_image_job_from_being_reset(conn, owner, repo):
    from datetime import timedelta

    g, j = make(conn, owner, n=4)
    conn.execute("UPDATE jobs SET locked_at = now() - interval '11 minutes' WHERE id=%s", (j["id"],))
    repo.save_image(j, g["id"], row(0, g["id"]))  # image 0 finished: heartbeat
    reset = repo.reset_stale(WORKER, timedelta(minutes=10))
    assert j["id"] not in [r["id"] for r in reset]
    assert job_row(conn, j["id"])["status"] == "running"


def test_stale_job_without_heartbeat_is_reset_and_keeps_saved_rows(conn, owner, repo):
    from datetime import timedelta

    g, j = make(conn, owner, n=4, attempts=1, max_attempts=3)
    repo.save_image(j, g["id"], row(0, g["id"]))
    conn.execute("UPDATE generations SET status='running' WHERE id=%s", (g["id"],))
    conn.execute("UPDATE jobs SET locked_at = now() - interval '11 minutes' WHERE id=%s", (j["id"],))
    reset = repo.reset_stale(WORKER, timedelta(minutes=10))
    assert j["id"] in [r["id"] for r in reset]
    assert job_row(conn, j["id"])["status"] == "waiting" and gen_row(conn, g["id"])["status"] == "queued"
    assert repo.saved_images(g["id"]).keys() == {0}  # the next attempt resumes from position 1
