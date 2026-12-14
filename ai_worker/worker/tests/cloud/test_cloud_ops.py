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


class FakeApi:
    def __init__(self) -> None:
        self.store: dict[tuple[str, str], object] = {}
        self.sweeps: list[str] = []
        self.secrets: dict[str, dict[str, str]] = {}

    def dict_get(self, env, key):
        return self.store.get((env, key))

    def dict_put(self, env, key, value):
        self.store[(env, key)] = value

    def spawn_sweep(self, env):
        self.sweeps.append(env)

    def wake_url(self, env):
        return f"https://ws-{env}--clipcart-wake.modal.run"

    def replace_secret(self, env, values):
        self.secrets[env] = dict(values)


def run(argv, runner=None, api=None):
    out = io.StringIO()
    r = runner or FakeRunner()
    code = ops.main(argv, runner=r, out=out, api=api or FakeApi())
    return code, out.getvalue(), r


@pytest.fixture(autouse=True)
def _wake_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "lad"))


def test_deploy_with_gate_closed_exits_14_and_never_runs():
    assert not gate.paid_gate_open()
    for argv in (["deploy", "--env", "dev"], ["deploy", "--env", "dev", "--confirm"]):
        code, out, r = run(argv)
        assert code == ops.EXIT_GATE_CLOSED == 14 and r.calls == []
        assert "Gate G is closed" in out and "worst single call" in out  # cost lines first


def test_deploy_needs_an_environment():
    with pytest.raises(SystemExit) as ei:
        ops.main(["deploy", "--confirm"], runner=FakeRunner(), out=io.StringIO(), api=FakeApi())
    assert ei.value.code == 2


