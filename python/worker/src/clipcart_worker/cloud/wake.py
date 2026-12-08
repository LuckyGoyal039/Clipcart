"""The wake endpoint: the web app POSTs here (Bearer MODAL_WAKE_TOKEN) after it queues a generation.

Light module (stdlib + cloud.* + clipcart_local.{db,policy}). `asgi_app` is a raw ASGI-3 callable, so the
light image needs no web framework. Rules:
- no token configured -> 503 {"error":"not_configured"}; missing or wrong token -> 401
- authorized -> always 202 {"spawned": bool, "reason": str}
- a DB error fails open with ONE spawn (bounded: run_worker has max_containers=1), unless the breaker is open
- never raises, never logs the token or the body
"""

from __future__ import annotations

import asyncio
import hmac
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import WAKE_MAX_BODY_BYTES
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import CloudSettings
from clipcart_worker.cloud.spawn_policy import decide_spawn

PATHS = ("/", "/wake")


@dataclass
class WakeDeps:
    settings: CloudSettings
    repo_factory: Callable[[], Any]  # -> QueueOps (closed by the caller)
    breaker: Breaker
    spawn: Callable[[], Any]


def _bearer(auth_header: str | None) -> str | None:
    if not auth_header:
        return None
    scheme, _, value = auth_header.strip().partition(" ")
    if scheme.lower() != "bearer" or not value.strip():
        return None
    return value.strip()


def token_ok(auth_header: str | None, expected: str) -> bool:
    given = _bearer(auth_header)
    if given is None:
        return False
    return hmac.compare_digest(given.encode("utf-8"), expected.encode("utf-8"))


def check_and_spawn(deps: Any, source: str) -> tuple[bool, str]:
    """Shared by wake and sweep: count runnable jobs and today's spend, consult the breaker, spawn once.

    `deps` needs settings, repo_factory, breaker, spawn. Never raises."""
    is_open, _why = deps.breaker.is_open()
    if is_open:
        return False, "breaker_open"
    repo = None
    try:
        repo = deps.repo_factory()
        runnable = repo.runnable_count()
        over_budget = repo.spent_today() >= deps.settings.daily_budget_usd
    except Exception as exc:  # noqa: BLE001 - fail open with exactly one spawn
        emit("spawn_check_db_error", level="warning", source=source, error=type(exc).__name__)
        return _spawn(deps, source, "db_error_spawned")
    finally:
        if repo is not None:
            try:
                repo.close()
            except Exception:  # noqa: BLE001
                pass
    decision = decide_spawn(runnable, False, over_budget)
    if not decision.spawn:
        return False, decision.reason
    return _spawn(deps, source, decision.reason)


def _spawn(deps: Any, source: str, reason: str) -> tuple[bool, str]:
    try:
        deps.spawn()
    except Exception as exc:  # noqa: BLE001
        emit("spawn_failed", level="error", source=source, error=type(exc).__name__)
        return False, "spawn_failed"
    emit("worker_spawned", source=source, reason=reason)
    return True, reason


def handle_wake(auth_header: str | None, deps: WakeDeps) -> tuple[int, dict[str, Any]]:
    try:
        expected = deps.settings.wake_token
        if not expected:
            return 503, {"error": "not_configured"}
        if not token_ok(auth_header, expected):
            emit("wake_unauthorized", level="warning", hasHeader=bool(auth_header))
            return 401, {"error": "unauthorized"}
        spawned, reason = check_and_spawn(deps, "wake")
        emit("wake", spawned=spawned, reason=reason)
        return 202, {"spawned": spawned, "reason": reason}
    except Exception as exc:  # noqa: BLE001 - the endpoint never raises
        emit("wake_error", level="error", error=type(exc).__name__)
        return 500, {"error": "internal"}


def _handle_with_factory(auth_header: str | None, deps_factory: Callable[[], WakeDeps]) -> tuple[int, dict[str, Any]]:
    try:
        deps = deps_factory()
    except Exception as exc:  # noqa: BLE001 - e.g. an invalid DAILY_BUDGET_USD in the Secret
        emit("wake_config_error", level="error", error=type(exc).__name__)
        return 503, {"error": "not_configured"}
    return handle_wake(auth_header, deps)


async def _respond(send: Callable[..., Any], status: int, body: dict[str, Any], extra: list | None = None) -> None:
    data = json.dumps(body).encode("utf-8")
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(data)).encode()),
               (b"cache-control", b"no-store"), *(extra or [])]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": data, "more_body": False})


def asgi_app(deps_factory: Callable[[], WakeDeps]) -> Callable[..., Any]:
    """Raw ASGI-3 app: POST / or /wake -> handle_wake (in a thread); other paths 404, other methods 405."""

    async def app(scope: dict[str, Any], receive: Callable[..., Any], send: Callable[..., Any]) -> None:
        kind = scope.get("type")
        if kind == "lifespan":
            while True:
                msg = await receive()
                if msg.get("type") == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif msg.get("type") == "lifespan.shutdown":
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if kind != "http":
            return
        path = scope.get("path") or "/"
        if path not in PATHS:
            await _respond(send, 404, {"error": "not_found"})
            return
        if scope.get("method") != "POST":
            await _respond(send, 405, {"error": "method_not_allowed"}, [(b"allow", b"POST")])
            return
        # Read at most WAKE_MAX_BODY_BYTES; the body is never parsed or logged.
        size = 0
        while True:
            msg = await receive()
            if msg.get("type") == "http.disconnect":
                return
            size += len(msg.get("body") or b"")
            if size > WAKE_MAX_BODY_BYTES:
                await _respond(send, 413, {"error": "body_too_large"})
                return
            if not msg.get("more_body"):
                break
        auth = None
        for name, value in scope.get("headers") or []:
            if name.lower() == b"authorization":
                auth = value.decode("latin-1")
                break
        status, body = await asyncio.to_thread(_handle_with_factory, auth, deps_factory)
        await _respond(send, status, body)

    return app


def default_deps(state: Any, spawn: Callable[[], Any]) -> WakeDeps:
    """The real deps inside the Modal container: settings from the Secret, light DB connections."""
    from clipcart_worker.cloud.queue_sql import QueueOps, connect_light

    settings = CloudSettings.from_environ()

    def repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return QueueOps(connect_light(settings.database_url))

    return WakeDeps(settings=settings, repo_factory=repo_factory, breaker=Breaker(state), spawn=spawn)
