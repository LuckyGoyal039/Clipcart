"""Guard for the GitHub workflows (ci.yml, e2e.yml, release.yml): later edits must not quietly weaken them (offline)."""

from __future__ import annotations

import json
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


# ---- .github/workflows/release.yml: build -> migrate (owner approves) -> promote; the only path to prod ----

REL_FILE = WORKFLOW.parent / "release.yml"
REL_TEXT = REL_FILE.read_text(encoding="utf-8")
REL = yaml.safe_load(REL_TEXT)
REL_JOBS = REL["jobs"]
VERCEL_SECRETS = {"VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"}


def _secret_names(node) -> set[str]:
    return set(re.findall(r"secrets\.(\w+)", str(node)))


def _runs(job: str) -> str:
    return "\n".join(s.get("run", "") for s in REL_JOBS[job]["steps"])


def test_release_triggers_only_on_main_and_by_hand():
    on = REL.get("on", REL.get(True))
    assert set(on) == {"push", "workflow_dispatch"}
    assert on["push"]["branches"] == ["main"]
    assert "pull_request" not in REL_TEXT, "no PR trigger of any kind (and never pull_request_target)"
    for name, job in REL_JOBS.items():
        assert job["if"] == "github.ref == 'refs/heads/main'", name


def test_release_token_concurrency_and_timeouts():
    assert REL["permissions"] == {"contents": "read"}
    assert REL["concurrency"] == {"group": "release-prod", "cancel-in-progress": False}
    assert all("timeout-minutes" in j for j in REL_JOBS.values())


def test_release_every_action_is_pinned_to_a_full_commit_sha():
    uses = [s["uses"] for j in REL_JOBS.values() for s in j["steps"] if "uses" in s]
    assert uses and all(PIN.match(u) for u in uses), [u for u in uses if not PIN.match(u)]
    assert re.fullmatch(r"\d+\.\d+\.\d+", REL["env"]["VERCEL_CLI_VERSION"]), "pin the Vercel CLI, never @latest"
    assert "vercel@latest" not in REL_TEXT


def test_release_order_is_build_then_migrate_then_promote():
    assert set(REL_JOBS) == {"build", "migrate", "promote"}
    assert "needs" not in REL_JOBS["build"]
    assert REL_JOBS["migrate"]["needs"] in ("build", ["build"])
    assert "migrate" in REL_JOBS["promote"]["needs"] and "build" in REL_JOBS["promote"]["needs"]
    assert "--prebuilt --prod --skip-domain" in _runs("build"), "the build must not reach the domain"
    assert "vercel promote" not in _runs("build") + _runs("migrate")
    assert re.search(r"vercel promote \"\$DEPLOYMENT_URL\" --yes", _runs("promote"))
    assert "needs.build.outputs.url" in str(REL_JOBS["promote"]["steps"])


def test_release_only_migrate_uses_the_approval_environment_and_the_db_secret():
    assert REL_JOBS["migrate"]["environment"] == "production"
    for name in ("build", "promote"):
        assert REL_JOBS[name]["environment"] != "production", f"{name} would need a second approval"
        assert _secret_names(REL_JOBS[name]) <= VERCEL_SECRETS, f"{name} holds a secret it must not"
    assert _secret_names(REL_JOBS["migrate"]) == {"PROD_DATABASE_URL_DIRECT"}
    assert "db:migrate" not in _runs("build") + _runs("promote")


def test_release_secrets_only_in_step_env_and_never_printed():
    assert not _secret_names(REL.get("env", {}))
    for name, job in REL_JOBS.items():
        assert not _secret_names(job.get("env", {})), f"{name}: secrets go on the steps that need them"
        for step in job["steps"]:
            assert not _secret_names(step.get("run", "")) and not _secret_names(step.get("with", {}))
            if _secret_names(step.get("env", {})):
                assert "pnpm install" not in step.get("run", "") and "npm install" not in step.get("run", "")
    db_steps = [s for s in REL_JOBS["migrate"]["steps"] if _secret_names(s.get("env", {}))]
    assert len(db_steps) == 1
    assert db_steps[0]["env"] == {"DATABASE_URL": "${{ secrets.PROD_DATABASE_URL_DIRECT }}"}
    assert "pnpm --filter web db:migrate" in db_steps[0]["run"]
    run = db_steps[0]["run"]
    assert re.findall(r"\$\{?DATABASE_URL", run) == ["$DATABASE_URL"] and '[ -z "$DATABASE_URL" ]' in run, "only the emptiness check reads it"
    assert not re.search(r"set -x|\bprintenv\b|^\s*env\b", run, re.MULTILINE)


def test_release_runs_the_migration_guard_and_smoke_tests_the_domain():
    assert "scripts/ci/migration_guard.py" in _runs("build")
    smoke = _runs("promote")
    assert REL["env"]["PROD_DOMAIN"] == "clipcart-murex.vercel.app"
    assert "/api/v1/worker-status" in smoke and "for path in / " in smoke
    assert "-ge 500" in smoke and "exit 1" in smoke


def test_vercel_does_not_deploy_main_from_git():
    cfg = json.loads((clihelp.PYTHON_DIR.parent / "apps" / "web" / "vercel.json").read_text(encoding="utf-8"))
    assert cfg["git"]["deploymentEnabled"] == {"main": False}, "only release.yml may put main live; other branches keep previews"
