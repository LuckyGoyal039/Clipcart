"""The laptop sweeper with fakes: step isolation, dry runs, pending uploads, orphan rules and the breaker,
and the worker's IdleSweeper timer. No DB, no storage, no GPU."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from clipcart_local import sweeper as S
from clipcart_local.storage import StorageError

NOW = datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc)
OLD = NOW - timedelta(hours=30)
YOUNG = NOW - timedelta(hours=2)
U1 = "userAAAA1111"
U2 = "userBBBB2222"
C1 = "11111111-1111-4111-8111-111111111111"
C2 = "22222222-2222-4222-8222-222222222222"


def uid(n: int) -> str:
    return f"{n:08x}-0000-4000-8000-000000000000"


class FakeSweepRepo:
    """Same surface as sweeper.SweepRepo, backed by plain dicts."""

    def __init__(self) -> None:
        self.users: set[str] = {U1, U2}
        self.photos: set[tuple[str, str]] = set()
        self.gens: set[tuple[str, str]] = set()
        self.videos: set[tuple[str, str]] = set()
        self.stuck_video_rows: list[dict[str, Any]] = []
        self.pending: list[dict[str, Any]] = []
        self.stuck_rows: list[dict[str, Any]] = []
        self.overdue_ids: list[str] = []
        self.heartbeats_old = 0
        self.fail: dict[str, Exception] = {}
        self.applied: list[str] = []
        self.closed = 0

    def close(self) -> None:
        self.closed += 1

    def _maybe_fail(self, step: str) -> None:
        if step in self.fail:
            raise self.fail[step]

    def reset_stuck(self, apply: bool) -> list[dict[str, Any]]:
        self._maybe_fail("stuck")
        if apply:
            self.applied.append("stuck")
        return list(self.stuck_rows)

    def reset_stuck_videos(self, apply: bool) -> list[dict[str, Any]]:
        self._maybe_fail("stuck_videos")
        if apply:
            self.applied.append("stuck_videos")
        return list(self.stuck_video_rows)

    def fail_overdue(self, apply: bool) -> list[str]:
        self._maybe_fail("overdue")
        if apply:
            self.applied.append("overdue")
        return list(self.overdue_ids)

    def sweep_pending_uploads(self, storage: Any, apply: bool, sample: list[str]) -> dict[str, int]:
        # mirrors SweepRepo: object first, row only when the object delete worked
        self._maybe_fail("pending_uploads")
        out = {"found": len(self.pending), "deleted": 0, "storageErrors": 0}
        for r in list(self.pending):
            sample.append(r["storage_key"])
            if not apply:
                continue
            try:
                storage.delete(r["storage_key"])
            except Exception:  # noqa: BLE001
                out["storageErrors"] += 1
                continue
            self.pending.remove(r)
            out["deleted"] += 1
        return out

    def prune_heartbeats(self, apply: bool) -> int:
        self._maybe_fail("heartbeats")
        n = self.heartbeats_old
        if apply:
            self.heartbeats_old = 0
        return n

    def user_count(self) -> int:
        return len(self.users)

    def existing_users(self, ids: list[str]) -> set[str]:
        assert len(ids) <= S.LOOKUP_BATCH
        return {i for i in ids if i in self.users}

    def existing_photos(self, ids: list[str]) -> set[tuple[str, str]]:
        return {p for p in self.photos if p[0] in ids}

    def existing_generations(self, ids: list[str]) -> set[tuple[str, str]]:
        return {g for g in self.gens if g[0] in ids}

    def existing_videos(self, ids: list[str]) -> set[tuple[str, str]]:
        return {v for v in self.videos if v[0] in ids}


class FakeListStorage:
    def __init__(self) -> None:
        self.objects: dict[str, datetime] = {}
        self.deleted: list[str] = []
        self.fail_delete: set[str] = set()

    def add(self, key: str, when: datetime = OLD) -> str:
        self.objects[key] = when
        return key

    def list_prefix(self, prefix: str, max_keys: int):
        n = 0
        for k, t in sorted(self.objects.items()):
            if k.startswith(prefix):
                if n >= max_keys:
                    return
                n += 1
                yield {"key": k, "last_modified": t, "size": 1}

    def delete(self, key: str) -> None:
        if key in self.fail_delete:
            raise StorageError("EndpointConnectionError")
        self.objects.pop(key, None)
        self.deleted.append(key)


def photo_key(user: str, char: str, photo: str, thumb: bool = False, ext: str = "png") -> str:
    return f"u/{user}/c/{char}/photos/{photo}{'-thumb' if thumb else ''}.{'webp' if thumb else ext}"


def gen_key(user: str, char: str, gen: str, pos: int = 0, thumb: bool = False) -> str:
    return f"u/{user}/c/{char}/gen/{gen}/{pos}{'-thumb' if thumb else ''}.webp"


def nochar_gen_key(user: str, gen: str, pos: int = 0, thumb: bool = False) -> str:
    """A generation with no character (plain text-to-image)."""
    return f"u/{user}/gen/{gen}/{pos}{'-thumb' if thumb else ''}.webp"


def run(repo: FakeSweepRepo, storage: FakeListStorage, **kw: Any) -> S.SweepResult:
    kw.setdefault("me", "host:1")
    return S.sweep(lambda: object(), storage, repo_factory=lambda conn, me: repo, **kw)


# ---------------------------------------------------------------- keys
@pytest.mark.parametrize("key,kind", [
    (photo_key(U1, C1, uid(1)), "photo"),
    (photo_key(U1, C1, uid(1), ext="jpg"), "photo"),
    (photo_key(U1, C1, uid(1), thumb=True), "photo"),  # Track A's analysis thumbnail
    (gen_key(U1, C1, uid(2)), "generation"),
    (gen_key(U1, C1, uid(2), 3, thumb=True), "generation"),
])
def test_known_keys_parse(key, kind):
    p = S.parse_key(key)
    assert p is not None and p[0] == kind and p[1]["user"] == U1 and p[1]["char"] == C1


@pytest.mark.parametrize("pos,thumb", [(0, False), (3, True)])
def test_no_character_generation_keys_parse(pos, thumb):
    p = S.parse_key(nochar_gen_key(U1, uid(2), pos, thumb))
    assert p is not None and p[0] == "generation" and p[1] == {"user": U1, "gen": uid(2)}


@pytest.mark.parametrize("key", [
    "bench/x",
    "u/x/../y",
    f"u/{U1}/c/../photos/{uid(1)}.png",
    photo_key(U1, C1, uid(1)).replace("0000-4000", "0000-4ABC"),  # uppercase UUID
    gen_key(U1, C1, uid(2), 4),  # position 4 does not exist
    f"u/{U1}/c/{C1}/gen/{uid(2)}/extra/0.webp",  # extra path segment
    nochar_gen_key(U1, uid(2), 4),  # no-character layout: position 4 does not exist either
    f"u/{U1}/gen/{uid(2)}/extra/0.webp",
    f"u/{U1}/misc/x.webp",
    f"u/short/c/{C1}/photos/{uid(1)}.png",  # user id too short
])
def test_unknown_keys_do_not_parse(key):
    assert S.parse_key(key) is None


# ---------------------------------------------------------------- steps
def test_steps_are_isolated_and_each_gets_its_own_connection():
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.fail = {"stuck": RuntimeError("boom"), "pending_uploads": RuntimeError("x")}
    repo.overdue_ids = ["j1", "j2"]
    repo.heartbeats_old = 4
    res = run(repo, st, apply=True)
    assert res.errors == {"stuck": "RuntimeError", "pending_uploads": "RuntimeError"}
    assert res.counts["overdue"] == 2 and res.counts["heartbeats"] == 4
    assert repo.closed == len(S.DB_STEPS)
    assert res.exit_code == S.EXIT_STEP_ERROR


def test_dry_run_writes_nothing_and_deletes_nothing():
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.stuck_rows = [{"id": "j", "status": "waiting", "payload": {}}]
    repo.overdue_ids = ["j1"]
    repo.pending = [{"id": "p", "storage_key": photo_key(U1, C1, uid(9))}]
    st.add(repo.pending[0]["storage_key"])
    st.add(photo_key("goneUser99", C1, uid(3)))
    res = run(repo, st, steps=S.GROUPS["all"], apply=False, orphan_delete=True)
    assert repo.applied == [] and st.deleted == [] and len(repo.pending) == 1
    assert res.counts["stuck"] == 1 and res.counts["overdue"] == 1 and res.counts["orphans"]["userGone"] == 1
    assert res.exit_code == S.EXIT_OK


def test_pending_upload_row_is_kept_when_the_object_delete_fails():
    repo, st = FakeSweepRepo(), FakeListStorage()
    a, b = photo_key(U1, C1, uid(1)), photo_key(U1, C1, uid(2))
    repo.pending = [{"id": "a", "storage_key": a}, {"id": "b", "storage_key": b}]
    st.fail_delete = {a}
    res = run(repo, st, steps=("pending_uploads",), apply=True)
    assert res.counts["pendingUploads"] == {"found": 2, "deleted": 1, "storageErrors": 1}
    assert [r["id"] for r in repo.pending] == ["a"]  # retried next run


def test_unknown_step_is_an_error_not_a_crash():
    res = run(FakeSweepRepo(), FakeListStorage(), steps=("nope", "overdue"), apply=True)
    assert "nope" in res.errors and res.counts["overdue"] == 0


# ---------------------------------------------------------------- orphans
def world() -> tuple[FakeSweepRepo, FakeListStorage, dict[str, str]]:
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.photos = {(uid(1), C1)}
    repo.gens = {(uid(2), C1)}
    k = {
        "alive_photo": st.add(photo_key(U1, C1, uid(1))),
        "alive_thumb": st.add(photo_key(U1, C1, uid(1), thumb=True)),
        "alive_gen": st.add(gen_key(U1, C1, uid(2))),
        "orphan_photo": st.add(photo_key(U1, C1, uid(3))),
        "orphan_gen_wrong_char": st.add(gen_key(U1, C2, uid(2))),  # id exists, but under another character
        "gone": st.add(gen_key("goneUser99", C1, uid(4), 1)),
        "young_gone": st.add(gen_key("goneUser99", C1, uid(5)), YOUNG),
        "unknown": st.add(f"u/{U1}/misc/x.webp"),
    }
    return repo, st, k


def test_orphan_categories():
    repo, st, k = world()
    rep = S.sweep_orphans(repo, st, now=NOW)
    assert (rep.listed, rep.unknown, rep.young, rep.alive, rep.user_gone, rep.orphan) == (8, 1, 1, 3, 1, 2)
    assert rep.deleted == 0 and st.deleted == []  # no delete flag: report only


def test_no_character_generation_files_alive_orphan_and_user_gone():
    # The row of a no-character generation has character_id NULL (char None): only the no-character key is alive.
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.gens = {(uid(2), None), (uid(6), C1)}
    alive = [st.add(nochar_gen_key(U1, uid(2))), st.add(nochar_gen_key(U1, uid(2), thumb=True))]
    orphan_row_gone = st.add(nochar_gen_key(U1, uid(3)))
    orphan_has_char = st.add(nochar_gen_key(U1, uid(6)))  # this generation has a character: its files are under c/
    orphan_wrong_layout = st.add(gen_key(U1, C1, uid(2)))  # this one has none: never under c/
    gone = st.add(nochar_gen_key("goneUser99", uid(4)))
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW)
    assert (rep.alive, rep.orphan, rep.user_gone, rep.unknown) == (2, 3, 1, 0)
    assert sorted(st.deleted) == sorted([orphan_row_gone, orphan_has_char, orphan_wrong_layout, gone])
    assert all(k in st.objects for k in alive)


def test_cli_delete_removes_user_gone_and_orphans_but_never_unknown_or_young():
    repo, st, k = world()
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW)
    assert sorted(st.deleted) == sorted([k["orphan_photo"], k["orphan_gen_wrong_char"], k["gone"]])
    assert rep.deleted == 3
    assert k["unknown"] in st.objects and k["young_gone"] in st.objects and k["alive_thumb"] in st.objects


def test_timer_mode_deletes_only_files_of_users_that_are_gone():
    repo, st, k = world()
    rep = S.sweep_orphans(repo, st, delete=True, mode="timer", now=NOW)
    assert st.deleted == [k["gone"]] and rep.orphan == 2


def test_a_live_row_keeps_its_file_when_the_user_in_the_key_is_gone():
    """A guest signed up: their rows now belong to the new account, a straggler file still has the guest's prefix."""
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.photos = {(uid(1), C1)}
    repo.gens = {(uid(2), C1), (uid(3), None)}
    kept = [st.add(photo_key("guestGone01", C1, uid(1))), st.add(gen_key("guestGone01", C1, uid(2))),
            st.add(nochar_gen_key("guestGone01", uid(3)))]
    gone = st.add(nochar_gen_key("guestGone01", uid(4)))  # its row is gone too: still deleted
    rep = S.sweep_orphans(repo, st, delete=True, mode="timer", now=NOW)
    assert (rep.alive, rep.user_gone, rep.orphan) == (3, 1, 0)
    assert st.deleted == [gone] and all(k in st.objects for k in kept)


