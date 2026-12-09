"""The real Backend: calls a class in the deployed Modal app `clipcart-real-models`.

The only module that imports `modal`, and only inside methods, so `clipcart_core` never needs it unless a
real-model engine is chosen. Every Modal exception is translated into the small set of signals that
`calls.run_remote` understands (StillRunning / RemoteTimedOut / RemoteUnavailable).
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from clipcart_core.remote.calls import APP_NAME, PROGRESS_DICT, RemoteTimedOut, RemoteUnavailable, StillRunning


def _modal() -> Any:
    try:
        import modal
    except ImportError:
        raise RemoteUnavailable("modal_missing") from None
    return modal


def _environment() -> str | None:
    """Inside the cloud worker (CLIPCART_MODAL_ENV baked in at deploy) the real-models app of the SAME Modal
    environment; elsewhere the profile's default environment."""
    import os

    return os.environ.get("CLIPCART_MODAL_ENV") or None


class ModalBackend:
    """One remote class (e.g. "LtxVideo") of the deployed app. Instances are cheap; lookups are lazy."""

    def __init__(self, cls_name: str, app_name: str = APP_NAME) -> None:
        self.cls_name = cls_name
        self.app_name = app_name
        self._obj: Any = None
        self._dict: Any = None
        self.last_error: str | None = None  # the type name of the last Modal exception (diagnostics only)

    # -------------------------------------------------------------- lookups
    def _translate(self, exc: BaseException) -> RemoteUnavailable:
        self.last_error = type(exc).__name__
        modal = _modal()
        exc_mod = modal.exception
        if isinstance(exc, exc_mod.NotFoundError):
            return RemoteUnavailable("modal_app_missing")
        if isinstance(exc, exc_mod.AuthError):
            return RemoteUnavailable("modal_auth")
        if isinstance(exc, exc_mod.ResourceExhaustedError):
            return RemoteUnavailable("modal_limit")
        if isinstance(exc, exc_mod.RemoteError):  # container crash, OOM-killed, image build failure
            return RemoteUnavailable("remote_crashed")
        return RemoteUnavailable("modal_unreachable")

    def _instance(self) -> Any:
        if self._obj is None:
            modal = _modal()
            try:
                cls = modal.Cls.from_name(self.app_name, self.cls_name, environment_name=_environment())
                cls.hydrate()
                self._obj = cls()
            except (_modal().exception.Error, OSError) as exc:
                raise self._translate(exc) from None
        return self._obj

    def _progress_dict(self) -> Any:
        if self._dict is None:
            self._dict = _modal().Dict.from_name(PROGRESS_DICT, environment_name=_environment(), create_if_missing=True)
        return self._dict

    # -------------------------------------------------------------- Backend
    def check(self) -> None:
        self._instance()

    def spawn(self, method: str, kwargs: Mapping[str, Any]) -> Any:
        obj = self._instance()
        try:
            return getattr(obj, method).spawn(**dict(kwargs))
        except (_modal().exception.Error, OSError) as exc:
            raise self._translate(exc) from None

    def wait(self, handle: Any, timeout: float) -> Any:
        exc_mod = _modal().exception
        try:
            return handle.get(timeout=timeout)
        except exc_mod.FunctionTimeoutError:  # a subclass of modal's TimeoutError: check it first
            raise RemoteTimedOut() from None
        except exc_mod.OutputExpiredError:
            raise RemoteUnavailable("output_expired") from None
        except (exc_mod.TimeoutError, TimeoutError):  # builtin TimeoutError (an OSError) too: a slow poll
            raise StillRunning() from None
        except exc_mod.InputCancellation:  # BaseException: the call was cancelled elsewhere
            raise RemoteUnavailable("remote_cancelled") from None
        except (exc_mod.Error, OSError) as exc:
            raise self._translate(exc) from None
        except Exception as exc:  # noqa: BLE001 - a remote exception re-raised locally (remote code never raises)
            self.last_error = type(exc).__name__
            raise RemoteUnavailable("remote_raised") from None

    def cancel(self, handle: Any) -> None:
        handle.cancel(terminate_containers=True)

    def progress(self, token: str) -> Mapping[str, Any] | None:
        return self._progress_dict().get(token)

    def forget(self, token: str) -> None:
        self._progress_dict().pop(token, None)
