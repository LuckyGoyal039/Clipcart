"""The wake endpoint: the web app POSTs here (Bearer MODAL_WAKE_TOKEN) after it queues any job.

Light module (stdlib + cloud.* + clipcart_local.{db,policy}). `asgi_app` is a raw ASGI-3 callable, so the
light image needs no web framework. Rules:
- no token configured -> 503 {"error":"not_configured"}; missing or wrong token -> 401
- authorized -> always 202
- authorized -> body {"spawned": any pool spawned, "reason": the GPU pool's reason, "pools": {name: reason}}
- a DB error fails open with ONE spawn per pool (bounded: max_containers=1 each), unless paused or broken
- M4: with spawn_train set, an authorized wake ALSO runs the training spawn check (train_sql.check_and_spawn_train:
  fails closed on a DB error). Its result is only logged
- never raises, never logs the token or the body
"""

from __future__ import annotations

import asyncio
import hmac
import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import FAIL_OPEN_EVERY_S, POOLS, WAKE_MAX_BODY_BYTES
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.queue_sql import BUDGET_EXHAUSTED, SERVICE_PAUSED
from clipcart_worker.cloud.settings import CloudSettings
from clipcart_worker.cloud.spawn_policy import decide_spawn
from clipcart_worker.cloud.train_sql import check_and_spawn_train

PATHS = ("/", "/wake")


@dataclass
class WakeDeps:
    settings: CloudSettings
    repo_factory: Callable[[], Any]  # -> QueueOps (closed by the caller)
    breaker: Breaker
    spawn: Mapping[str, Callable[[], Any]]  # pool name -> spawn of its drain function
    spawn_train: Callable[[], Any] | None = None  # M4: train_worker.spawn
    train_repo_factory: Callable[[], Any] | None = None  # M4: -> train_sql.TrainQueue (closed by the caller)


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


def _spawns(deps: Any) -> Mapping[str, Callable[[], Any]]:
    spawn = deps.spawn
    return spawn if isinstance(spawn, Mapping) else {"gpu": spawn}  # a bare callable = the GPU pool only


# Every job type a gate fails while paused or over budget: the pools' types plus LoRA trainings (train_worker) and
# talking videos (V4; no Modal pool claims them yet, plan stage D, but the gates must not leave them waiting).
ALL_TYPES: tuple[str, ...] = tuple(t for p in POOLS for t in p.types) + ("train_lora", "generate_talking")


def check_and_spawn(deps: Any, source: str) -> dict[str, tuple[bool, str]]:
    """Shared by wake and sweep: one query for the runnable jobs of every pool plus today's and this month's
    spend, then per pool: kill switch, its breaker, the budget, spawn once. Never raises.

    Gates: while the owner's kill switch is on, every waiting job (trainings too) fails with SERVICE_PAUSED; while
    today's or this month's budget is used up, with BUDGET_EXHAUSTED (nothing waits for hours, nothing starts).
    Once the budget is KNOWN to be used up nothing is spawned, even if failing the waiting jobs then errors.
    `deps` needs settings, repo_factory, breaker, spawn (pool name -> callable). A DB error before the budget is
    known fails open with one spawn per pool, at most once per FAIL_OPEN_EVERY_S per pool across every wake and
    sweep (a timestamp in the state Dict), unless paused or broken."""
    spawns = _spawns(deps)
    out: dict[str, tuple[bool, str]] = {}
    paused = deps.breaker.is_paused()
    repo = None
    counts: dict[str, int] | None = None
    over: str | None = None
    try:
        repo = deps.repo_factory()
        if paused:
            _fail_waiting(repo, SERVICE_PAUSED, source, "jobs_failed_paused")
            return {name: (False, "paused") for name in spawns}
        counts = repo.runnable_by_pool()
        over = deps.settings.over_budget(repo.spent_today(), repo.spent_month())
        if over is not None:
            _fail_waiting(repo, BUDGET_EXHAUSTED, source, "jobs_failed_budget", budget=over)
    except Exception as exc:  # noqa: BLE001 - fail open (throttled), unless the gate is already known to be closed
        emit("spawn_check_db_error", level="warning", source=source, error=type(exc).__name__)
        if paused:
            return {name: (False, "paused") for name in spawns}
        if over is None:
            counts = None
    finally:
        if repo is not None:
            try:
                repo.close()
            except Exception:  # noqa: BLE001
                pass
    for name, spawn in spawns.items():
        is_open, _why = deps.breaker.for_pool(name).is_open()
        if counts is None:
            if is_open:
                out[name] = (False, "breaker_open")
            elif not deps.breaker.fail_open_allowed(name, FAIL_OPEN_EVERY_S):
                out[name] = (False, "db_error_throttled")
            else:
                out[name] = _spawn(spawn, name, source, "db_error_spawned")
            continue
        decision = decide_spawn(counts.get(name, 0), is_open, over is not None)
        out[name] = _spawn(spawn, name, source, decision.reason) if decision.spawn else (False, decision.reason)
    return out


