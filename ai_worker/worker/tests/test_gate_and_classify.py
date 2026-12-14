"""Gate G layers (a)-(c) and client classification. No test calls Modal: modal is imported only to
use its exception classes, and the import-time gate is exercised with the gate CLOSED."""

from __future__ import annotations

import ast
import sys
from pathlib import Path

import pytest

import netguard
from clipcart_worker import cli, gate

MODAL_APP = Path(__file__).resolve().parents[1] / "src" / "clipcart_worker" / "modal_app.py"


def _forget_modal_app(monkeypatch):
    monkeypatch.delitem(sys.modules, "clipcart_worker.modal_app", raising=False)


def test_gate_requires_exactly_1(monkeypatch):
    assert not gate.paid_gate_open()
    for value in ("0", "true", "yes", " 1", "1 ", "", "TRUE"):
        monkeypatch.setattr(gate.os, "environ", {gate.ENV_VAR: value})
        assert not gate.paid_gate_open(), value


def test_import_time_gate_blocks_modal_app_without_socket_use(monkeypatch):
    """Layer (b): importing modal_app on a laptop with the gate closed raises before any Modal call
    (this is what makes `modal run|deploy|serve` of the file fail in Phase A)."""
    _forget_modal_app(monkeypatch)
    netguard.attempts.clear()
    with pytest.raises(gate.PaidGateClosed, match="CLIPCART_ALLOW_PAID"):
        import clipcart_worker.modal_app  # noqa: F401
    assert netguard.attempts == []
    assert "clipcart_worker.modal_app" not in sys.modules


def _cls_kwargs() -> dict[str, ast.expr]:
    tree = ast.parse(MODAL_APP.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef) and node.name == "Generator":
            for dec in node.decorator_list:
                if isinstance(dec, ast.Call) and ast.unparse(dec.func) == "app.cls":
                    return {k.arg: k.value for k in dec.keywords}
    raise AssertionError("Generator @app.cls not found")


def test_modal_app_static_guards():
    src = MODAL_APP.read_text(encoding="utf-8")
    kw = {k: ast.unparse(v) for k, v in _cls_kwargs().items()}
    assert kw["gpu"] == "cfg.GPU" and kw["memory"] == "cfg.MEMORY_MIB"
    assert kw["cpu"] == "(cfg.CPU_REQUEST, cfg.CPU_LIMIT)"
    assert kw["block_network"] == "True" and kw["retries"] == "cfg.RETRIES"
    assert kw["max_containers"] == "cfg.MAX_CONTAINERS" and kw["startup_timeout"] == "cfg.STARTUP_TIMEOUT_S"
    assert "secrets" not in kw  # M0 attaches no Secret
    # Layer (c): only setup-weights creates the Volume.
    assert "create_if_missing=False" in src and "create_if_missing=True" not in src
    # The gate is the first statement after the imports.
    tree = ast.parse(src)
    first_if = next(n for n in tree.body if isinstance(n, ast.If))
    assert "modal.is_local()" in ast.unparse(first_if.test) and "paid_gate_open" in ast.unparse(first_if.test)
    assert "min_containers" not in src and ".deploy(" not in src


def test_only_setup_weights_creates_volume():
    src = (Path(cli.__file__)).read_text(encoding="utf-8")
    assert src.count("create_if_missing=True") == 1
    idx = src.index("create_if_missing=True")
    enclosing = src[:idx].rsplit("\ndef ", 1)[1].split("(", 1)[0]
    assert enclosing == "cmd_setup_weights"


# ------------------------------------------------------------------ classification (modal imported lazily HERE only)
@pytest.fixture
def mx():
    import modal.exception as mx

    return mx


def _cls(exc, submitted=True):
    out = cli.classify_client_exception(exc, submitted)
    return out if isinstance(out, cli.Canceled) else (out.code.value, out.reason, cli.exit_for(out.code, out.reason))


