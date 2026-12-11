# CI (GitHub Actions)

Workflow: `.github/workflows/ci.yml`. It runs on every pull request to `dev` or `main`, every push to them, and on manual dispatch. The only required check is `ci-ok`, so adding or renaming a job never touches branch protection.

## What CI runs (free, offline, no secrets)

| Job | Runner | Steps |
|---|---|---|
| `web (lint, typecheck, build)` | ubuntu-24.04 | `pnpm install --frozen-lockfile`, then lint, `next typegen` + `tsc`, and `next build` with no env file. If the install fails, nothing else runs. After a good install all three checks run, so one run shows every kind of error. |
| `storybook (build, when present)` | ubuntu-24.04 | Builds Storybook once `apps/web` has a `build-storybook` script. Until then it passes and says "nothing to build". |
| `python (workspace)` | windows-2025 | `uv sync --frozen` (CPU torch), then T0 + T1 with the socket guard from `python/conftest.py`. |
| `python (local_gpu)` | windows-2025 | The same workspace venv, plus local_gpu's extra packages at the exact versions in `local_gpu/uv.lock` (`scripts/ci/local_gpu_extras.py`, which fails with `DRIFT` if the two locks disagree). Then the local_gpu fast tier with the socket guard from `python/local_gpu/conftest.py`. |
| `migrations (expand-only guard)` | ubuntu-24.04 | `scripts/ci/migration_guard.py`: new migrations may only expand the schema, shipped ones never change, the journal lists every file in order. Rules and the `contract-ok` escape hatch: [release.md](release.md). |
| `ci-ok` | ubuntu-24.04 | Red unless every job above ended as `success` (failure, cancelled and skipped all count as red). |

Why the Python jobs run on Windows: `python/uv.lock` resolves torch to the CUDA build on Linux (15 `nvidia-*` wheels, several GB) and to the CPU wheel (~250 MB) on Windows. Windows is also the owner's platform.

CI settings that differ from a bare local run:
- `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` for the whole Python job (the runner console is cp1252).
- Longer per-test timeouts, because hosted runners are slower than the laptop. `--timeout=180` raises the default from 60 s (workspace) / 120 s (local_gpu) to 180 s. A test's own `@pytest.mark.timeout(N)` wins over `--timeout`, so CI also sets `CLIPCART_TIMEOUT_SCALE=3`, which turns every such marker into 3 x N (`python/core/tests/timeout_scale.py`, applied by both root conftests). Locally the variable is unset and nothing changes. The slowest marked item (`test_engine_prompt_only`'s module setup) took 104 s of its 240 s on a busy laptop.
- uv is pinned to `0.13.5`, because `test_packaging` compares `uv export` output with `requirements.modal.txt`. When you upgrade uv, change it in three places in one PR: `ci.yml`, `python/worker/tests/test_ci_workflow.py` and the regenerated export.
- The venv lives outside the source tree (`UV_PROJECT_ENVIRONMENT=$RUNNER_TEMP\venv`), like on the laptop. An in-tree `.venv` breaks `test_secret_hygiene_in_python_tree`.

`python/worker/tests/test_ci_workflow.py` guards the workflow itself: every action pinned to a full commit SHA, no secrets, read-only token, a timeout on every job, `ci-ok` waits for every job, the web checks need a good install, and the Python settings above.

## What stays local, and why

| Suite | Why | Command |
|---|---|---|
| T2 `-m localmodels` | ~10 GB of weights + GPU | `cd python; uv run --frozen pytest -m localmodels` |
| T3 `-m smoke_report` | needs a smoke report; Modal is locked | `uv run --frozen pytest -m smoke_report --smoke-report PATH` |
| local_gpu `-m gpu` / `-m integration` / `-m db` | CUDA, Neon, object storage. The local_gpu socket guard switches itself off when a run selects any of these. | `cd python/local_gpu; uv run --frozen pytest -m db` |
| Playwright analysis / analysis-once / full / demo, and the modal / google / qa-auth configs | a real worker, GPU, Modal or Google keys | see `apps/web/playwright.config.ts` |
| Storybook interaction tests | need Chromium; add later as one step | (with the design system) |
| Bench real runs, LoRA training | GPU, hours | local |
| Modal deploy | paid gate, no card | never in `ci.yml` |

## Browser tests on GitHub (`e2e.yml`)

The Playwright suites that need no GPU and no real worker run on GitHub, not on the laptop: `.github/workflows/e2e.yml`, on every PR into `dev` or `main` and every push to `dev` (fork PRs are skipped: they get no secrets).

