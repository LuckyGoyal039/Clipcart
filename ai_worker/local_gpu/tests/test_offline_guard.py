"""The fast tier runs offline: the rootdir conftest.py installs the core socket guard."""

import os
import socket

import pytest

import netguard


def test_guard_is_on_for_the_fast_tier():
    if not netguard.installed():
        assert os.environ.get("CI") != "true", "CI must run the local_gpu fast tier with the socket guard on"
        pytest.skip("guard off: this run also selected db / integration / gpu tests")


def test_non_loopback_lookup_is_blocked_and_recorded():
    if not netguard.installed():
        pytest.skip("guard off: this run also selected db / integration / gpu tests")
    with pytest.raises(netguard.NetworkBlocked):
        socket.getaddrinfo("example.com", 443)
    assert netguard.attempts
    netguard.attempts.clear()  # handled here, so the autouse check does not fail this test