def test_max_delete_and_delete_errors():
    repo, st = FakeSweepRepo(), FakeListStorage()
    keys = [st.add(gen_key("goneUser99", C1, uid(i))) for i in range(10)]
    st.fail_delete = {keys[0]}
    rep = S.sweep_orphans(repo, st, delete=True, max_delete=4, now=NOW)
    assert rep.delete_errors == 1 and rep.deleted == 3


def test_breaker_ratio_trips_and_force_overrides_it():
    repo, st = FakeSweepRepo(), FakeListStorage()
    for i in range(25):
        st.add(gen_key("goneUser99", C1, uid(i)))
    rep = S.sweep_orphans(repo, st, delete=True, now=NOW)
    assert rep.breaker == "too_many_dead" and st.deleted == []
    rep = S.sweep_orphans(repo, st, delete=True, force=True, now=NOW)
    assert rep.breaker is None and rep.deleted == 25


def test_breaker_below_twenty_dead_does_not_trip():
    repo, st = FakeSweepRepo(), FakeListStorage()
    for i in range(20):
        st.add(gen_key("goneUser99", C1, uid(i)))
    assert S.sweep_orphans(repo, st, delete=True, now=NOW).deleted == 20


def test_breaker_empty_user_table_is_not_overridden_by_force():
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.users = set()
    st.add(gen_key(U1, C1, uid(1)))
    rep = S.sweep_orphans(repo, st, delete=True, force=True, now=NOW)
    assert rep.breaker == "empty_user_table" and st.deleted == []


