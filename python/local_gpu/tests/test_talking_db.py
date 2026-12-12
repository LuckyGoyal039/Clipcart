"""V4 talking videos: the queue's reset and release treat generate_talking like generate_video (no real DB)."""

from __future__ import annotations

from test_video_job import VID, _Conn

from clipcart_local.db import VIDEO_JOB_TYPES, PgRepo
from clipcart_local.sweeper_sql import FAIL_VIDEO_SQL, REQUEUE_VIDEO_SQL


def test_video_job_types():
    assert VIDEO_JOB_TYPES == ("generate_video", "generate_talking", "generate_story")


def test_release_requeues_a_talking_video_and_restores_the_attempt():
    conn = _Conn()
    PgRepo(conn, "w").release({"id": "j", "type": "generate_talking", "payload": {"videoId": VID}})
    flat = " ".join(" ".join(s.split()) for s, _ in conn.sql)
    assert "attempts = GREATEST(0, attempts - 1)" in flat
    assert "UPDATE videos SET status = 'queued', stage = 'queued', progress = 0" in flat
    assert not any("UPDATE generations" in s for s, _ in conn.sql)


def test_reset_stale_handles_talking_jobs():
    rows = [{"id": "a", "type": "generate_talking", "status": "waiting", "payload": {"videoId": VID}},
            {"id": "b", "type": "generate_talking", "status": "failed", "payload": {"videoId": VID}},
            {"id": "c", "type": "generate_talking", "status": "failed", "payload": {"videoId": "bad"}}]
    conn = _Conn(rows)
    PgRepo(conn, "host:1").reset_stale("host:")
    assert [(s, p) for s, p in conn.sql[1:]] == [(REQUEUE_VIDEO_SQL, (VID,)), (FAIL_VIDEO_SQL, (VID,))]


def test_fake_repo_release_handles_talking_jobs(repo):
    job = {"id": "j1", "type": "generate_talking", "payload": {"videoId": VID}, "attempts": 1}
    repo.jobs["j1"] = {**job, "status": "running", "locked_by": repo.worker_id}
    repo.videos[VID] = {"id": VID, "status": "running", "stage": "rendering", "progress": 40}
    repo.release(job)
    assert repo.jobs["j1"]["status"] == "waiting" and repo.jobs["j1"]["attempts"] == 0
    assert repo.videos[VID]["status"] == "queued"
