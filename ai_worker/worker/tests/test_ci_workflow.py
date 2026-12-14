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
    assert not any("uv run" in s.get("run", "") for s in py["steps"] if s.get("working-directory") == "ai_worker/local_gpu")


# ---- .github/workflows/e2e.yml: self-contained (throwaway Postgres + MinIO in the runner), no secrets, no cloud ----

E2E_FILE = WORKFLOW.parent / "e2e.yml"
E2E_TEXT = E2E_FILE.read_text(encoding="utf-8")
E2E = yaml.safe_load(E2E_TEXT)
E2E_JOBS = E2E["jobs"]
E2E_STEPS = [s for job in E2E_JOBS.values() for s in job.get("steps", [])]
FORK_GUARD = "github.event.pull_request.head.repo.full_name == github.repository"
TEST_JOBS = ("playwright", "leaderboard")


def test_ci_yml_uses_no_environment():
    assert "environment" not in TEXT, "no workflow here needs a GitHub Environment except release.yml"


def test_e2e_runs_only_on_prs_and_by_hand_and_skips_docs():
    on = E2E.get("on", E2E.get(True))
    assert set(on) == {"pull_request", "workflow_dispatch"}, "no push trigger: every PR already ran it"
    assert {"dev", "main"} <= set(on["pull_request"]["branches"])
    assert {"**/*.md", "docs/**"} <= set(on["pull_request"]["paths-ignore"])
    assert "pull_request_target" not in E2E_TEXT
    assert E2E["permissions"] == {"contents": "read"}
    assert "pull_request.number || github.ref" in E2E["concurrency"]["group"]


def test_e2e_every_job_skips_forks_and_has_a_timeout_and_no_environment():
    for name, job in E2E_JOBS.items():
        assert FORK_GUARD in str(job["if"]), name
        assert "environment" not in job, f"{name}: the browser tests need no GitHub Environment (no secrets)"
        assert "timeout-minutes" in job, name


def test_e2e_uses_no_secrets_or_cloud():
    assert not re.search(r"\b(secrets|vars)\.", E2E_TEXT), "e2e.yml runs on throwaway services only"


def test_e2e_test_jobs_run_their_own_postgres_and_minio():
    for name in TEST_JOBS:
        pg = E2E_JOBS[name]["services"]["postgres"]
        assert pg["image"].startswith("pgvector/pgvector:pg"), f"{name}: migration 0000 enables pgvector"
        assert "5432:5432" in pg["ports"] and "--health-cmd" in pg["options"]
    steps = E2E_JOBS["playwright"]["steps"]
    assert steps == E2E_JOBS["leaderboard"]["steps"]
    runs = [s.get("run", "") for s in steps]
    minio = next(i for i, r in enumerate(runs) if "docker run" in r)
    assert "/minio:RELEASE." in runs[minio] and "server /data" in runs[minio], "pin a MinIO release, never latest"
    assert "MINIO_API_CORS_ALLOW_ORIGIN" in runs[minio] and "http://localhost:3000" in runs[minio]
    migrate = next(i for i, r in enumerate(runs) if "pnpm --filter web db:migrate" in r)
    bucket = next(i for i, r in enumerate(runs) if "ci-make-bucket.mjs" in r)
    server = next(i for i, r in enumerate(runs) if "next start" in r)
    tests = next(i for i, r in enumerate(runs) if "playwright test" in r)
    assert minio < migrate < server < tests and bucket < server
    assert "access-control-allow-origin" in runs[bucket].lower(), "the job checks CORS for presigned browser PUTs"
    assert (clihelp.PYTHON_DIR.parent / "apps" / "web" / "scripts" / "ci-make-bucket.mjs").is_file()


def test_e2e_app_points_at_the_runner_services_with_a_random_auth_secret():
    steps = E2E_JOBS["playwright"]["steps"]
    for step in steps:
        if any(w in step.get("run", "") for w in ("db:migrate", "ci-make-bucket", "next start", "playwright test")):
            env = step["env"]
            assert re.fullmatch(r"postgres" r"://[^@]+@localhost:5432/\w+", env["DATABASE_URL"])
            assert env["S3_ENDPOINT"] == "http://localhost:9000" and env["S3_REGION"] == "us-east-1"
            assert env["S3_BUCKET"] == "clipcart-ci"
            assert "BETTER_AUTH_SECRET" not in env, "generated per job, never written in the file"
    names = [s.get("name", "") for s in steps]
    gen = next(i for i, s in enumerate(steps) if "BETTER_AUTH_SECRET=" in s.get("run", ""))
    assert "openssl rand" in steps[gen]["run"] and "::add-mask::" in steps[gen]["run"]
    build = next(i for i, n in enumerate(names) if n.startswith("Build"))
    assert build < gen, "the build never sees the auth secret"
    assert "env" not in steps[build]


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


def test_e2e_leaderboard_has_its_own_database_and_no_cache():
    lb = E2E_JOBS["leaderboard"]
    assert "concurrency" not in lb, "its database is private to the job: no global queue needed"
    assert lb["services"] == E2E_JOBS["playwright"]["services"]
    assert lb["env"]["CLIPCART_BENCH_CACHE_SECONDS"] == "0"


def test_e2e_sweep_only_removes_stale_users():
    sweep = [s["run"] for s in E2E_STEPS if "cleanup.ts" in s.get("run", "")]
    assert all("--older-than-hours 6" in r for r in sweep)  # none today: each job's database vanishes with it


def test_e2e_ok_gates_every_test_job():
    gate = E2E_JOBS["e2e-ok"]
    assert "always()" in str(gate["if"])
    assert set(gate["needs"]) == set(E2E_JOBS) - {"e2e-ok"}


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
    # Promote goes through Vercel's REST API with an explicit teamId (`vercel promote` picked the wrong scope twice).
    promote = _runs("promote")
    assert "/v10/projects/${VERCEL_PROJECT_ID}/promote/${dep_id}" in promote
    assert '"teamId=${VERCEL_ORG_ID}" "slug=${slug}" ""' in promote, "try every way of naming the owner"
    assert re.search(r"vercel@\$\{VERCEL_CLI_VERSION\}\" promote \"\$DEPLOYMENT_URL\" --yes", promote)
    assert "targets.production.id" in promote, "promote must wait until production really points at the new deployment"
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
