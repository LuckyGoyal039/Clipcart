"""The shared remote-call loop for every Modal-backed plug-in (video, TTS, talking head).

TEST ONLY. Every remote call costs money, so it needs an explicit opt-in: CLIPCART_REAL_MODELS=1 in the
process environment. It is checked in each engine's check() AND again right before every call, so a
stray engine name can never spend anything by accident. It is unrelated to CLIPCART_ALLOW_PAID (the
cloud worker's gate), which this code never reads or sets.

The loop (`run_remote`):
- spawns the remote method with a random progress token;
- waits in short slices (`poll_s`), so the deadline and stop checks never stall;
- between slices reads the remote's last progress note and reports it through ctx.on_progress;
- on the local deadline or a stop request, cancels the remote call (so the GPU stops billing) and raises
  VideoTimeout / VideoStopped;
- a KeyboardInterrupt or any other exit while the call is still running also cancels it (finally).

Error mapping (the existing codes; Modal trouble is retryable):
- remote function timeout                -> TIMEOUT (retryable)
- Modal missing / app not deployed / auth / network / container crash -> ENGINE_UNAVAILABLE (retryable)
- remote said GPU_OUT_OF_MEMORY          -> GPU_OUT_OF_MEMORY (retryable)
- remote said TIMEOUT / ENGINE_UNAVAILABLE -> the same, retryable
- remote said anything else (bad input, model error) -> INTERNAL (final), unless the caller maps it.
Messages shown to users are fixed strings; the remote's free text is never shown or logged with a prompt.
"""

from __future__ import annotations

import os
import time
import uuid
from collections.abc import Callable, Mapping
from typing import Any, Final, Protocol

from clipcart_core.video.api import (
    EngineFailed,
    EngineUnavailable,
    GpuOutOfMemory,
    RunContext,
    VideoError,
    VideoStopped,
    VideoTimeout,
)

OPT_IN_ENV: Final[str] = "CLIPCART_REAL_MODELS"
APP_NAME: Final[str] = "clipcart-real-models"
PROGRESS_DICT: Final[str] = "clipcart-rm-progress"
POLL_S: Final[float] = 1.0


# ------------------------------------------------------------------ backend <-> loop signals
class StillRunning(Exception):
    """wait() timed out locally; the remote call is still running."""


class RemoteUnavailable(Exception):
    """Modal itself failed (not installed, app not deployed, auth, network, container crash)."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class RemoteTimedOut(Exception):
    """The remote function hit its own Modal `timeout`."""


class Backend(Protocol):
    def check(self) -> None: ...  # raises RemoteUnavailable

    def spawn(self, method: str, kwargs: Mapping[str, Any]) -> Any: ...  # a call handle

    def wait(self, handle: Any, timeout: float) -> Any: ...  # or StillRunning / RemoteTimedOut / RemoteUnavailable

    def cancel(self, handle: Any) -> None: ...

    def progress(self, token: str) -> Mapping[str, Any] | None: ...

    def forget(self, token: str) -> None: ...


# ------------------------------------------------------------------ opt-in guard
def real_models_enabled(environ: Mapping[str, str] | None = None) -> bool:
    env = os.environ if environ is None else environ
    return env.get(OPT_IN_ENV) == "1"


def require_opt_in(environ: Mapping[str, str] | None = None) -> None:
    if not real_models_enabled(environ):
        raise EngineUnavailable("real_models_disabled",
                                "Real-model engines are switched off on this worker. It will be retried.")


def unavailable(reason: str) -> EngineUnavailable:
    return EngineUnavailable(reason, "The cloud model is not reachable right now. It will be retried.")


# ------------------------------------------------------------------ result mapping
ErrorMap = Mapping[str, Callable[[str], VideoError]]

_BASE_ERRORS: dict[str, Callable[[str], VideoError]] = {
    "GPU_OUT_OF_MEMORY": lambda r: GpuOutOfMemory(r),
    "TIMEOUT": lambda r: VideoTimeout(r),
    "ENGINE_UNAVAILABLE": lambda r: unavailable(r),
}


def map_result(result: Any, errors: ErrorMap | None = None) -> dict[str, Any]:
    """A remote result dict -> itself when ok, else the matching VideoError (final INTERNAL by default)."""
    if not isinstance(result, dict):
        raise EngineFailed("bad_remote_result", "The cloud model returned nothing usable.")
    if result.get("ok") is True:
        return result
    code = str(result.get("code") or "INTERNAL")
    reason = str(result.get("reason") or "remote_failed")[:80]
    make = {**_BASE_ERRORS, **(errors or {})}.get(code)
    if make is not None:
        raise make(reason)
    raise EngineFailed(reason, "The cloud model could not make this.")


# ------------------------------------------------------------------ the loop
def run_remote(backend: Backend, method: str, kwargs: Mapping[str, Any], ctx: RunContext, *, cap_s: float,
               poll_s: float = POLL_S, errors: ErrorMap | None = None, clock: Callable[[], float] = time.monotonic,
               environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Run one remote method to completion under ctx's deadline and stop flag. See the module docstring."""
    require_opt_in(environ)
    limit = min(ctx.deadline.remaining(), cap_s)
    if limit <= 0:
        raise VideoTimeout()
    token = uuid.uuid4().hex
    started = clock()
    try:
        handle = backend.spawn(method, {**kwargs, "progress_token": token})
    except RemoteUnavailable as exc:
        raise unavailable(exc.reason) from None
    finished = False
    last_note: tuple[str, float] | None = None
    try:
        while True:
            try:
                result = backend.wait(handle, poll_s)
                finished = True
                break
            except StillRunning:
                pass
            except RemoteTimedOut:
                finished = True
                raise VideoTimeout("remote_timeout") from None
            except RemoteUnavailable as exc:
                finished = True  # the call is gone; nothing to cancel
                raise unavailable(exc.reason) from None
            note = _read_progress(backend, token)
            if note is not None and note != last_note:
                last_note = note
                ctx.on_progress(*note)
            stop = ctx.should_stop()
            if stop or ctx.deadline.expired() or clock() - started >= limit:
                _cancel(backend, handle)
                finished = True
                if stop:
                    raise VideoStopped()
                raise VideoTimeout()
    finally:
        if not finished:  # KeyboardInterrupt or an unexpected error: never leave the GPU running
            _cancel(backend, handle)
        _forget(backend, token)
    return map_result(result, errors)


def _read_progress(backend: Backend, token: str) -> tuple[str, float] | None:
    try:
        raw = backend.progress(token)
    except Exception:  # noqa: BLE001 - progress is best effort
        return None
    if not isinstance(raw, Mapping):
        return None
    stage = raw.get("stage")
    if stage not in ("loading_model", "rendering", "speaking"):
        return None
    try:
        p = float(raw.get("p", 0.0))
    except (TypeError, ValueError):
        return None
    return str(stage), max(0.0, min(1.0, p))


def _cancel(backend: Backend, handle: Any) -> None:
    try:
        backend.cancel(handle)
    except Exception:  # noqa: BLE001 - best effort; the remote timeout is the backstop
        pass


def _forget(backend: Backend, token: str) -> None:
    try:
        backend.forget(token)
    except Exception:  # noqa: BLE001
        pass
