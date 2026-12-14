"""ModalBackend translates every Modal exception into the loop's three signals. Uses modal's real
exception classes with fake handles: no network, no Modal account."""

from __future__ import annotations

from typing import Any

import pytest

modal = pytest.importorskip("modal")

from clipcart_core.remote import calls  # noqa: E402
from clipcart_core.remote.modal_backend import ModalBackend  # noqa: E402

exc = modal.exception


class Handle:
    def __init__(self, raises: BaseException | None = None, value: Any = None) -> None:
        self.raises = raises
        self.value = value
        self.cancel_kwargs: dict | None = None

    def get(self, timeout: float | None = None) -> Any:
        if self.raises is not None:
            raise self.raises
        return self.value

    def cancel(self, **kw: Any) -> None:
        self.cancel_kwargs = kw


@pytest.mark.parametrize(("raised", "signal", "reason"), [
    (exc.TimeoutError(), calls.StillRunning, None),
    (TimeoutError(), calls.StillRunning, None),  # builtin, an OSError subclass: must not read as unreachable
    (exc.FunctionTimeoutError("t"), calls.RemoteTimedOut, None),
    (exc.OutputExpiredError(), calls.RemoteUnavailable, "output_expired"),
    (exc.RemoteError("crash"), calls.RemoteUnavailable, "remote_crashed"),
    (exc.ConnectionError("net"), calls.RemoteUnavailable, "modal_unreachable"),
    (exc.InputCancellation(), calls.RemoteUnavailable, "remote_cancelled"),
    (OSError("socket"), calls.RemoteUnavailable, "modal_unreachable"),
    (ValueError("remote user error"), calls.RemoteUnavailable, "remote_raised"),
])
def test_wait_translation(raised: BaseException, signal: type, reason: str | None) -> None:
    with pytest.raises(signal) as ei:
        ModalBackend("LtxVideo").wait(Handle(raised), 0.1)
    if reason is not None:
        assert ei.value.reason == reason


def test_wait_returns_value_and_cancel_terminates_containers() -> None:
    h = Handle(value={"ok": True})
    b = ModalBackend("LtxVideo")
    assert b.wait(h, 0.1) == {"ok": True}
    b.cancel(h)
    assert h.cancel_kwargs == {"terminate_containers": True}


@pytest.mark.parametrize(("raised", "reason"), [
    (exc.NotFoundError("no app"), "modal_app_missing"),
    (exc.AuthError("token"), "modal_auth"),
    (exc.ConnectionError("net"), "modal_unreachable"),
])
def test_lookup_translation(monkeypatch: pytest.MonkeyPatch, raised: Exception, reason: str) -> None:
    class Cls:
        @staticmethod
        def from_name(app: str, name: str, environment_name: str | None = None) -> Any:
            assert (app, name) == (calls.APP_NAME, "LtxVideo")
            raise raised

    monkeypatch.setattr(modal, "Cls", Cls)
    with pytest.raises(calls.RemoteUnavailable) as ei:
        ModalBackend("LtxVideo").check()
    assert ei.value.reason == reason


def test_modal_missing_is_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    import builtins

    real = builtins.__import__

    def fake_import(name: str, *a: Any, **k: Any) -> Any:
        if name == "modal":
            raise ImportError("no modal")
        return real(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    with pytest.raises(calls.RemoteUnavailable) as ei:
        ModalBackend("LtxVideo").check()
    assert ei.value.reason == "modal_missing"


def test_app_constants_match_the_modal_app_file() -> None:
    """ai_worker/real_models/rm_app.py duplicates the names (it imports only modal); keep them equal."""
    import ast
    from pathlib import Path

    src = Path(__file__).resolve().parents[2] / "real_models" / "rm_app.py"
    tree = ast.parse(src.read_text(encoding="utf-8"))
    consts = {t.id: n.value.value for n in tree.body if isinstance(n, ast.Assign)
              for t in n.targets if isinstance(t, ast.Name) and isinstance(n.value, ast.Constant)}
    assert consts["APP_NAME"] == calls.APP_NAME
    assert consts["PROGRESS_DICT"] == calls.PROGRESS_DICT
    assert consts["OPT_IN_ENV"] == calls.OPT_IN_ENV
    classes = {n.name for n in tree.body if isinstance(n, ast.ClassDef)}
    from clipcart_core.video.ltx_modal import CLS_NAME

    assert CLS_NAME in classes


def test_inside_the_cloud_worker_the_lookup_uses_its_own_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """cloud-first: run_media (CLIPCART_MODAL_ENV baked in at deploy) calls the real-models app of ITS environment."""
    seen: dict[str, Any] = {}

    class Cls:
        @staticmethod
        def from_name(app: str, name: str, environment_name: str | None = None) -> Any:
            seen["env"] = environment_name
            raise modal.exception.NotFoundError("x")

    monkeypatch.setattr(modal, "Cls", Cls)
    monkeypatch.setenv("CLIPCART_MODAL_ENV", "dev")
    with pytest.raises(calls.RemoteUnavailable):
        ModalBackend("LtxVideo").check()
    assert seen["env"] == "dev"
    monkeypatch.delenv("CLIPCART_MODAL_ENV")
    with pytest.raises(calls.RemoteUnavailable):
        ModalBackend("LtxVideo").check()
    assert seen["env"] is None
