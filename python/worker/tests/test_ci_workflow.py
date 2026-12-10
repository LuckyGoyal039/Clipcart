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


# ---- .github/workflows/e2e.yml: the only workflow that may hold secrets (DEV only, environment e2e-dev) ----

E2E_FILE = WORKFLOW.parent / "e2e.yml"
E2E_TEXT = E2E_FILE.read_text(encoding="utf-8")
E2E = yaml.safe_load(E2E_TEXT)
E2E_JOBS = E2E["jobs"]
E2E_STEPS = [s for job in E2E_JOBS.values() for s in job.get("steps", [])]
FORK_GUARD = "github.event.pull_request.head.repo.full_name == github.repository"


def test_ci_yml_uses_no_environment():
    assert "environment" not in TEXT, "secrets belong in e2e.yml (environment e2e-dev), never in ci.yml"


def test_e2e_triggers_and_read_only_token():
    on = E2E.get("on", E2E.get(True))
    assert {"dev", "main"} <= set(on["pull_request"]["branches"])
    assert "dev" in on["push"]["branches"]
    assert "pull_request_target" not in E2E_TEXT
    assert E2E["permissions"] == {"contents": "read"}
    assert "pull_request.number || github.ref" in E2E["concurrency"]["group"]


def test_e2e_every_job_skips_forks_uses_e2e_dev_and_has_a_timeout():
    for name, job in E2E_JOBS.items():
        assert FORK_GUARD in str(job["if"]), name
        assert job["environment"] == "e2e-dev", name
        assert "timeout-minutes" in job, name


def test_e2e_secrets_only_in_step_env_and_dev_only():
    names = re.findall(r"(?:secrets|vars)\.(\w+)", E2E_TEXT)
    assert names and not [n for n in names if "PROD" in n.upper()], "prod values never go to GitHub"
    assert "secrets." not in str(E2E.get("env", {}))
    for job in E2E_JOBS.values():
        assert "secrets." not in str(job.get("env", {})), "secrets go on the steps that need them, not the job"
    for step in E2E_STEPS:
        if "secrets." in str(step.get("env", {})):
            assert "pnpm install" not in step.get("run", "") and "build" not in step.get("run", "")
        assert "secrets." not in str(step.get("run", "")) and "secrets." not in str(step.get("with", {}))


def test_e2e_every_action_is_pinned_to_a_full_commit_sha():
    uses = [s["uses"] for s in E2E_STEPS if "uses" in s]
    assert uses and all(PIN.match(u) for u in uses), [u for u in uses if not PIN.match(u)]


def test_e2e_runs_no_gpu_or_worker_suites_and_uploads_no_traces():
    runs = " ".join(s.get("run", "") for s in E2E_STEPS if "playwright test" in s.get("run", ""))
    assert "--trace=off" in runs
    for project in ("full", "demo", "analysis", "analysis-once"):
        assert f"--project={project} " not in runs + " ", project
    assert "-c " not in runs, "the modal / google / qa-auth configs stay local"
    uploads = [s for s in E2E_STEPS if s.get("uses", "").startswith("actions/upload-artifact@")]
    assert uploads and all(s["with"]["path"] == "apps/web/playwright-report/" and s["with"]["retention-days"] <= 2 for s in uploads)
    assert all(s.get("if") == "failure()" for s in uploads)


def test_e2e_leaderboard_runs_one_at_a_time_everywhere():
    lb = E2E_JOBS["leaderboard"]
    assert lb["concurrency"] == {"group": "e2e-leaderboard", "cancel-in-progress": False}
    assert lb["env"]["CLIPCART_BENCH_CACHE_SECONDS"] == "0"


def test_e2e_sweep_only_removes_stale_users():
    sweep = [s["run"] for s in E2E_STEPS if "cleanup.ts" in s.get("run", "")]
    assert sweep and all("--older-than-hours 6" in r for r in sweep)


def test_e2e_runs_a_production_server_behind_the_client_ip_proxy():
    start = [s["run"] for s in E2E_STEPS if "next start" in s.get("run", "")]
    assert start and all("client-ip-proxy.mjs 3000 3001" in r and "next dev" not in r for r in start)
    assert (clihelp.PYTHON_DIR.parent / "scripts" / "ci" / "client-ip-proxy.mjs").is_file()


def test_e2e_every_test_job_has_its_own_run_id():
    for name in ("playwright", "leaderboard"):
        run_id = E2E_JOBS[name]["env"]["E2E_RUN_ID"]
        assert "github.run_id" in run_id and "github.run_attempt" in run_id, name
    assert "matrix.shard" in E2E_JOBS["playwright"]["env"]["E2E_RUN_ID"], "shards must not share a run id"