def test_deploy_without_confirm_does_not_run(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    code, out, r = run(["deploy", "--env", "dev"])
    assert code == ops.EXIT_USAGE and r.calls == [] and "--confirm" in out


def test_prod_needs_i_mean_prod(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    for cmd in (["deploy", "--confirm"], ["stop"], ["pause"], ["resume"], ["status"], ["secret"]):
        code, out, r = run([*cmd, "--env", "main"])
        assert code == ops.EXIT_USAGE and r.calls == [] and "--i-mean-prod" in out, cmd


def test_deploy_with_gate_open_and_confirm_runs_the_exact_argv(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    monkeypatch.setenv("DATABASE_URL", "postgresql:///secret-db-marker")
    monkeypatch.setenv("MODAL_WAKE_TOKEN", "secret-token-marker-0123456789abcdef")
    code, out, r = run(["deploy", "--env", "dev", "--confirm"], FakeRunner(returncode=0))
    assert code == 0 and len(r.calls) == 2
    rm_argv, rm_kwargs = r.calls[1]
    assert rm_argv[:6] == [sys.executable, "-m", "modal", "deploy", "--env", "dev"] and rm_argv[6].endswith("rm_app.py")
    assert rm_kwargs["env"]["CLIPCART_REAL_MODELS"] == "1" and rm_kwargs["env"]["CLIPCART_MODAL_ENV"] == "dev"
    assert run(["deploy", "--env", "dev", "--confirm", "--no-real-models"])[2].calls.__len__() == 1
    argv, kwargs = r.calls[0]
    assert argv == [sys.executable, "-m", "modal", "deploy", "--env", "dev", "-m", "clipcart_worker.cloud_app"]
    assert kwargs["cwd"] == str(c.PYTHON_DIR) and kwargs["check"] is False
    assert kwargs["env"]["CLIPCART_MODAL_ENV"] == "dev" and kwargs["env"]["CLIPCART_WAKE_PROXY_AUTH"] == "0"
    assert "secret-db-marker" not in out and "secret-token-marker" not in out
    assert out.index("worst single call") < out.index("deploying:")
    assert "wake URL: https://ws-dev--clipcart-wake.modal.run" in out
    assert "MODAL_WAKE_URL=https://ws-dev--clipcart-wake.modal.run" in ops.wake_file("dev").read_text()


def test_prod_deploy_turns_proxy_auth_on_by_default(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    code, _out, r = run(["deploy", "--env", "main", "--i-mean-prod", "--confirm"])
    assert code == 0 and r.calls[0][1]["env"]["CLIPCART_WAKE_PROXY_AUTH"] == "1"
    assert r.calls[0][0][4:6] == ["--env", "main"]


def test_deploy_propagates_the_runner_exit_code(monkeypatch):
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    assert run(["deploy", "--env", "dev", "--confirm"], FakeRunner(returncode=7))[0] == 7


def test_stop_is_not_gated_and_dry_run_never_runs():
    assert not gate.paid_gate_open()
    code, _out, r = run(["stop", "--env", "dev"])
    assert code == 0 and r.calls[0][0] == [sys.executable, "-m", "modal", "app", "stop", "--yes", "--env", "dev",
                                           c.APP_NAME]
    assert r.calls[1][0][-1] == "clipcart-real-models"
    code, out, r = run(["stop", "--env", "dev", "--dry-run"])
    assert code == 0 and r.calls == [] and "dry run:" in out and "app stop --yes --env dev clipcart-worker" in out


def test_pause_and_resume_flip_the_switch_and_start_a_sweep():
    api = FakeApi()
    code, out, _r = run(["pause", "--env", "dev"], api=api)
    assert code == 0 and api.store[("dev", "paused")]["paused"] is True and api.sweeps == ["dev"]
    code, out, _r = run(["status", "--env", "dev"], api=api)
    assert "kill switch: ON" in out and "breaker gpu: closed" in out and "wake URL: https://" in out
    run(["resume", "--env", "dev"], api=api)
    assert api.store[("dev", "paused")]["paused"] is False and api.sweeps == ["dev", "dev"]


def test_secret_takes_only_the_needed_keys_and_prints_names_only(tmp_path):
    env_file = tmp_path / "e.env"
    env_file.write_text("DATABASE_URL=postgresql://db-value-marker\nDATABASE_URL_PROD=postgresql://prod-marker\n"
                        "S3_ENDPOINT=https://s3-marker\nS3_REGION=auto\nS3_ACCESS_KEY_ID=ak-marker\n"
                        "S3_SECRET_ACCESS_KEY=sk-marker\nS3_BUCKET=b-marker\nBETTER_AUTH_SECRET=auth-marker\n")
    api = FakeApi()
    code, out, r = run(["secret", "--env", "dev", "--env-file", str(env_file)], api=api)
    assert code == 0 and r.calls == []
    sec = api.secrets["dev"]
    assert "DATABASE_URL_PROD" not in sec and "BETTER_AUTH_SECRET" not in sec
    assert sec["DATABASE_URL"] == "postgresql://db-value-marker" and sec["CLIPCART_ENV"] == "dev"
    assert sec["DAILY_BUDGET_USD"] == "1.50" and sec["MONTHLY_BUDGET_USD"] == "10"
    assert len(sec["MODAL_WAKE_TOKEN"]) >= 32
    for marker in ("marker", sec["MODAL_WAKE_TOKEN"]):
        assert marker not in out
    # the token is kept for the web app, and reused next time
    assert sec["MODAL_WAKE_TOKEN"] in ops.wake_file("dev").read_text()
    run(["secret", "--env", "dev", "--env-file", str(env_file)], api=api)
    assert api.secrets["dev"]["MODAL_WAKE_TOKEN"] == sec["MODAL_WAKE_TOKEN"]


def test_secret_for_prod_needs_an_explicit_env_file():
    code, out, _r = run(["secret", "--env", "main", "--i-mean-prod"])
    assert code == ops.EXIT_USAGE and "--env-file" in out


def test_weights_is_gated(monkeypatch):
    code, _out, r = run(["weights", "--confirm"])
    assert code == 14 and r.calls == []
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    code, _out, r = run(["weights", "--confirm"])
    assert code == 0 and r.calls[0][0][-3:] == ["--env", "main", c.VOLUME_NAME]
    assert r.calls[1][0][-1] == "clipcart_worker.cloud_app::fetch_weights"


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
    proc = subprocess.run([sys.executable, "-m", "clipcart_worker.cloud.ops", "deploy", "--env", "dev", "--confirm"],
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