def test_classification_order(mx):
    assert isinstance(_cls(KeyboardInterrupt()), cli.Canceled)
    assert _cls(mx.FunctionTimeoutError("t")) == ("TIMEOUT", "platform_timeout", 22)
    assert _cls(mx.OutputExpiredError("t")) == ("WORKER_CRASHED", "container_lost", 24)
    assert _cls(TimeoutError("t")) == ("TIMEOUT", "client_deadline", 23)
    assert _cls(mx.AuthError("a"), submitted=False) == ("INTERNAL", "modal_auth", 36)
    assert _cls(mx.AuthError("a"), submitted=True) == ("INTERNAL", "modal_auth", 36)
    assert _cls(mx.ConnectionError("c"), submitted=False) == ("INTERNAL", "modal_unreachable", 37)
    assert _cls(OSError("c"), submitted=False) == ("INTERNAL", "modal_unreachable", 37)
    assert _cls(ConnectionRefusedError("c"), submitted=False) == ("INTERNAL", "modal_unreachable", 37)
    assert _cls(mx.DeserializationError("d")) == ("INTERNAL", "bad_remote_result", 35)
    for exc in (mx.RemoteError("r"), mx.FunctionCallError("f"), mx.ExecutionError("e")):
        assert _cls(exc, submitted=True) == ("WORKER_CRASHED", "container_lost", 24)
    assert _cls(mx.RemoteError("r"), submitted=False) == ("INTERNAL", "modal_error", 38)
    assert _cls(mx.ConnectionError("c"), submitted=True) == ("INTERNAL", "modal_error", 38)
    assert _cls(mx.Error("budget")) == ("INTERNAL", "modal_error", 38)
    assert _cls(mx.NotFoundError("n")) == ("INTERNAL", "modal_error", 38)
    assert _cls(ValueError("v")) == ("INTERNAL", "unexpected_local", 40)
    assert _cls(OSError("after submit"), submitted=True) == ("INTERNAL", "unexpected_local", 40)
    assert _cls(gate.PaidGateClosed("closed")) == ("GENERATION_DISABLED", "paid_gate_closed", 14)


def test_modal_timeouts_are_not_builtin_timeouts(mx):
    assert not issubclass(mx.FunctionTimeoutError, TimeoutError)
    assert not issubclass(mx.OutputExpiredError, TimeoutError)
    assert issubclass(mx.FunctionTimeoutError, mx.TimeoutError)


class FakeCall:
    def __init__(self, behaviour):
        self.behaviour = behaviour
        self.cancels: list[dict] = []
        self.get_timeouts: list[float] = []

    def get(self, timeout=None):
        self.get_timeouts.append(timeout)
        b = self.behaviour
        if isinstance(b, BaseException):
            raise b
        return b

    def cancel(self, terminate_containers=False):
        self.cancels.append({"terminate_containers": terminate_containers})


def test_wait_for_result_success():
    call = FakeCall({"ok": 1})
    assert cli.wait_for_result(call, 660) == {"ok": 1}
    assert call.get_timeouts == [660] and call.cancels == []


def test_hang_hits_client_deadline_and_cancels():
    call = FakeCall(TimeoutError())  # what FunctionCall.get(timeout) raises when nothing came back
    with pytest.raises(TimeoutError) as ei:
        cli.wait_for_result(call, 660)
    assert call.cancels == [{"terminate_containers": True}]
    assert _cls(ei.value) == ("TIMEOUT", "client_deadline", 23)


def test_ctrl_c_cancels_and_is_41():
    call = FakeCall(KeyboardInterrupt())
    with pytest.raises(KeyboardInterrupt):
        cli.wait_for_result(call, 660)
    assert call.cancels == [{"terminate_containers": True}]


def test_remote_timeout_does_not_cancel(mx):
    for exc in (mx.FunctionTimeoutError("t"), mx.OutputExpiredError("o"), mx.RemoteError("r"), mx.AuthError("a")):
        call = FakeCall(exc)
        with pytest.raises(type(exc)):
            cli.wait_for_result(call, 5)
        assert call.cancels == []


def test_cancel_failure_still_reports_the_deadline():
    class BadCancel(FakeCall):
        def cancel(self, terminate_containers=False):
            raise RuntimeError("cancel failed")

    with pytest.raises(TimeoutError):
        cli.wait_for_result(BadCancel(TimeoutError()), 1)


def test_modal_session_classifies(mx):
    class Gen:
        class generate:  # noqa: N801 - mimics modal's method object
            behaviour = None

            @classmethod
            def spawn(cls, *a):
                if isinstance(cls.behaviour, BaseException) and getattr(cls, "at_spawn", False):
                    raise cls.behaviour
                return FakeCall(cls.behaviour)

    s = cli._ModalSession(Gen())
    Gen.generate.behaviour, Gen.generate.at_spawn = mx.ConnectionError("down"), True
    with pytest.raises(Exception) as ei:
        s.generate({}, b"", "req_1", 5)
    assert (ei.value.code.value, ei.value.reason) == ("INTERNAL", "modal_unreachable")
    Gen.generate.at_spawn = False
    Gen.generate.behaviour = mx.RemoteError("crash")
    with pytest.raises(Exception) as ei:
        s.generate({}, b"", "req_1", 5)
    assert ei.value.reason == "container_lost"
    Gen.generate.behaviour = KeyboardInterrupt()
    with pytest.raises(KeyboardInterrupt):
        s.generate({}, b"", "req_1", 5)
