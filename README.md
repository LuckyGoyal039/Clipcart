# ClipCart

[![CI](https://github.com/LuckyGoyal039/Clipcart/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/LuckyGoyal039/Clipcart/actions/workflows/ci.yml?query=branch%3Adev)

Generate images of a person that keep their face consistent across prompts, and **measure** how well each method does it.

> Status: design done, build starting. Nothing runs yet.

## What V1 does

- Upload 15–20 photos of one person (with their consent) to create a **character**.
- Generate new images of that character from a text prompt.
- Compare 4 face-consistency methods on SDXL: prompt only, InstantID, LoRA, LoRA + InstantID.
- Score every image for identity (ArcFace / FaceNet), prompt match (CLIP), speed and cost.
- A repeatable **test bench** with held-out photos, fixed prompts and seeds, and confidence intervals, published as a public leaderboard.
- **Videos (V2):** animate one image into a short clip. **Talking videos (V4):** make an image or photo speak a typed
  script (English only for now), with a voice engine and a talking-head engine behind one plug-in interface each.

## Stack

| Part | Choice |
|---|---|
| Web + API | Next.js on Vercel |
| Auth | Better Auth (Google) |
| Database | Neon Postgres + Drizzle, pgvector |
| Files | Neon Object Storage (S3-compatible) |
| GPU worker | Modal (Python, diffusers) |
| Job queue | Postgres table (`FOR UPDATE SKIP LOCKED`) |

## Docs

- [Requirements research](docs/01-requirements-research.md)
- [System design and decisions](docs/02-system-design.md)
- [API spec (OpenAPI 3.1)](docs/api/openapi.yaml)
- [CI: what runs on every pull request and how to read a failed check](docs/runbooks/ci.md)

## Local setup

Copy `.env.example` to `.env.local` and fill in the values. Setup steps will be added as the code lands.

## M0 "Trial Run" (Python, `python/`)

M0 proves the image loop (SDXL + InstantID on one Modal A10, ArcFace scoring) from one laptop
command, before any web app exists. Phase A is free and makes **zero** Modal calls.

### Setup (Windows, repo under OneDrive)

Set these two variables in **every** shell before running `uv` in `python/` (OneDrive breaks
hard links and syncs `.venv` churn; the venv and models live outside OneDrive):

```powershell
$env:UV_LINK_MODE = "copy"
$env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv"
```

```bash
# Git Bash
export UV_LINK_MODE=copy
export UV_PROJECT_ENVIRONMENT="$LOCALAPPDATA\\clipcart\\venv"
```

Then, from `python/` (Python 3.11 is pinned in `.python-version`; uv installs it if needed):

```
uv sync --frozen
uv run --frozen --offline pytest          # T0 + T1: no network, no weights, no GPU, no Modal
```

Windows long paths are **off** on this machine (`LongPathsEnabled = 0`). Keeping the venv in
`%LOCALAPPDATA%` avoids the torch include paths near 260 chars; enabling long paths is an owner decision.

Local models (only for T2 and the optional local face check) live in `%LOCALAPPDATA%\clipcart\models`
(override with `CLIPCART_MODELS_DIR`): `uv run --frozen clipcart-m0 fetch-local [--with-diffusion]`
(free; ~650 MB face models, ~12 GB with diffusion weights).

### Commands

```
uv run --frozen clipcart-m0 generate --ref PHOTO --prompt TEXT [--seed N] [--steps N] [--guidance X]
       [--width N] [--height N] [--identity-strength X] [--negative-prompt TEXT] [--out DIR] [--confirm-spend]
uv run --frozen clipcart-m0 fetch-local [--with-diffusion]    # free, never touches Modal
uv run --frozen clipcart-m0 setup-weights --confirm-spend     # paid (Phase B)
uv run --frozen clipcart-m0 smoke --confirm-spend [--out DIR] # paid (Phase B), one container
# fake mode: same CLI code, in-process fakes, no GPU/Modal/network/weights
uv run --frozen --offline python worker/tests/fake_cli.py generate --ref PHOTO --prompt "portrait" --seed 42
```

Every run prints exactly **one ASCII JSON line** on stdout (logs go to stderr) and exits with the
code from `worker/src/clipcart_worker/exit_codes.py` (0 ok, 10-15 input/gate, 20-24 GPU/timeouts,
30-40 internal, 41 Ctrl-C). Paid commands stay impossible until Gate G: they exit 14 unless the
owner sets `CLIPCART_ALLOW_PAID=1` in their own shell (never in a file), and exit 15 (a dry run that
prints `worstCaseCostUsd`) without `--confirm-spend`.

### Test tiers

| Tier | Command (from `python/`) | Needs |
|---|---|---|
| T0 + T1 | `uv run --frozen --offline pytest` | `uv sync --frozen` only |
| T2 | `uv run --frozen pytest -m localmodels` | `fetch-local --with-diffusion` + committed fixtures |
| T3 | `uv run --frozen pytest -m smoke_report --smoke-report PATH` | a `report.json` from `clipcart-m0 smoke` |

`worker/requirements.modal.txt` (the Modal image) is exported from `uv.lock`; after any relock run
`uv export --frozen --package clipcart-worker --no-dev --no-emit-workspace --no-emit-package modal -o worker/requirements.modal.txt`
(a T0 test fails if it drifts). Licences: see `THIRD_PARTY_NOTICES.md` (InstantID checkpoints and
insightface models are research / non-commercial only).

## Web app (`apps/web`)

Next.js 16 (App Router) + Better Auth (email + password) + Drizzle on Neon Postgres + Neon Object
Storage. Secrets are read from `CLIPCART_ENV_FILE`, or `<repo root>/.env.local` when unset, and
validated with zod at startup.

```bash
pnpm install
pnpm --filter web db:migrate          # apply Drizzle migrations to DATABASE_URL
pnpm --filter web dev                 # http://localhost:3000
pnpm --filter web build
```

From a git worktree, point at the main checkout's env file first, e.g.
`export CLIPCART_ENV_FILE="/c/path/to/clipcart/.env.local"`.

Tests (Playwright; starts `pnpm dev` if nothing is listening on :3000):

```bash
pnpm --filter web exec playwright install chromium   # once
pnpm --filter web test:e2e        # API tests + quick UI flow (no GPU worker needed)
pnpm --filter web test:e2e:full   # full flow: waits up to 12 min for the GPU worker's image
pnpm --filter web e2e:cleanup     # delete any leftover e2e-*@test.clipcart.local users
```

Test users get `e2e-*@test.clipcart.local` emails. There is no generation allowlist: any
signed-in user may generate, up to 50 images per UTC day.
