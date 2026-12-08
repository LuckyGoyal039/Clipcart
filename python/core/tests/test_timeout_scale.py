"""CLIPCART_TIMEOUT_SCALE stretches @pytest.mark.timeout markers (CI runners are slower than the laptop)."""

import pytest

import timeout_scale


@pytest.mark.timeout(10)
def test_this_tests_marker_follows_the_scale(request):
    marker = request.node.get_closest_marker("timeout")
    assert marker.args[0] == pytest.approx(10 * timeout_scale.scale())


class _Item:
    """Just enough of pytest.Item for apply()."""

    def __init__(self, marker):
        self.markers = [marker] if marker is not None else []

    def get_closest_marker(self, name):
        return next((m for m in self.markers if m.name == name), None)

    def add_marker(self, mark, append=True):
        m = mark.mark
        self.markers.insert(len(self.markers) if append else 0, m)


def _scaled(marker, monkeypatch, k="3"):
    monkeypatch.setenv(timeout_scale.ENV, k)
    item = _Item(marker)
    timeout_scale.apply([item])
    return item.get_closest_marker("timeout")


def test_positional_and_keyword_timeouts_are_scaled_and_other_settings_kept(monkeypatch):
    m = _scaled(pytest.mark.timeout(240, "thread").mark, monkeypatch)
    assert m.args == (720.0, "thread")
    m = _scaled(pytest.mark.timeout(timeout=120, func_only=True).mark, monkeypatch)
    assert m.args == (360.0,) and m.kwargs == {"func_only": True}


def test_no_marker_zero_timeout_and_unset_scale_are_left_alone(monkeypatch):
    assert _scaled(None, monkeypatch) is None
    assert _scaled(pytest.mark.timeout(0).mark, monkeypatch).args == (0,)
    monkeypatch.delenv(timeout_scale.ENV, raising=False)
    item = _Item(pytest.mark.timeout(60).mark)
    timeout_scale.apply([item])
    assert item.get_closest_marker("timeout").args == (60,)


def test_a_bad_scale_is_an_error(monkeypatch):
    monkeypatch.setenv(timeout_scale.ENV, "0")
    with pytest.raises(ValueError):
        timeout_scale.scale()
