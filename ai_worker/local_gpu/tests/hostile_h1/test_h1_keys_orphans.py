"""Hostile: KEY_OWNERS parsing and the orphan classifier / breaker / delete rules (plan P1 §1.3), with fakes.

Every storage here is a fake: nothing real is listed or deleted."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from clipcart_local import sweeper as S

NOW = datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc)
OLD = NOW - timedelta(hours=30)
U_LIVE = "liveUser0001"
U_GONE = "goneUser0002"


def nid() -> str:
    return str(uuid.uuid4())


C1 = "11111111-1111-4111-8111-111111111111"
C2 = "22222222-2222-4222-8222-222222222222"


class Repo:
    def __init__(self, users: set[str] | None = None, photos: set[tuple[str, str]] | None = None,
                 gens: set[tuple[str, str]] | None = None, user_total: int | None = None,
                 fail_users: bool = False) -> None:
        self.users = users if users is not None else {U_LIVE}
        self.photos = photos or set()
        self.gens = gens or set()
        self.user_total = user_total
        self.fail_users = fail_users
        self.closed = 0

    def close(self) -> None:
        self.closed += 1

    def user_count(self) -> int:
        return len(self.users) if self.user_total is None else self.user_total

    def existing_users(self, ids: list[str]) -> set[str]:
        assert len(ids) <= S.LOOKUP_BATCH
        if self.fail_users:
            raise RuntimeError("db down mid-lookup")
        return {i for i in ids if i in self.users}

    def existing_photos(self, ids: list[str]) -> set[tuple[str, str]]:
        assert len(ids) <= S.LOOKUP_BATCH
        return {p for p in self.photos if p[0] in ids}

    def existing_generations(self, ids: list[str]) -> set[tuple[str, str]]:
        assert len(ids) <= S.LOOKUP_BATCH
        return {g for g in self.gens if g[0] in ids}


class Store:
    def __init__(self, objs: list[tuple[str, datetime]], fail_delete: set[str] | None = None,
                 fail_list_after: int | None = None) -> None:
        self.objs = dict(objs)
        self.deleted: list[str] = []
        self.fail_delete = fail_delete or set()
        self.fail_list_after = fail_list_after
        self.list_calls: list[tuple[str, int]] = []

    def list_prefix(self, prefix: str, max_keys: int):
        self.list_calls.append((prefix, max_keys))
        n = 0
        for k, lm in list(self.objs.items()):
            if not k.startswith(prefix):
                continue
            if self.fail_list_after is not None and n >= self.fail_list_after:
                raise RuntimeError("listing broke mid-page")
            if n >= max_keys:
                return
            n += 1
            yield {"key": k, "last_modified": lm, "size": 1}

    def delete(self, key: str) -> None:
        if key in self.fail_delete:
            raise RuntimeError("storage down")
        self.deleted.append(key)
        self.objs.pop(key, None)


def photo_key(user: str, char: str, pid: str, ext: str = "png", thumb: bool = False) -> str:
    return f"u/{user}/c/{char}/photos/{pid}{'-thumb' if thumb else ''}.{ext}"


def gen_key(user: str, char: str, gid: str, pos: int = 0, thumb: bool = False) -> str:
    return f"u/{user}/c/{char}/gen/{gid}/{pos}{'-thumb' if thumb else ''}.webp"


# ------------------------------------------------------------------ KEY_OWNERS (plan §1.3, §5 test_sweeper KEY_OWNERS)
def test_key_valid_layouts_parse():
    pid, gid = nid(), nid()
    assert S.parse_key(photo_key(U_LIVE, C1, pid))[0] == "photo"
    assert S.parse_key(photo_key(U_LIVE, C1, pid, ext="webp", thumb=True))[0] == "photo"  # A's thumb
    assert S.parse_key(gen_key(U_LIVE, C1, gid, 3))[0] == "generation"
    assert S.parse_key(gen_key(U_LIVE, C1, gid, 0, thumb=True))[0] == "generation"


@pytest.mark.parametrize("key", [
    "bench/x",
    f"u/x/../y/c/{C1}/photos/{C2}.png",                                     # traversal
    f"u/{U_LIVE}/c/{'ABCDEF12-1111-4111-8111-111111111111'}/photos/{C2}.png",  # uppercase uuid
    f"u/{U_LIVE}/c/{C1}/gen/{C2}/4.webp",                                    # position 4
    f"u/{U_LIVE}/c/{C1}/gen/{C2}/0.png",                                     # gen images are webp only
    f"u/{U_LIVE}/c/{C1}/photos/{C2}/extra.png",                              # extra segment
    f"u/{U_LIVE}/misc/x.webp",                                               # stray file (P2 seeds one)
    f"/u/{U_LIVE}/c/{C1}/photos/{C2}.png",                                   # leading slash
    f"u/short7/c/{C1}/photos/{C2}.png",                                      # user id < 8 chars
    f"u/{U_LIVE}/c/{C1}/photos/{C2}.jpegxx",                                 # 6-char extension
    f"u/{U_LIVE}/c/{C1}/photos/{C2}.PNG",                                    # uppercase extension
    f"u/{U_LIVE}/c/{C1}/gen/{C2}/0-thumb.webp.bak",
])
def test_key_unknown_layouts_never_parse(key):
    assert S.parse_key(key) is None


def test_key_with_trailing_newline_is_unknown():
    """Plan §1.3: a key that does not match the layout is `unknown` and is never deleted. A key ending in a
    newline is not the app's layout, but Python's `$` also matches just before a trailing "\\n"."""
    key = photo_key(U_LIVE, C1, nid()) + "\n"
    assert S.parse_key(key) is None


def test_trailing_newline_key_is_never_deleted():
    """Same rule end to end: with the photo row gone and --delete, an odd key must still be left alone."""
    key = gen_key(U_GONE, C1, nid()) + "\n"
    st = Store([(key, OLD)])
    rep = S.sweep_orphans(Repo(), st, delete=True, mode="cli", now=NOW)
    assert st.deleted == []
    assert rep.unknown == 1


# ------------------------------------------------------------------ alive rules: never delete a referenced object
def test_alive_photo_and_gen_and_thumbs_never_deleted_even_with_force():
    pid, gid = nid(), nid()
    keys = [photo_key(U_LIVE, C1, pid), photo_key(U_LIVE, C1, pid, "webp", thumb=True),
            gen_key(U_LIVE, C1, gid, 0), gen_key(U_LIVE, C1, gid, 0, thumb=True), gen_key(U_LIVE, C1, gid, 3)]
    st = Store([(k, OLD) for k in keys])
    rep = S.sweep_orphans(Repo(photos={(pid, C1)}, gens={(gid, C1)}), st, delete=True, mode="cli", force=True, now=NOW)
    assert rep.alive == 5 and st.deleted == []


def test_alive_requires_matching_character_id():
    """Plan §1.3: a photo key is alive when character_photos(id=photo, character_id=char) exists."""
    pid = nid()
    k = photo_key(U_LIVE, C2, pid)  # row exists, but under C1
    rep = S.sweep_orphans(Repo(photos={(pid, C1)}), Store([(k, OLD)]), now=NOW)
    assert rep.orphan == 1 and rep.alive == 0


def test_alive_lookup_handles_more_than_one_batch():
    """Lookups run in batches of 500: a live row in the 2nd batch must still count as alive."""
    gens = [nid() for _ in range(1200)]
    st = Store([(gen_key(U_LIVE, C1, g), OLD) for g in gens])
    rep = S.sweep_orphans(Repo(gens={(g, C1) for g in gens}), st, delete=True, mode="cli", force=True, now=NOW)
    assert rep.alive == 1200 and st.deleted == []


# ------------------------------------------------------------------ 24 h grace + clock skew
def test_future_last_modified_is_young_not_deleted():
    """Clock skew: storage says the object is from the future -> under 24 h -> skipped."""
    k = gen_key(U_GONE, C1, nid())
    st = Store([(k, NOW + timedelta(hours=5))])
    rep = S.sweep_orphans(Repo(), st, delete=True, mode="cli", now=NOW)
    assert rep.young == 1 and st.deleted == []


def test_grace_boundary_and_naive_timestamps():
    young = gen_key(U_GONE, C1, nid())
    old = gen_key(U_GONE, C1, nid())
    naive_young = gen_key(U_GONE, C1, nid())
    st = Store([(young, NOW - timedelta(hours=23, minutes=59)), (old, NOW - timedelta(hours=24, seconds=1)),
                (naive_young, (NOW - timedelta(hours=1)).replace(tzinfo=None))])
    rep = S.sweep_orphans(Repo(), st, delete=True, mode="cli", now=NOW)
    assert rep.young == 2 and rep.user_gone == 1
    assert st.deleted == [old]


# ------------------------------------------------------------------ categories, timer vs cli
def test_timer_mode_deletes_only_user_gone_even_with_force():
    gone = gen_key(U_GONE, C1, nid())
    orphan = photo_key(U_LIVE, C1, nid())
    st = Store([(gone, OLD), (orphan, OLD)])
    rep = S.sweep_orphans(Repo(), st, delete=True, mode="timer", force=True, now=NOW)
    assert (rep.user_gone, rep.orphan) == (1, 1)
    assert st.deleted == [gone]


def test_cli_mode_deletes_both_categories():
    gone = gen_key(U_GONE, C1, nid())
    orphan = photo_key(U_LIVE, C1, nid())
    st = Store([(gone, OLD), (orphan, OLD)])
    S.sweep_orphans(Repo(), st, delete=True, mode="cli", now=NOW)
    assert sorted(st.deleted) == sorted([gone, orphan])


def test_without_delete_flag_nothing_is_deleted():
    st = Store([(gen_key(U_GONE, C1, nid()), OLD), (photo_key(U_LIVE, C1, nid()), OLD)])
    rep = S.sweep_orphans(Repo(), st, delete=False, mode="cli", now=NOW)
    assert rep.user_gone == 1 and rep.orphan == 1 and st.deleted == []


def test_unknown_keys_never_deleted_with_every_override():
    keys = ["u/misc.txt", f"u/{U_GONE}/misc/x.webp", f"u/{U_GONE}/c/{C1}/gen/{nid()}/9.webp"]
    st = Store([(k, OLD) for k in keys])
    rep = S.sweep_orphans(Repo(), st, delete=True, mode="cli", force=True, max_delete=10_000, now=NOW)
    assert rep.unknown == 3 and st.deleted == []


# ------------------------------------------------------------------ breaker
def _many(n_dead: int, n_alive: int) -> tuple[Repo, Store]:
    alive = [nid() for _ in range(n_alive)]
    objs = [(gen_key(U_LIVE, C1, g), OLD) for g in alive] + [(gen_key(U_GONE, C1, nid()), OLD) for _ in range(n_dead)]
    return Repo(gens={(g, C1) for g in alive}), Store(objs)


def test_breaker_ratio_trips_above_half():
    repo, st = _many(21, 19)  # 21 dead of 40 > 50 %
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW)
    assert rep.breaker == "too_many_dead" and st.deleted == []


def test_breaker_ratio_exactly_half_does_not_trip():
    repo, st = _many(21, 21)  # 21 of 42 = 50 %, not "more than 50 %"
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW)
    assert rep.breaker is None and len(st.deleted) == 21


def test_breaker_needs_more_than_20_dead():
    repo, st = _many(20, 0)  # 100 % dead but only 20
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", now=NOW)
    assert rep.breaker is None and len(st.deleted) == 20


def test_force_overrides_ratio_only_not_empty_user_table():
    repo, st = _many(30, 0)
    repo.user_total = 0
    rep = S.sweep_orphans(repo, st, delete=True, mode="cli", force=True, now=NOW)
    assert rep.breaker == "empty_user_table" and st.deleted == []
    repo2, st2 = _many(30, 0)
    rep2 = S.sweep_orphans(repo2, st2, delete=True, mode="cli", force=True, now=NOW)
    assert rep2.breaker is None and len(st2.deleted) == 30


def test_breaker_through_sweep_gives_exit_2_and_logs_event(monkeypatch, logrec):
    monkeypatch.setattr(S, "log", logrec)
    repo, st = _many(30, 0)
    repo.user_total = 0
    res = S.sweep(lambda: object(), st, me="me:1", steps=("orphans",), apply=True, orphan_delete=True,
                  repo_factory=lambda c, me: repo)
    assert res.exit_code == S.EXIT_BREAKER == 2
    assert logrec.named("orphan_breaker_tripped")
    assert st.deleted == []


# ------------------------------------------------------------------ limits, failures, idempotency
def test_max_delete_caps_and_failed_deletes_count():
    keys = [gen_key(U_GONE, C1, nid()) for _ in range(10)]
    st = Store([(k, OLD) for k in keys], fail_delete={keys[0], keys[1]})
    rep = S.sweep_orphans(Repo(users={U_LIVE}), st, delete=True, mode="cli", force=True, max_delete=5, now=NOW)
    assert rep.deleted + rep.delete_errors == 5
    assert rep.delete_errors == 2 and len(st.deleted) == 3


def test_max_delete_zero_deletes_nothing():
    st = Store([(gen_key(U_GONE, C1, nid()), OLD)])
    rep = S.sweep_orphans(Repo(), st, delete=True, mode="cli", max_delete=0, now=NOW)
    assert st.deleted == [] and rep.deleted == 0


def test_listing_error_mid_way_deletes_nothing_and_step_errors():
    keys = [gen_key(U_GONE, C1, nid()) for _ in range(5)]
    st = Store([(k, OLD) for k in keys], fail_list_after=3)
    res = S.sweep(lambda: object(), st, me="me:1", steps=("orphans",), apply=True, orphan_delete=True,
                  repo_factory=lambda c, me: Repo())
    assert st.deleted == [] and "orphans" in res.errors and res.exit_code == 6


def test_db_error_during_lookups_deletes_nothing():
    st = Store([(gen_key(U_GONE, C1, nid()), OLD)])
    res = S.sweep(lambda: object(), st, me="me:1", steps=("orphans",), apply=True, orphan_delete=True,
                  repo_factory=lambda c, me: Repo(fail_users=True))
    assert st.deleted == [] and res.errors.get("orphans") == "RuntimeError"


def test_repeated_orphan_sweeps_are_idempotent():
    keys = [gen_key(U_GONE, C1, nid()) for _ in range(3)] + [photo_key(U_LIVE, C1, nid())]
    st = Store([(k, OLD) for k in keys])
    r1 = S.sweep_orphans(Repo(), st, delete=True, mode="timer", now=NOW)
    r2 = S.sweep_orphans(Repo(), st, delete=True, mode="timer", now=NOW)
    assert r1.deleted == 3 and r2.deleted == 0 and r2.orphan == 1  # orphan of a live user stays in timer mode


def test_listing_cap_is_passed_and_truncation_reported():
    keys = [gen_key(U_GONE, C1, nid()) for _ in range(7)]
    st = Store([(k, OLD) for k in keys])
    rep = S.sweep_orphans(Repo(), st, max_list=5, now=NOW)
    assert st.list_calls == [("u/", 5)] and rep.listed == 5 and rep.truncated is True
