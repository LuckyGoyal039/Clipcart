"""T2: spawn decision truth table and the breaker (durations, expiry, store errors count as closed)."""

from __future__ import annotations

import itertools
from decimal import Decimal

import pytest
from cloud_helpers import FakeClock, FakeDict

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud.breaker import KEY, Breaker
from clipcart_worker.cloud.settings import CloudConfigError, CloudSettings
from clipcart_worker.cloud.spawn_policy import REASONS, decide_spawn


@pytest.mark.parametrize("runnable,breaker_open,over_budget", list(itertools.product([0, 1, 5], [False, True], [False, True])))
def test_decide_spawn_truth_table(runnable, breaker_open, over_budget):
    d = decide_spawn(runnable, breaker_open, over_budget)
    if runnable == 0:
        expected = (False, "no_runnable")
    elif breaker_open:
        expected = (False, "breaker_open")
    elif over_budget:
        expected = (False, "over_budget")
    else:
        expected = (True, "ok")
    assert (d.spawn, d.reason) == expected
    assert d.reason in REASONS


def test_breaker_open_expire_and_durations():
    clock = FakeClock(0)
    store = FakeDict()
    b = Breaker(store, clock)
    assert b.is_open() == (False, None)
    b.open("load_failed", c.BREAKER_S)
    assert b.is_open() == (True, "load_failed")
    clock.advance(c.BREAKER_S - 1)
    assert b.is_open()[0] is True
    clock.advance(2)
    assert b.is_open() == (False, None)
    b.open("weights_missing", c.BREAKER_WEIGHTS_S)
    clock.advance(c.BREAKER_S + 1)
    assert b.is_open() == (True, "weights_missing")
    clock.advance(c.BREAKER_WEIGHTS_S)
    assert b.is_open()[0] is False


def test_breaker_is_shared_through_the_store():
    store = FakeDict()
    clock = FakeClock(0)
    Breaker(store, clock).open("load_failed", 60)
    assert Breaker(store, clock).is_open() == (True, "load_failed")  # another container sees it


def test_breaker_store_errors_count_as_closed_and_never_raise(capsys):
    b = Breaker(FakeDict(broken=True), FakeClock(0))
    assert b.is_open() == (False, None)
    b.open("load_failed", 60)  # does not raise
    err = capsys.readouterr().err
    assert "breaker_store_error" in err


@pytest.mark.parametrize("value", [None, "junk", {"until": "x"}, {"reason": "r"}, 7])
def test_breaker_garbage_value_is_closed(value):
    store = FakeDict()
    dict.__setitem__(store, KEY, value)
    assert Breaker(store, FakeClock(0)).is_open() == (False, None)


def test_settings_from_environ_and_require():
    s = CloudSettings.from_environ({"DATABASE_URL": "postgresql:///x", "MODAL_WAKE_TOKEN": "t" * 40})
    assert s.database_url and s.wake_token and s.daily_budget_usd == c.DEFAULT_DAILY_BUDGET_USD
    with pytest.raises(CloudConfigError) as ei:
        s.require("DATABASE_URL", "S3_ENDPOINT", "S3_BUCKET")
    assert ei.value.missing == ["S3_ENDPOINT", "S3_BUCKET"]
    assert "postgresql" not in repr(s) and "tttt" not in repr(s)  # secrets are repr=False
    assert CloudSettings.from_environ({"DAILY_BUDGET_USD": "2.50"}).daily_budget_usd == Decimal("2.50")
    assert CloudSettings.from_environ({"DAILY_BUDGET_USD": ""}).daily_budget_usd == c.DEFAULT_DAILY_BUDGET_USD
    for bad in ("-1", "abc", "NaN", "Infinity"):
        with pytest.raises(CloudConfigError) as ei:
            CloudSettings.from_environ({"DAILY_BUDGET_USD": bad})
        assert ei.value.invalid == ["DAILY_BUDGET_USD"] and bad not in str(ei.value)

