"""T7: the operator CLI (deploy / stop / costs) with an injected runner. No subprocess reaches Modal:
the gate is never opened through the environment here (only `gate.paid_gate_open` is patched, and only
together with a fake runner)."""

from __future__ import annotations

import io
import subprocess
import sys

import pytest

from clipcart_worker import gate
from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs, ops
from clipcart_worker.cloud.constants import WORKER_PREFIX


class FakeRunner:
    def __init__(self, returncode: int = 0) -> None:
        self.calls: list[tuple[list[str], dict]] = []
        self.returncode = returncode

    def __call__(self, argv, **kwargs):
        self.calls.append((list(argv), kwargs))
        return subprocess.CompletedProcess(argv, self.returncode)


def run(argv, runner=None):
    out = io.StringIO()
    r = runner or FakeRunner()
    code = ops.main(argv, runner=r, out=out)
    return code, out.getvalue(), r


def test_deploy_with_gate_closed_exits_14_and_never_runs():
    assert not gate.paid_gate_open()
    for argv in (["deploy"], ["deploy", "--confirm"]):
        code, out, r = run(argv)
        assert code == ops.EXIT_GATE_CLOSED == 14 and r.calls == []
        assert "Gate G is closed" in out and "worst single call" in out  # cost lines first


def test_deploy_without_confirm_does_not_run(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    code, out, r = run(["deploy"])
    assert code == ops.EXIT_USAGE and r.calls == [] and "--confirm" in out


def test_deploy_with_gate_open_and_confirm_runs_the_exact_argv(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    monkeypatch.setenv("DATABASE_URL", "postgresql:///secret-db-marker")
    monkeypatch.setenv("MODAL_WAKE_TOKEN", "secret-token-marker-0123456789abcdef")
    code, out, r = run(["deploy", "--confirm"], FakeRunner(returncode=0))
    assert code == 0 and len(r.calls) == 1
    argv, kwargs = r.calls[0]
    assert argv == [sys.executable, "-m", "modal", "deploy", "-m", "clipcart_worker.cloud_app"]
    assert kwargs["cwd"] == str(c.PYTHON_DIR) and kwargs["check"] is False
    assert "secret-db-marker" not in out and "secret-token-marker" not in out
    assert out.index("worst single call") < out.index("deploying:")


def test_deploy_propagates_the_runner_exit_code(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    assert run(["deploy", "--confirm"], FakeRunner(returncode=7))[0] == 7


def test_stop_is_not_gated_and_dry_run_never_runs():
    assert not gate.paid_gate_open()
    code, _out, r = run(["stop"])
    assert code == 0 and r.calls[0][0] == [sys.executable, "-m", "modal", "app", "stop", "--yes", c.APP_NAME]
    code, out, r = run(["stop", "--dry-run"])
    assert code == 0 and r.calls == [] and "dry run:" in out and "app stop --yes clipcart-worker" in out


def test_costs_prints_the_numbers_from_costs_py():
    code, out, r = run(["costs"])
    assert code == 0 and r.calls == []
    for line in costs.lines():
        assert line in out
    from clipcart_core import pricing

    assert pricing.money(costs.worst_call_usd()) in out and pricing.money(costs.worst_budget_overshoot_usd()) in out


def test_unknown_command_is_usage_error():
    with pytest.raises(SystemExit) as ei:
        ops.main(["launch"], runner=FakeRunner(), out=io.StringIO())
    assert ei.value.code == 2


def test_worker_prefix_matches_the_laptop_ops_tool():
    from clipcart_local import ops as local_ops

    assert WORKER_PREFIX == local_ops.MODAL_PREFIX == "modal:"


def test_real_cli_deploy_in_a_guarded_subprocess_stops_at_the_gate(tmp_path):
    """End to end: `python -m clipcart_worker.cloud.ops deploy --confirm` with the gate closed exits 14 before any
    subprocess or network use (socket guard installed in the child)."""
    import clihelp

    env = clihelp.guarded_env(tmp_path)
    proc = subprocess.run([sys.executable, "-m", "clipcart_worker.cloud.ops", "deploy", "--confirm"],
                          capture_output=True, timeout=120, env=env, cwd=str(c.PYTHON_DIR))
    assert proc.returncode == 14, proc.stderr.decode(errors="replace")
    assert "CLIPCART-NETGUARD-BLOCKED" not in proc.stderr.decode(errors="replace")
    out = proc.stdout.decode()
    assert "Gate G is closed" in out and "deploying:" not in out


# --------------------------------------------------------------------------- M4 rollback
class FakeTrainQueue:
    def __init__(self) -> None:
        self.failed = 0
        self.closed = False

    def fail_queue(self):
        self.failed += 1
        return ["j1", "j2"]

    def close(self):
        self.closed = True


def test_fail_train_queue_needs_confirm_and_never_runs_a_subprocess():
    q = FakeTrainQueue()
    out = io.StringIO()
    r = FakeRunner()
    assert ops.main(["fail-train-queue"], runner=r, out=out, train_queue=lambda: q) == ops.EXIT_USAGE
    assert q.failed == 0
    assert ops.main(["fail-train-queue", "--confirm"], runner=r, out=out, train_queue=lambda: q) == ops.EXIT_OK
    assert q.failed == 1 and q.closed and r.calls == []
    assert "failed 2 waiting LoRA training(s)" in out.getvalue()
