"""Stretch per-test timeouts on slower machines (CI) without editing every marker.

pytest-timeout gives a test's own @pytest.mark.timeout(N) precedence over --timeout, so raising
--timeout alone leaves the slowest tests (the ones with markers) at their laptop-sized limits.
With CLIPCART_TIMEOUT_SCALE=K set, every timeout marker becomes N*K. Unset or 1: no change.
Used by ai_worker/conftest.py and ai_worker/local_gpu/conftest.py.
"""

from __future__ import annotations

import os

import pytest

ENV = "CLIPCART_TIMEOUT_SCALE"


def scale() -> float:
    raw = os.environ.get(ENV, "").strip()
    if not raw:
        return 1.0
    value = float(raw)
    if value <= 0:
        raise ValueError(f"{ENV} must be a positive number, got {raw!r}")
    return value


def apply(items: list[pytest.Item]) -> None:
    k = scale()
    if k == 1.0:
        return
    for item in items:
        marker = item.get_closest_marker("timeout")
        if marker is None:
            continue
        kwargs = dict(marker.kwargs)
        args = list(marker.args)
        if args:
            seconds, rest = args[0], args[1:]
        else:
            seconds, rest = kwargs.pop("timeout", None), []
        if not seconds:  # None or 0 means "no timeout": leave it alone
            continue
        # Prepended to the item's own markers, so get_closest_marker (what pytest-timeout reads) sees it first.
        item.add_marker(pytest.mark.timeout(float(seconds) * k, *rest, **kwargs), append=False)