def test_breaker_sets_exit_code_2():
    repo, st = FakeSweepRepo(), FakeListStorage()
    repo.users = set()
    st.add(gen_key(U1, C1, uid(1)))
    res = run(repo, st, steps=("orphans",), apply=True, orphan_delete=True)
    assert res.breaker and res.exit_code == S.EXIT_BREAKER


def test_orphans_only_look_under_the_given_prefix():
    repo, st, k = world()
    rep = S.sweep_orphans(repo, st, prefix="u/goneUser99/", delete=True, now=NOW)
    assert rep.listed == 2 and st.deleted == [k["gone"]]


def test_lookups_are_batched():
    repo, st = FakeSweepRepo(), FakeListStorage()
    users = [f"user{i:08d}" for i in range(S.LOOKUP_BATCH + 7)]
    repo.users = set(users)
    for u in users:
        st.add(gen_key(u, C1, uid(1)))
    repo.gens = {(uid(1), C1)}
    rep = S.sweep_orphans(repo, st, now=NOW)  # FakeSweepRepo asserts each batch is <= LOOKUP_BATCH
    assert rep.alive == len(users)


# ---------------------------------------------------------------- IdleSweeper
class Clock:
    def __init__(self) -> None:
        self.t = 1_000_000.0

    def __call__(self) -> float:
        return self.t


