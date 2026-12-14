"""The rootdir conftest.py applies CLIPCART_TIMEOUT_SCALE to timeout markers here too (CI is slower)."""

import pytest

import timeout_scale


@pytest.mark.timeout(10)
def test_this_tests_marker_follows_the_scale(request):
    marker = request.node.get_closest_marker("timeout")
    assert marker.args[0] == pytest.approx(10 * timeout_scale.scale())