def _fail_waiting(repo: Any, why: tuple[str, str, str], source: str, event: str, **fields: Any) -> None:
    """Fail the waiting jobs for a closed gate; an error here is logged and never re-opens the gate."""
    try:
        failed = repo.fail_waiting(why, ALL_TYPES)
    except Exception as exc:  # noqa: BLE001
        emit("fail_waiting_error", level="warning", source=source, error=type(exc).__name__)
        return
    if failed:
        emit(event, level="warning", source=source, count=len(failed), **fields)


def _spawn(spawn: Callable[[], Any], pool: str, source: str, reason: str) -> tuple[bool, str]:
    try:
        spawn()
    except Exception as exc:  # noqa: BLE001
        emit("spawn_failed", level="error", source=source, pool=pool, error=type(exc).__name__)
        return False, "spawn_failed"
    emit("worker_spawned", source=source, pool=pool, reason=reason)
    return True, reason


def handle_wake(auth_header: str | None, deps: WakeDeps) -> tuple[int, dict[str, Any]]:
    try:
        expected = deps.settings.wake_token
        if not expected:
            return 503, {"error": "not_configured"}
        if not token_ok(auth_header, expected):
            emit("wake_unauthorized", level="error", hasHeader=bool(auth_header))
            return 401, {"error": "unauthorized"}
        pools = check_and_spawn(deps, "wake")
        spawned = any(ok for ok, _ in pools.values())
        reason = pools.get("gpu", next(iter(pools.values()), (False, "no_pools")))[1]
        emit("wake", spawned=spawned, reason=reason, pools={k: v[1] for k, v in pools.items()})
        if getattr(deps, "spawn_train", None) is not None:
            t_spawned, t_reason = check_and_spawn_train(deps, "wake")
            emit("wake_train", spawned=t_spawned, reason=t_reason)
        return 202, {"spawned": spawned, "reason": reason, "pools": {k: v[1] for k, v in pools.items()}}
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


def default_deps(state: Any, spawn: Mapping[str, Callable[[], Any]],
                 spawn_train: Callable[[], Any] | None = None) -> WakeDeps:
    """The real deps inside the Modal container: settings from the Secret, light DB connections."""
    from clipcart_worker.cloud.queue_sql import QueueOps, connect_light
    from clipcart_worker.cloud.train_sql import connect_train_queue

    settings = CloudSettings.from_environ()
    settings.check_stage()  # a Secret of the wrong stage never touches a database

    def repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return QueueOps(connect_light(settings.database_url), email_like=settings.claim_email_like or None)

    def train_repo_factory() -> Any:
        settings.require("DATABASE_URL")
        return connect_train_queue(settings.database_url, email_like=settings.claim_email_like or None)

    return WakeDeps(settings=settings, repo_factory=repo_factory, breaker=Breaker(state), spawn=spawn,
                    spawn_train=spawn_train, train_repo_factory=train_repo_factory if spawn_train else None)
