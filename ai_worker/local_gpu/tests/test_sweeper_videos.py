"""The sweeper's video parts: the vid/ key layout, the explicit `video` orphan branch, stuck_videos SQL and
step isolation. Fakes only (no DB, no storage)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from test_sweeper import C1, C2, NOW, OLD, U1, FakeListStorage, FakeSweepRepo, gen_key, run, uid

from clipcart_local import sweeper as S
from clipcart_local import sweeper_sql as Q


def vid_key(user: str, char: str, video: str, name: str = "video.mp4") -> str:
    return f"u/{user}/c/{char}/vid/{video}/{name}"


@pytest.mark.parametrize("name", ["video.mp4", "poster.webp", "poster-thumb.webp"])
def test_video_keys_parse(name):
    kind, parts = S.parse_key(vid_key(U1, C1, uid(7), name))
    assert kind == "video" and parts["video"] == uid(7) and parts["char"] == C1


@pytest.mark.parametrize("key", [
    vid_key(U1, C1, uid(7), "other.mp4"),
    vid_key(U1, C1, uid(7), "video.webm"),
    vid_key(U1, C1, uid(7), "poster.png"),
    vid_key(U1, C1, "ABCDEF12-0000-4000-8000-000000000000"),  # upper-case id
    vid_key(U1, C1, uid(7)) + "\n",
    f"u/{U1}/c/{C1}/vid/{uid(7)}/x/video.mp4",
    f"u/{U1}/c/{C1}/vid/video.mp4",
])
def test_odd_video_keys_are_unknown_and_never_deleted(key):
    assert S.parse_key(key) is None
    repo, st = FakeSweepRepo(), FakeListStorage()
    st.add(key)
    rep = S.sweep_orphans(repo, st, delete=True, now=NOW, force=True)
    assert rep.unknown == 1 and st.deleted == []


def test_video_files_alive_user_gone_and_orphan():
    repo, st = FakeSweepRepo(), FakeListStorage()
    alive_vid, dead_vid = uid(1), uid(2)
    repo.videos = {(alive_vid, C1)}
    repo.gens = {(alive_vid, C1)}  # a generation with the same id must not make a video "alive" (and vice versa)
    alive = [st.add(vid_key(U1, C1, alive_vid, n)) for n in ("video.mp4", "poster.webp", "poster-thumb.webp")]
    orphan = st.add(vid_key(U1, C1, dead_vid))
    wrong_char = st.add(vid_key(U1, C2, alive_vid))  # the row exists, but under another character
    gone = st.add(vid_key("userGONE9999", C1, uid(3)))
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW, force=True)
    assert rep.alive == 3 and rep.orphan == 2 and rep.user_gone == 1
    assert set(st.deleted) == {orphan, wrong_char, gone}
    assert not set(alive) & set(st.deleted)


PART = "parts/007-0123456789abcdef-os.mp4"


@pytest.mark.parametrize("name", ["video.mp4", "poster.webp", "poster-thumb.webp", PART])
def test_characterless_video_keys_parse(name):
    """A story script (character_id NULL): u/{user}/vid/{video}/..., its rendered scenes under parts/."""
    kind, parts = S.parse_key(f"u/{U1}/vid/{uid(7)}/{name}")
    assert kind == "video" and parts["video"] == uid(7) and parts.get("char") is None


@pytest.mark.parametrize("key", [
    f"u/{U1}/vid/{uid(7)}/parts/7-0123456789abcdef-os.mp4",
    f"u/{U1}/vid/{uid(7)}/parts/007-0123456789ABCDEF-os.mp4",
    f"u/{U1}/vid/{uid(7)}/parts/007-0123456789abcdef-os.wav",
    f"u/{U1}/vid/{uid(7)}/parts/007-0123456789abcdef-xs.mp4",
    f"u/{U1}/vid/{uid(7)}/parts/007-0123456789abcdef.mp4",
    f"u/{U1}/vid/{uid(7)}/parts/x/007-0123456789abcdef-os.mp4",
    f"u/{U1}/c/{C1}/vid/{uid(7)}/{PART}",  # parts only exist under the characterless prefix
])
def test_odd_part_keys_are_unknown(key):
    assert S.parse_key(key) is None


def test_characterless_video_files_alive_and_orphan():
    repo, st = FakeSweepRepo(), FakeListStorage()
    alive_vid, dead_vid = uid(1), uid(2)
    repo.videos = {(alive_vid, None)}
    alive = [st.add(f"u/{U1}/vid/{alive_vid}/{n}") for n in ("video.mp4", PART)]
    orphan = [st.add(f"u/{U1}/vid/{dead_vid}/{n}") for n in ("video.mp4", PART)]
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW, force=True)
    assert rep.alive == 2 and rep.orphan == 2
    assert set(st.deleted) == set(orphan) and not set(alive) & set(st.deleted)


def test_a_generation_row_never_keeps_a_video_file_alive():
    repo, st = FakeSweepRepo(), FakeListStorage()
    same = uid(5)
    repo.gens = {(same, C1)}
    k = st.add(vid_key(U1, C1, same))
    st.add(gen_key(U1, C1, same))
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW, force=True)
    assert rep.alive == 1 and rep.orphan == 1 and st.deleted == [k]


def test_timer_mode_deletes_only_video_files_of_gone_users():
    repo, st = FakeSweepRepo(), FakeListStorage()
    orphan = st.add(vid_key(U1, C1, uid(2)))
    gone = st.add(vid_key("userGONE9999", C1, uid(3)))
    S.sweep_orphans(repo, st, delete=True, mode="timer", now=NOW, force=True)
    assert st.deleted == [gone] and orphan in st.objects


def test_stuck_videos_is_a_db_step_and_in_the_jobs_group():
    assert "stuck_videos" in S.DB_STEPS and "stuck_videos" in S.GROUPS["jobs"]
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.stuck_video_rows = [{"id": "j1", "status": "waiting", "payload": {"videoId": uid(1)}}]
    res = run(repo, st, steps=("stuck_videos",), apply=True)
    assert res.counts["stuckVideos"] == 1 and repo.applied == ["stuck_videos"]


def test_a_failing_stuck_videos_step_does_not_skip_the_others():
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.fail = {"stuck_videos": RuntimeError('relation "videos" does not exist')}
    repo.heartbeats_old = 2
    res = run(repo, st, apply=True)
    assert res.errors == {"stuck_videos": "RuntimeError"}
    assert res.counts["heartbeats"] == 2 and "stuck" in res.counts and "overdue" in res.counts


def _norm(s: str) -> str:
    return " ".join(s.split())


def test_stuck_video_sql_is_stuck_sql_apart_from_the_type_and_the_join():
    for video_sql, image_sql in ((Q.STUCK_VIDEO_SQL, Q.STUCK_SQL), (Q.STUCK_VIDEO_SQL_NO_HB, Q.STUCK_SQL_NO_HB)):
        back = (video_sql.replace("LEFT JOIN videos v ON v.id::text = j.payload->>'videoId'",
                                  "LEFT JOIN generations g ON g.id::text = j.payload->>'generationId'")
                .replace("j.type IN ('generate_video','generate_talking','generate_story')", "j.type = 'generate'")
                .replace("COALESCE(v.updated_at", "COALESCE(g.updated_at"))
        assert back == image_sql
        n = _norm(video_sql)
        assert "j.type IN ('generate_video','generate_talking','generate_story')" in n and "NOT LIKE 'modal:%%'" in n and "j.locked_by <> %(me)s" in n
        assert "COALESCE(v.updated_at, j.locked_at) < now() - interval '10 minutes'" in n
        assert "generations" not in n


def test_stuck_video_sql_types_match_the_repo_video_job_types():
    from clipcart_local.db import VIDEO_JOB_TYPES

    assert Q._VIDEO_JOB_TYPES_SQL == "(" + ",".join(f"'{t}'" for t in VIDEO_JOB_TYPES) + ")"


def test_video_variant_fails_loudly_when_the_image_sql_changes():
    with pytest.raises(RuntimeError, match="not found exactly once"):
        Q._video_variant(Q.STUCK_SQL.replace("j.type = 'generate'", "j.type = 'generate_image'"))


def test_requeue_and_fail_video_sql_match_the_generation_writes():
    assert Q.REQUEUE_VIDEO_SQL == Q.REQUEUE_GENERATION_SQL.replace("UPDATE generations", "UPDATE videos")
    assert Q.FAIL_VIDEO_SQL == Q.FAIL_GENERATION_SQL.replace("UPDATE generations", "UPDATE videos")


class _Conn:
    def __init__(self, rows):
        self.rows = rows
        self.sql = []

    def execute(self, sql, params=None):
        self.sql.append((sql, params))
        rows = self.rows if "RETURNING" in sql else []
        if sql == Q.HEARTBEATS_TABLE_SQL:
            rows = [{"r": "worker_heartbeats"}]
        return SimpleNamespace(fetchone=lambda: rows[0] if rows else None, fetchall=lambda: rows, rowcount=len(rows))

    def transaction(self):
        class _T:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        return _T()


def test_sweep_repo_requeues_and_fails_videos_and_skips_bad_ids():
    rows = [{"id": "a", "status": "waiting", "payload": {"videoId": uid(1)}},
            {"id": "b", "status": "failed", "payload": {"videoId": uid(2)}},
            {"id": "c", "status": "failed", "payload": {"videoId": "nope"}},
            {"id": "d", "status": "failed", "payload": None}]
    conn = _Conn(rows)
    out = S.SweepRepo(conn, "host:1").reset_stuck_videos(apply=True)
    assert len(out) == 4
    writes = [(s, p) for s, p in conn.sql if s in (Q.REQUEUE_VIDEO_SQL, Q.FAIL_VIDEO_SQL)]
    assert writes == [(Q.REQUEUE_VIDEO_SQL, (uid(1),)), (Q.FAIL_VIDEO_SQL, (uid(2),))]
    assert any(s is Q.STUCK_VIDEO_SQL for s, _ in conn.sql)


def test_videos_exist_sql():
    assert "FROM videos WHERE id = ANY(%s::uuid[])" in Q.VIDEOS_EXIST_SQL


def test_old_key_constant_unchanged():
    assert OLD < NOW


def test_parts_of_a_finished_video_are_swept_but_its_video_stays():
    """A lost lock or an expiry can end a script row without the job's own part cleanup: parts of a row that is no
    longer queued/running are leftovers; the finished video.mp4 of the same row stays."""
    repo, st = FakeSweepRepo(), FakeListStorage()
    running, finished = uid(1), uid(2)
    repo.videos = {(running, None), (finished, None)}
    repo.active_videos = lambda ids: {i for i in ids if i == running}
    keep = [st.add(f"u/{U1}/vid/{running}/{PART}"), st.add(f"u/{U1}/vid/{finished}/video.mp4")]
    gone = st.add(f"u/{U1}/vid/{finished}/{PART}")
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW, force=True)
    assert rep.alive == 2 and rep.orphan == 1
    assert st.deleted == [gone] and not set(keep) & set(st.deleted)


def test_active_videos_sql_keeps_only_queued_and_running():
    assert "status IN ('queued','running')" in Q.ACTIVE_VIDEOS_SQL