def test_idle_sweeper_timer_and_orphan_cadence(tmp_path):
    calls: list[dict[str, Any]] = []

    def fake_run(connect, storage, **kw):
        calls.append(kw)
        return S.SweepResult()

    clock = Clock()
    state = tmp_path / "state.json"
    sw = S.IdleSweeper(lambda: None, None, me="h:1", every_s=600, orphan_every_s=86_400, clock=clock, wall=clock,
                       state_path=state, run=fake_run)
    sw.startup()
    assert calls[-1]["steps"] == S.DB_STEPS and calls[-1]["apply"] is True
    assert sw.tick() is None  # not due yet
    clock.t += 601
    sw.tick()
    assert calls[-1]["steps"] == S.DB_STEPS + ("orphans",)  # first orphan pass (never ran before)
    assert calls[-1]["orphan_mode"] == "timer" and calls[-1]["orphan_delete"] is True
    clock.t += 601
    sw.tick()
    assert calls[-1]["steps"] == S.DB_STEPS  # orphans at most once a day
    # a restarted worker reads the state file and does not repeat the orphan pass
    sw2 = S.IdleSweeper(lambda: None, None, me="h:2", every_s=600, clock=clock, wall=clock, state_path=state,
                        run=fake_run)
    clock.t += 601
    sw2.tick()
    assert calls[-1]["steps"] == S.DB_STEPS
    clock.t += 86_400
    sw2.tick()
    assert calls[-1]["steps"][-1] == "orphans"


