"""Guard for .github/workflows/ci.yml: later edits must not quietly weaken CI (offline, no network)."""

from __future__ import annotations

import re

import yaml

import clihelp

WORKFLOW = clihelp.PYTHON_DIR.parent / ".github" / "workflows" / "ci.yml"
TEXT = WORKFLOW.read_text(encoding="utf-8")
WF = yaml.safe_load(TEXT)
JOBS = WF["jobs"]
STEPS = [s for job in JOBS.values() for s in job.get("steps", [])]
PIN = re.compile(r"^[\w.-]+/[\w./-]+@[0-9a-f]{40}$")


def test_triggers_cover_prs_and_pushes():
    on = WF.get("on", WF.get(True))  # PyYAML (YAML 1.1) reads the bare key `on` as boolean True
    assert "dev" in on["pull_request"]["branches"]
    assert {"dev", "main"} <= set(on["push"]["branches"])
    assert "pull_request_target" not in TEXT


def test_no_secrets_and_read_only_token():
    assert "secrets." not in TEXT
    assert WF["permissions"] == {"contents": "read"}


def test_every_action_is_pinned_to_a_full_commit_sha():
    uses = [s["uses"] for s in STEPS if "uses" in s]
    assert uses and all(PIN.match(u) for u in uses), [u for u in uses if not PIN.match(u)]


def test_every_job_has_a_timeout():
    assert all("timeout-minutes" in j for j in JOBS.values())


def test_ci_ok_gates_every_other_job():
    gate = JOBS["ci-ok"]
    assert "always()" in str(gate["if"])
    assert set(gate["needs"]) == set(JOBS) - {"ci-ok"}


def test_web_checks_run_only_after_a_good_install():
    steps = JOBS["web"]["steps"]
    names = [s.get("name", "") for s in steps]
    install = next(i for i, s in enumerate(steps) if s.get("id") == "install")
    for check in ("Lint", "Typecheck", "Build"):
        i = next(i for i, n in enumerate(names) if n.startswith(check))
        assert i > install, f"{check} must come after Install"
        assert "steps.install.outcome == 'success'" in str(steps[i].get("if", "")), f"{check} must need a good install"


def test_python_runs_on_windows_with_pinned_uv_and_ci_settings():
    py = JOBS["python"]
    assert py["runs-on"].startswith("windows-"), "a Linux runner pulls the CUDA torch build (several GB)"
    assert py["env"]["PYTHONUTF8"] == "1" and py["env"]["PYTHONIOENCODING"] == "utf-8"
    assert float(py["env"]["CLIPCART_TIMEOUT_SCALE"]) >= 2, "marker timeouts win over --timeout: stretch them on CI"
    uv = next(s for s in py["steps"] if s.get("uses", "").startswith("astral-sh/setup-uv@"))
    assert uv["with"]["version"] == "0.13.5", "test_packaging compares `uv export` output: match the owner's uv"
    runs = [s["run"] for s in py["steps"] if "pytest" in s.get("run", "")]
    assert len(runs) == 2 and all("--timeout=180" in r for r in runs)
    assert not any("uv run" in s.get("run", "") for s in py["steps"] if s.get("working-directory") == "python/local_gpu")
