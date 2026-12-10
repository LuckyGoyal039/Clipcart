"""Hostile: the daily housekeep orphan pass (never a live user's file) and the remote-GPU ledger rows."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from cloud_mem import FakeCloudRepo, MemDB
from cloud_helpers import FakeClock

from clipcart_local.sweeper import sweep_orphans
from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud.drain import MeteredEngine

NOW = datetime(2026, 12, 10, 12, tzinfo=timezone.utc)
OLD = NOW - timedelta(days=3)


class Store:
    def __init__(self, keys):
        self.objs = {k: OLD for k in keys}
        self.deleted: list[str] = []

    def list_prefix(self, prefix, max_keys):
        return [{"key": k, "last_modified": t} for k, t in list(self.objs.items())[:max_keys] if k.startswith(prefix)]

    def delete(self, key):
        self.deleted.append(key)
        self.objs.pop(key, None)


class Repo:
    def __init__(self, users, photos=(), gens=(), vids=()):
        self.users, self.photos, self.gens, self.vids = set(users), set(photos), set(gens), set(vids)

    def existing_users(self, ids):
        return self.users & set(ids)

    def existing_photos(self, ids):
        return {p for p in self.photos if p[0] in ids}

    def existing_generations(self, ids):
        return {g for g in self.gens if g[0] in ids}

    def existing_videos(self, ids):
        return {v for v in self.vids if v[0] in ids}

    def user_count(self):
        return len(self.users)


def _photo_key(uid, cid, pid):
    return f"u/{uid}/c/{cid}/photos/{pid}.png"


def test_timer_mode_never_deletes_a_live_users_file_even_when_its_row_is_gone():
    uid, cid = "liveuser0001", str(uuid.uuid4())
    keys = [_photo_key(uid, cid, str(uuid.uuid4())) for _ in range(30)]  # rows gone: "orphan", user alive
    st = Store(keys)
    rep = sweep_orphans(Repo([uid]), st, delete=True, mode="timer", now=NOW)
    assert st.deleted == [] and rep.orphan == 30


def test_db_lookup_error_deletes_nothing():
    st = Store([_photo_key("gone00000001", str(uuid.uuid4()), str(uuid.uuid4()))])

    class Broken(Repo):
        def existing_users(self, ids):
            raise OSError("db down")

    try:
        sweep_orphans(Broken([]), st, delete=True, mode="timer", now=NOW)
    except OSError:
        pass
    assert st.deleted == []


def test_shared_bucket_hazard_a_small_foreign_stage_is_deleted_under_the_breaker():
    """Hazard, by configuration: if the dev and prod Secrets ever name the SAME bucket, the dev housekeep sees prod
    users as 'user_gone'. With <= 20 such files (or < 50% of the listing) the breaker does not trip and they are
    deleted. Nothing checks that the two stages use different buckets."""
    dev_users = [f"devuser{i:05d}" for i in range(10)]
    keys, photos = [], set()
    for u in dev_users:
        for _ in range(10):
            cid, pid = str(uuid.uuid4()), str(uuid.uuid4())
            keys.append(_photo_key(u, cid, pid))
            photos.add((pid, cid))
    prod = [_photo_key("produser0001", str(uuid.uuid4()), str(uuid.uuid4())) for _ in range(15)]
    st = Store(keys + prod)
    sweep_orphans(Repo(dev_users, photos), st, delete=True, mode="timer", now=NOW)
    assert sorted(st.deleted) == sorted(prod)  # documents the hazard (the code does what it says)


# ------------------------------------------------------------------ remote GPU ledger rows
def _job(db):
    jid, gid = db.add_job(job={"type": "generate_video", "payload": {"generationId": None,
                                                                      "videoId": str(uuid.uuid4())}})
    return db.jobs[jid]


def test_remote_seconds_are_charged_with_the_attempt_even_when_the_call_raises(monkeypatch):
    clock = FakeClock(1000)
    from clipcart_worker.cloud import drain as drain_mod

    monkeypatch.setattr(drain_mod.time, "monotonic", clock)
    db = MemDB(clock)
    repo = FakeCloudRepo(db, worker_id="modal-media:t:1", pool=c.MEDIA_POOL)
    job = _job(db)
    repo.current_job, repo.attempt_started = job, clock()

    class Inner:
        def make_video(self, *a, **k):
            clock.advance(200)
            raise RuntimeError("remote failed")

    eng = MeteredEngine(Inner(), c.REMOTE_ENGINES["ltx_modal"])
    eng.sink = repo
    try:
        eng.make_video()
    except RuntimeError:
        pass
    repo._charge_alone(job)
    rows = db.job_rows(str(job["id"]))
    assert {r["gpu_type"] for r in rows} == {"L4", "cpu"}
    l4 = [r for r in rows if r["gpu_type"] == "L4"][0]
    assert l4["gpu_seconds"] >= Decimal(260)  # 200 s wall + the 60 s scaledown tail
    assert repo.pending_remote == []


def test_remote_rows_of_an_already_charged_attempt_never_leak_into_the_next_job():
    clock = FakeClock(1000)
    db = MemDB(clock)
    repo = FakeCloudRepo(db, worker_id="modal-media:t:1", pool=c.MEDIA_POOL)
    a, b = _job(db), _job(db)
    repo.current_job, repo.attempt_started = a, clock()
    repo._charge_alone(a)  # attempt of job A charged
    repo.add_remote(100, c.REMOTE_ENGINES["ltx_modal"])  # a late remote report for A (e.g. a cancel finishing)
    repo._charge_alone(a)  # already charged: returns early, pending_remote is NOT cleared
    repo.current_job, repo.attempt_started = b, clock()
    repo._charge_alone(b)
    b_l4 = [r for r in db.job_rows(str(b["id"])) if r["gpu_type"] == "L4"]
    assert b_l4 == [], "job A's remote L4 seconds were billed to job B"