def test_idle_sweeper_swallows_errors():
    def boom(*a, **k):
        raise RuntimeError("db down")

    clock = Clock()
    sw = S.IdleSweeper(lambda: None, None, me="h:1", every_s=1, clock=clock, run=boom)
    assert sw.startup() is None
    clock.t += 2
    assert sw.tick() is None
    assert sw.runs == 2


def test_cli_parser_defaults_to_dry_run():
    a = S.build_parser().parse_args([])
    assert a.what == "all" and a.apply is False and a.delete is False and a.max_delete == 500 and a.prefix == "u/"


def test_cli_refuses_a_prefix_outside_u(monkeypatch):
    assert S.main(["orphans", "--prefix", "bench/"]) == S.EXIT_CONFIG


def test_a_future_orphan_stamp_does_not_block_the_backstop(tmp_path):
    """A stamp ahead of the wall clock (clock set back, copied file) counts as due instead of blocking for days."""
    calls: list[tuple[str, ...]] = []
    clock, wall = Clock(), Clock()
    state = tmp_path / "state.json"
    state.write_text('{"lastOrphanSweep": %f}' % (wall.t + 30 * 86_400), encoding="utf-8")
    sw = S.IdleSweeper(lambda: None, None, me="h:1", every_s=600, clock=clock, wall=wall, state_path=state,
                       run=lambda c, st, **kw: calls.append(kw["steps"]) or S.SweepResult())
    clock.t += 601
    sw.tick()
    assert calls[-1][-1] == "orphans"
    assert abs(float(__import__("json").loads(state.read_text())["lastOrphanSweep"]) - wall.t) < 1  # stamp repaired


def test_cadence_uses_the_monotonic_clock_not_wall_time(tmp_path):
    """A wall-clock jump (back or forward) neither stops nor floods the 10-minute cadence."""
    calls: list[tuple[str, ...]] = []
    clock, wall = Clock(), Clock()
    sw = S.IdleSweeper(lambda: None, None, me="h:1", every_s=600, clock=clock, wall=wall, state_path=None,
                       run=lambda c, st, **kw: calls.append(kw["steps"]) or S.SweepResult())
    wall.t -= 7 * 86_400  # wall clock set back a week
    clock.t += 601
    assert sw.tick() is not None and len(calls) == 1
    wall.t += 30 * 86_400  # and jumped forward a month
    assert sw.tick() is None and len(calls) == 1  # monotonic time has not moved: no extra run
    clock.t += 601
    sw.tick()
    assert len(calls) == 2


def test_default_clocks():
    import inspect
    import time as _time

    sig = inspect.signature(S.IdleSweeper)
    assert sig.parameters["clock"].default is _time.monotonic and sig.parameters["wall"].default is _time.time


def test_a_key_ending_in_a_newline_is_unknown_and_never_deleted():
    """Python's `$` also matches before a trailing newline; such a key is not the app's layout."""
    assert S.parse_key(photo_key(U1, C1, uid(1)) + "\n") is None
    repo, st = FakeSweepRepo(), FakeListStorage()
    st.add(gen_key("goneUser99", C1, uid(4)) + "\n")
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW)
    assert st.deleted == [] and rep.unknown == 1
