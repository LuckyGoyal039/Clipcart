"""Socket guard for T0/T1: any non-loopback connect or name lookup raises and is recorded.

Loopback stays open because asyncio on Windows builds socketpairs through 127.0.0.1.
Used in-process by the root conftest and in subprocesses through tests/_netguard/sitecustomize.py.
"""

from __future__ import annotations

import ipaddress
import socket
from typing import Any

_LOOPBACK_NAMES = frozenset({"localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"})

attempts: list[str] = []
_originals: dict[str, Any] = {}


class NetworkBlocked(OSError):
    """Raised for any non-loopback network use while the guard is installed."""


def is_loopback_host(host: Any) -> bool:
    if host is None:
        return True
    if isinstance(host, (bytes, bytearray)):
        host = bytes(host).decode("ascii", "replace")
    h = str(host).strip().strip("[]").split("%")[0]
    if h.lower() in _LOOPBACK_NAMES:
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _address_ok(address: Any) -> bool:
    if isinstance(address, tuple) and address:
        return is_loopback_host(address[0])
    return True  # AF_UNIX paths and the like


def _block(what: str) -> NetworkBlocked:
    attempts.append(what)
    return NetworkBlocked(f"network access blocked by the ClipCart test guard: {what}")


def install() -> None:
    if _originals:
        return
    _originals["connect"] = socket.socket.connect
    _originals["connect_ex"] = socket.socket.connect_ex
    _originals["create_connection"] = socket.create_connection
    _originals["getaddrinfo"] = socket.getaddrinfo

    real_connect = _originals["connect"]
    real_connect_ex = _originals["connect_ex"]
    real_create_connection = _originals["create_connection"]
    real_getaddrinfo = _originals["getaddrinfo"]

    def connect(self: socket.socket, address: Any) -> Any:
        if not _address_ok(address):
            raise _block(f"connect {address!r}")
        return real_connect(self, address)

    def connect_ex(self: socket.socket, address: Any) -> Any:
        if not _address_ok(address):
            raise _block(f"connect_ex {address!r}")
        return real_connect_ex(self, address)

    def create_connection(address: Any, *args: Any, **kwargs: Any) -> Any:
        if not _address_ok(address):
            raise _block(f"create_connection {address!r}")
        return real_create_connection(address, *args, **kwargs)

    def getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
        if not is_loopback_host(host):
            raise _block(f"getaddrinfo {host!r}")
        return real_getaddrinfo(host, *args, **kwargs)

    socket.socket.connect = connect  # type: ignore[method-assign]
    socket.socket.connect_ex = connect_ex  # type: ignore[method-assign]
    socket.create_connection = create_connection  # type: ignore[assignment]
    socket.getaddrinfo = getaddrinfo  # type: ignore[assignment]


def uninstall() -> None:
    if not _originals:
        return
    socket.socket.connect = _originals.pop("connect")  # type: ignore[method-assign]
    socket.socket.connect_ex = _originals.pop("connect_ex")  # type: ignore[method-assign]
    socket.create_connection = _originals.pop("create_connection")  # type: ignore[assignment]
    socket.getaddrinfo = _originals.pop("getaddrinfo")  # type: ignore[assignment]


def installed() -> bool:
    return bool(_originals)
