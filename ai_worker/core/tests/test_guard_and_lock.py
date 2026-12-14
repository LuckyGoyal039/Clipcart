"""A1: the offline guard works, and uv.lock has the exact runtime the plan pins."""

from __future__ import annotations

import os
import socket
import sys
import tomllib
from pathlib import Path

import pytest

import netguard

PYTHON_DIR = Path(__file__).resolve().parents[2]


@pytest.mark.expects_network_attempt
def test_guard_blocks_external_connect_and_dns():
    assert netguard.installed()
    with pytest.raises(OSError):
        socket.create_connection(("93.184.216.34", 80), timeout=2)
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        with pytest.raises(OSError):
            s.connect(("8.8.8.8", 53))
        with pytest.raises(OSError):
            s.connect_ex(("1.1.1.1", 443))
    finally:
        s.close()
    with pytest.raises(OSError):
        socket.getaddrinfo("huggingface.co", 443)
    assert len(netguard.attempts) == 4


def test_guard_keeps_loopback_open():
    a, b = socket.socketpair()
    try:
        a.sendall(b"ok")
        assert b.recv(2) == b"ok"
    finally:
        a.close()
        b.close()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    try:
        c = socket.create_connection(srv.getsockname(), timeout=5)
        c.close()
    finally:
        srv.close()
    assert netguard.attempts == []


def test_guard_loopback_classifier():
    for host in ("127.0.0.1", "::1", "localhost", "[::1]", None, "127.5.5.5"):
        assert netguard.is_loopback_host(host)
    for host in ("8.8.8.8", "example.com", "0.0.0.0", "10.0.0.1", "huggingface.co"):
        assert not netguard.is_loopback_host(host)


def test_env_is_offline_and_weightless():
    assert os.environ["HF_HUB_OFFLINE"] == "1"
    models = Path(os.environ["CLIPCART_MODELS_DIR"])
    assert models.is_dir() and not any(models.iterdir())
    assert "CLIPCART_ALLOW_PAID" not in os.environ


def test_python_is_311():
    assert sys.version_info[:2] == (3, 11)


def _lock() -> dict:
    return tomllib.loads((PYTHON_DIR / "uv.lock").read_text(encoding="utf-8"))


def _versions() -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for p in _lock()["package"]:
        out.setdefault(p["name"], set()).add(p.get("version", ""))
    return out


def test_lock_has_no_gpu_onnxruntime_or_gui_opencv():
    names = set(_versions())
    assert "onnxruntime-gpu" not in names
    assert "opencv-python" not in names
    assert "opencv-python-headless" in names
    assert "xformers" not in names


@pytest.mark.parametrize(
    ("name", "version"),
    [
        ("torch", "2.15.0"),
        ("numpy", "2.4.6"),
        ("diffusers", "0.43.0"),
        ("transformers", "5.26.0"),
        ("accelerate", "1.16.0"),
        ("safetensors", "0.8.0"),
        ("huggingface-hub", "2.6.0"),
        ("insightface", "2.1"),
        ("onnxruntime", "1.32.0"),
        ("opencv-python-headless", "5.1.0.95"),
        ("pillow", "13.0.0"),
        ("pydantic", "2.14.4"),
        ("structlog", "26.1.0"),
        ("modal", "1.7.0"),
    ],
)
def test_lock_pins(name: str, version: str):
    assert _versions().get(name) == {version}


def test_lock_requires_python_311():
    assert _lock()["requires-python"] == "==3.11.*"


def test_installed_versions_match_lock():
    from importlib.metadata import version

    for dist, want in (("torch", "2.15.0"), ("numpy", "2.4.6"), ("diffusers", "0.43.0"), ("onnxruntime", "1.32.0")):
        assert version(dist).split("+")[0] == want


def test_torch_exception_types_exist():
    import torch

    assert hasattr(torch, "OutOfMemoryError")
    assert hasattr(torch, "AcceleratorError")
    assert issubclass(torch.OutOfMemoryError, Exception)