- **Jobs.** `playwright (shard 1..4/4)` runs the `contract`, `api`, `e2e`, `photos-contract`, `photos-ui`, `e2e-extra`, `google-off`, `hostile-v3` and `hostile-v3-ui` projects split four ways (the V3 video-control specs need no worker: jobs are parked, capabilities are mocked in the UI ones). `playwright (leaderboard)` runs the leaderboard suite in one global concurrency group (`e2e-leaderboard`), because it seeds and deletes every `e2e-lb-*` bench run. `e2e-ok` sweeps stale test users and is red unless every test job succeeded.
- **Server.** Each job builds the app (no secrets) and runs `next start`, the mode the suites are written for (`next dev` runs React's double effects, which break the polling tests). Google sign-in is off; `VIDEO_ENABLED=true`. In production mode Better Auth rate-limits sign-up and sign-in per client IP (3 per 10 s). On the laptop the far-away database spaces sign-ups out; a GitHub runner is fast and is one machine, so the tests got 429s. So `next start` listens on :3001 and `scripts/ci/client-ip-proxy.mjs` serves `localhost:3000` (allowed by the storage CORS rule), giving each request that has no `x-forwarded-for` its own fake 10.x client IP, the same trick the Google suites use per context. A header a test sets itself passes through, so rate-limit tests still work.
- **Secrets.** DEV values only, in the GitHub Environment **`e2e-dev`** (Settings > Environments): secrets `DATABASE_URL`, `BETTER_AUTH_SECRET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` and the variable `S3_REGION`. Only `e2e.yml` names that environment, and only the server and test steps see the values. Prod values never go to GitHub. `ci.yml` stays secret-free (`test_ci_workflow.py` checks both files). If a DEV key rotates, update it there too.
- **Test data.** Several runs share the DEV database (these jobs and laptop sessions), so every test-user email carries the run's id: `e2e-<suite>-<runId>-…@test.clipcart.local` (`apps/web/e2e/support/run-id.ts`; CI sets `E2E_RUN_ID` per job, locally it is random per run). Suites delete their own users by exact email, and `deleteTestUsers()` without emails deletes only the current run's users. Other runs' leftovers go only through the age sweep: `e2e-ok` runs `e2e/cleanup.ts --older-than-hours 6`, which never touches a run in progress. `e2e/cleanup.ts --run <id>` removes one run's users. There is no "delete every test user" any more.
- **Migrations.** CI never migrates (prod is migrated only by the release pipeline, [release.md](release.md)). A PR that adds a migration fails these tests until the DEV branch is migrated (`pnpm --filter web db:migrate` with the DEV env).
- **A red run.** Open the failed shard; the list reporter names each failed test. On failure the job uploads `playwright-report-<shard>` (HTML report with screenshots; no traces or videos, because the repo is public; kept 2 days). Download it, unzip, and run `pnpm --filter web exec playwright show-report <folder>`.
- **Run one locally** (only when needed; it loads the laptop): start the app with `pnpm dev`, then from `apps/web` run e.g. `pnpm exec playwright test --project=api e2e/api/api.spec.ts`. The env comes from `.env.local` as before.

## How to read a failed check

1. On the PR, a red `ci-ok` means a job above it failed. Click **Details** on the job with the red X.
2. The red step's name tells you the kind of failure:
   - **Install** (web) or **Sync** (python): a lockfile is out of date. Run `pnpm install` or `uv lock` and commit.
   - **Lint**: `src/x.ts 12:3 error ... react-hooks/refs`, also shown inline on **Files changed**.
   - **Typecheck**: `file.tsx(12,5): error TS2322`.
   - **Build**: Next prints the route or module. `Missing env X` means code reads a secret at build time. Make that read lazy, and never add secrets.
   - **Tests**: jump to the end. `short test summary info` lists each `FAILED path::test - reason`, and `slowest 15 durations` shows timing trouble. The JUnit XML is under **Summary > Artifacts > pytest-<suite>** (kept 7 days).
   - `test attempted network access (blocked)`: code tried to reach the internet. That is a real bug, not a flake. Mark a test `db`, `integration` or `gpu` only if it really needs Neon, storage or the GPU (those stay local).
   - **Overlay**, `DRIFT pkg: ...`: the two locks disagree. Re-export the constraints into `local_gpu/pyproject.toml` and run `uv lock` in `python/local_gpu`.
3. From a terminal: `gh pr checks <PR>`, then `gh run view <run-id> --log-failed`.
4. Reproduce locally (PowerShell, repo root, venvs outside OneDrive as in the README):
   ```
   pnpm install --frozen-lockfile; pnpm --filter web lint
   $env:CLIPCART_ENV_FILE="C:\nope.env"; pnpm --filter web exec next typegen; pnpm --filter web typecheck; pnpm --filter web build; Remove-Item Env:CLIPCART_ENV_FILE
   $env:PYTHONUTF8="1"; $env:PYTHONIOENCODING="utf-8"; $env:UV_LINK_MODE="copy"; $env:CLIPCART_TIMEOUT_SCALE="3"
   cd python; uv run --frozen pytest --timeout=180
   cd local_gpu; uv run --frozen pytest --timeout=180   # real cu130 venv locally; CI uses the CPU overlay
   ```
5. Use **Re-run failed jobs** once, only to confirm a suspected flake, and write it down in the PR. A run that is green only after a retry is not green: fix the flaky test, never add retries.

## Branch protection (owner, once)

Settings > Rules > a ruleset on `dev` (and `main`) with one required status check: `ci-ok`.
