# ClipCart

[![CI](https://github.com/LuckyGoyal039/Clipcart/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/LuckyGoyal039/Clipcart/actions/workflows/ci.yml?query=branch%3Adev)

A Higgsfield-style studio that keeps one person's face the same across AI images and videos, and measures how well it does it.

<!-- DEMO: replace this block with the recording, e.g. ![ClipCart demo](docs/media/demo.gif) or a linked mp4. Script: docs/demo-script.md -->
> **Demo video: TBD.** A 2-minute recording is planned. The script is in [docs/demo-script.md](docs/demo-script.md).

ClipCart is a portfolio project. It is an engineering exercise, not a business. Everything runs on free tiers, one laptop GPU (RTX 4050, 6 GB) and a few cents of cloud GPU.

---

## What it does

| Version | Feature | Status |
|---|---|---|
| **V1 images** | Create a character from 10–20 photos (with a consent checkbox) | Merged |
| | Automatic photo check: no face, several faces, face too small, too blurry, duplicate, different person. Up to 5 photos are held out for scoring | Merged |
| | Generate with SDXL + InstantID (or plain SDXL as a baseline), 1–4 images per request | Merged |
| | Every image gets an ArcFace identity score against the held-out photos, with time and cost | Merged |
| | Test bench (`clipcart-bench`) with fixed prompts and seeds, a calibrated pass threshold and bootstrap confidence intervals, plus a public read-only leaderboard page | Merged (the calibration and subjects are on branch `bench-calibration-siblings`; the first published run is TBD) |
| | Sign-in with email + password or Google; account deletion that removes face data and files | Merged |
| | Housekeeping: stuck-job sweeper, lazy expiry, orphan-file cleanup, worker heartbeat badge | Merged |
| | Local GPU worker on a laptop, fed by a Postgres `FOR UPDATE SKIP LOCKED` queue; Windows auto-start | Merged |
| | Next.js 16 web app on its own design system (47 components) with Storybook | Merged |
| | Per-character LoRA training (and the LoRA / LoRA + InstantID methods) on Modal | Parked (branch `lora-training`) |
| **V2 image → video** | "Animate" any generated image or accepted photo into a 3–5 s clip, through a plug-in engine interface | In progress (built and hostile-tested on branch `video-v2`, not merged) |
| | Placeholder engine: ffmpeg Ken Burns zoom/pan, CPU only, about 1 s per clip | In progress (branch `video-v2`) |
| | Real engine: LTX-Video 0.9.8 2B distilled on a Modal L4 GPU, test-only opt-in | In progress (branch `real-models-modal`) |
| **V3 video controls** | 18 camera presets, an intensity slider, start + end frame | In progress (planned; not built yet) |
| **V4 talking avatar** | Type a script, pick a voice, get a talking-head clip with sound | In progress (branch `avatar-v4`) |
| | Placeholders: Windows SAPI voice + an ffmpeg waveform clip | In progress (branch `avatar-v4`) |
| | Real models: Kokoro-82M speech + Ditto talking head on Modal, test-only opt-in | In progress (branch `real-models-modal`) |

"Merged" means merged into `dev`, which is also on `main`.

---

## Architecture

```mermaid
flowchart LR
  B["Browser"] -->|"pages + /api/v1"| W["Next.js 16 on Vercel"]
  B -->|"presigned PUT / GET"| S[("Neon Object Storage<br/>photos, images, videos")]
  W -->|"insert row + job<br/>in one transaction"| Q[("Neon Postgres<br/>jobs table = the queue")]
  B -->|"poll status every 2 s,<br/>4 s after 30 s"| W
  L["Local worker<br/>laptop RTX 4050 6 GB"] -->|"claim: FOR UPDATE SKIP LOCKED"| Q
  L -->|"stage, progress, result"| Q
  L -->|"upload results"| S
  L -.->|"opt-in real models<br/>LTX-Video, Kokoro, Ditto"| M["Modal<br/>L4 GPU / CPU"]
  C["Modal image worker<br/>built, switched off"] -.->|"claim"| Q
```

1. The browser uploads photos straight to object storage with presigned URLs. The web app never proxies file bytes.
2. A request (generate, animate, talk) inserts a row and a `jobs` row in one transaction, then returns `202`.
3. A worker claims the oldest due job with `FOR UPDATE SKIP LOCKED`, runs it, writes `stage` and `progress` at most once a second, uploads the result and marks the job done.
4. The UI polls the row until it is finished.

The deeper walkthrough, with the job state machine, the video pipeline and the real-model path, is in [docs/architecture.md](docs/architecture.md).

---

## Key engineering decisions

**The queue is a Postgres table.** Jobs live in a `jobs` table and workers claim them with `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1)`. Why: the app already needs Postgres, so there is no Redis or SQS to run, pay for or keep in sync. The job row and the user's request row are written in one transaction, so a job can never point at a missing row. Retries use `run_after = now() + 30 s × 2^attempts`, with 3 attempts. Advisory locks keep two photo checks for the same character from running at once.

**Models are plug-ins behind a fixed interface.** A video engine implements `plan(...)` and `make_video(image, prompt, settings, out_path, ctx)`. V4 adds `speak(...)` and `animate_talking(image, wav, ...)`. The worker does everything around the engine: download, image prep, ffprobe checks, poster, upload and DB writes. The engine is picked by one env value (`CLIPCART_VIDEO_ENGINE`). Why: the model is the part most likely to change. Swapping Ken Burns for LTX-Video changed no worker, DB, API or UI code.

**Placeholder first.** Each new feature shipped end to end with an instant CPU placeholder (ffmpeg Ken Burns, Windows SAPI voice) before any real model. Why: the pipeline, the API, the UI and the failure handling could be built and hostile-tested in seconds per job, without the 6 GB GPU or cloud spend blocking the work.

**Provisional calibration, on the record.** The bench's identity threshold (tau) is set at a 1 % false-accept rate on synthetic people. The gate requires a tau confidence interval no wider than 0.08. The measured widths were 0.100 (ArcFace) and 0.087 (SFace), and they did not shrink from 30 to 42 identities. Instead of loosening the gate, the owner accepted tau as provisional. The file records the reason, the date and the failed checks, `passed` stays `false`, and the leaderboard shows a "Provisional threshold" badge (branch `bench-calibration-siblings`, not merged yet).

**The laptop worker survives sleep and network drops.** The first version died overnight: the laptop slept, the DB connection went dead, and reconnects hung for hours. Now connections use TCP keepalives (a dead socket fails in about 45 s, not the 2-hour Windows default). Reconnects back off from 1 s to 30 s, and each attempt is capped at 45 s. After a reconnect, the worker gives back any job still marked as its own. On resume it detects the sleep, replaces its connections and runs a small CUDA check (if CUDA is gone it exits 5 and the supervisor restarts it). The heartbeat stops writing while the job loop cannot claim, so the app shows "offline" instead of a false "online".

**Cost guards on Modal.** Cloud GPU is opt-in and capped at several layers:
- Real-model calls need `CLIPCART_REAL_MODELS=1` in the shell. It is checked when the engine starts and again before every call. Importing the Modal app on a laptop fails without it.
- Each Modal class runs at most 1 container, with no keep-warm, no schedule, no retries, a 60 s scale-down and a strict timeout (LTX 420 s, Ditto 300 s, Kokoro 120 s).
- On a deadline, a stop or Ctrl-C, the local side cancels the remote call, so the GPU stops billing.
- The Modal image worker (built, switched off) also checks a daily budget (`DAILY_BUDGET_USD`, default $1.00) from an append-only `usage_events` ledger before every claim. It runs at most 1 container, inside a $30/month workspace budget.
- The app has a kill switch (`GENERATION_ENABLED`), per-user daily caps (50 images, 10 videos) and per-user queue caps.

The real-model test session had a hard budget of $15 and cost about $0.27.

---

## Measurements

### Image generation on the laptop (RTX 4050 Laptop, 6 GB)

SDXL (5.1 GB fp16 UNet) plus the InstantID ControlNet (2.5 GB) does not fit in 6 GB, so the engine offloads weights. 768×768, 25 steps:

| Offload strategy | Time per image | Peak VRAM (allocated / reserved) |
|---|---|---|
| Whole-model CPU offload | over 15 min (stopped) | spilled into shared memory |
| Group offload with pre-pinned weights | CUDA out of memory while pinning about 9 GB | – |
| **Group offload, leaf level, pin on the fly (default)** | **64 s warm, 167 s first image** | **1.6 GB / 3.0 GB** |

The same fix in the bench's subject maker took one 768 px render from about 280 s to about 37 s (peak 1.35 GiB). Photo check: about 0.6 s per photo on the CPU.

### Test bench

| Item | Value |
|---|---|
| Prompt set v1 | 24 prompts in 8 categories, frozen by a lock file; seeds 1001–4004 |
| Bench subjects (`subjects-v1`) | 7 synthetic people, 14 photos each. 12 candidates were made and 7 passed the gates (S01, S02, S05, S08, S09, S10, S12) |
| Calibration pool | 48 synthetic identities made, 42 usable; 42 genuine and 6,888 impostor scores |
| ArcFace tau at 1 % FAR | 0.4885 (95 % CI 0.4295–0.5293, width 0.100; observed FAR 0.987 %) |
| SFace tau at 1 % FAR | 0.6200 (95 % CI 0.5673–0.6547, width 0.087; observed FAR 1.002 %) |
| Calibration status | Provisional (gate limit 0.08), accepted by the owner on 2026-12-09 |
| Quick run (4 subjects × 8 prompts × 2 seeds × 2 methods = 128 images) | TBD |
| Identity pass rate per method (`prompt_only` vs `instantid`) | TBD |
| ArcFace / SFace / CLIP means per method | TBD |

The confidence intervals come from a crossed, paired bootstrap over subjects and prompts, so they include the variation between people and between prompts. Every method runs on the same subjects, prompts and seeds.

A lesson from the bench: the first calibration recipe asked SDXL for 2×2 "character reference sheets". On the 4050 it drew grids of tiny faces or grey busts, and only 1 of 11 sheets was usable. The recipe changed to one seed face plus 4 IP-Adapter sibling photos per identity.

### Video and talking-head models on Modal (test session, 2026-12-09)

| Run | Measured |
|---|---|
| LTX-Video 2B distilled, warm L4, 3 s at 768×448 | 5.7 s |
| LTX-Video, warm L4, 5 s at 768×768 | 18.0 s |
| LTX-Video, start + end frame, 4 s at 576×576 | 8.5 s |
| One real LTX job through the local worker, cold container | 95.6 s wall (including worker start and model load), **$0.0253 billed** |
| Kokoro-82M on 2 CPUs | 3.2 s cold load; 2.9 s and 3.1 s for 4.9 s and 5.5 s of audio |
| Ditto on L4 | 15.8 s cold load; 15.6 s and 17.1 s for 5.0 s and 5.5 s clips |
| Whole test session (weight downloads, bf16 conversion, deploys, smoke tests, clips, one end-to-end job) | **about $0.27** of a $15 cap |
| Placeholder Ken Burns clip on the laptop CPU | about 1 s |

Cost per clip, computed from the L4 rate ($0.74/h on 2026-12-09) and the warm times above: about $0.001–$0.004 of GPU time per warm LTX clip, and about $0.003 per Ditto clip. This leaves out CPU and RAM time and the 60 s idle tail before a container stops (about $0.012 of L4 time). The weights volume (about 18.5 GB) costs about $1.67/month while kept. The Modal image worker cost per image is TBD (it has not run).

### Testing

Test cases defined in the source on `dev` (parametrized tests and loops add more at run time):

| Suite | Count |
|---|---|
| Python (pytest): core 382, worker 224, bench 358, local_gpu 509 | 1,473 test functions |
| Playwright (API, browser flows, real worker, leaderboard, Google sign-in, hardening) | 791 tests in 71 spec files |
| Vitest unit tests | 132 tests in 15 files |
| Storybook interaction tests (light, dark, reduced motion, with axe accessibility checks) | 119 play functions in 60 story files |
| node:test (Google sign-in and env checks) | 95 tests |

The V2 branch adds 119 Python test functions and 86 Playwright tests.

**Hostile testing.** Before a feature merges, testers who did not build it try to break it: the same request sent twice in parallel, a source image deleted before the render, a worker killed mid-job, forged pagination cursors, 1,000-character prompts, phone widths. A feature merges only when real failures are under 5 % of each tester's checks. Confirmed bugs are fixed in place, and the testers' checks stay as permanent suites (for example `python/local_gpu/tests/hostile_h1/`, `apps/web/e2e/leaderboard-hardening/`). Bugs this caught include:
- parallel requests with one `Idempotency-Key` returned a 500 instead of a replay;
- `GREATEST(0, NULL)` is `0` in Postgres, so the cloud worker read an empty queue as "a job is due now" and would have kept a GPU loaded until its drain limit;
- the heartbeat kept saying "online" while the job loop had lost the database.

CI (GitHub Actions) runs lint, typecheck, the Next.js build, the Storybook build and the offline Python suites on every pull request. Python runs on Windows, the owner's platform. Tests that need the GPU, Neon or Modal run locally.

---

## Tech stack

| Part | Choice |
|---|---|
| Web + API | Next.js 16.5 (App Router), React 19.3, TypeScript, zod 4 |
| UI | Tailwind CSS 4, Radix UI, own design system, Storybook 10 with the a11y addon |
| Auth | Better Auth (email + password, Google OAuth) |
| Database | Neon Postgres, Drizzle ORM + drizzle-kit migrations, pgvector |
| Files | Neon Object Storage (S3 API, AWS SDK v3, presigned URLs) |
| Queue | Postgres `jobs` table, `FOR UPDATE SKIP LOCKED` |
| ML (Python 3.11, uv workspace) | diffusers 0.43, PyTorch, SDXL + InstantID, InsightFace (ArcFace), OpenCV SFace, CLIP, onnxruntime, psycopg 3, structlog |
| Video | ffmpeg (libx264, zoompan); LTX-Video 0.9.8 2B distilled |
| Speech + talking head | Windows SAPI (placeholder), Kokoro-82M, Ditto |
| GPU | Laptop RTX 4050 6 GB (local worker); Modal L4 for real models (test only) |
| Hosting | Vercel (web), Neon (Postgres + files) |
| Tests + CI | pytest, Playwright, Vitest, Storybook play tests, node:test, GitHub Actions |

---

## Local setup

Built and tested on Windows 11. The worker's service scripts are PowerShell.

**You need:** Node 24+, pnpm 10.27, [uv](https://docs.astral.sh/uv/) (it installs Python 3.11), a Neon project with Postgres and Object Storage, and an NVIDIA GPU with 6 GB+ for images. Photo checks and the video placeholder run on the CPU. Videos need ffmpeg with libx264 on `PATH`. Google sign-in and Modal are optional.

1. **Clone and install.**
   ```bash
   git clone https://github.com/LuckyGoyal039/Clipcart.git
   cd Clipcart
   pnpm install
   ```
2. **Create the env file.** Copy `.env.example` to `.env.local` and fill in the values. Never commit it. The variable names:
   - Database: `DATABASE_URL` (the pooled Neon string)
   - Auth: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`; optional `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` (both or neither; see [docs/runbooks/google-oauth.md](docs/runbooks/google-oauth.md))
   - Storage: `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`
   - Worker: `WORKER_MODE` (`local`), `MODAL_WAKE_URL`, `MODAL_WAKE_TOKEN` (empty in local mode)
   - Guards: `GENERATION_ENABLED`, `DAILY_BUDGET_USD`; `VIDEO_ENABLED` on the V2 branch

   In the bucket's CORS settings, allow browser uploads (PUT) from your app's origin, for example `http://localhost:3000`.
3. **Create the tables.**
   ```bash
   pnpm --filter web db:migrate
   ```
4. **Set up the Python workspace.** Keep the venv outside the repo (OneDrive and long Windows paths break it):
   ```powershell
   $env:UV_LINK_MODE = "copy"
   $env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv"
   cd python
   uv sync --frozen
   uv run --frozen --offline pytest        # fast tier: no network, no weights, no GPU
   ```
5. **Download the model weights** (free, pinned and hash-checked; about 12 GB with the diffusion weights):
   ```powershell
   uv run --frozen clipcart-m0 fetch-local --with-diffusion
   ```
6. **Set up the GPU worker.** It has its own lock file for the CUDA build of PyTorch:
   ```powershell
   cd local_gpu
   $env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv-gpu"
   uv sync --frozen
   .\start-worker.ps1                      # loads models once (about 1 min), then polls every 2 s
   ```
   For auto-start at logon, pause and logs, see [docs/runbooks/local-worker-ops.md](docs/runbooks/local-worker-ops.md).
7. **Start the web app.**
   ```bash
   pnpm --filter web dev                   # http://localhost:3000
   ```
   Sign up, create a character, upload 10–20 photos of one consenting person, wait for the photo check, then generate.
8. **Optional extras.**
   ```bash
   pnpm --filter web storybook             # design system on http://localhost:6006
   pnpm --filter web test:unit             # Vitest
   pnpm --filter web test:e2e              # Playwright API tests + quick UI flow (no GPU needed)
   ```
   The bench has its own runbook in [python/bench/README.md](python/bench/README.md). Switching images to the Modal worker is in [docs/runbooks/modal-cutover.md](docs/runbooks/modal-cutover.md).

---

## Project structure

```
clipcart/
├─ apps/web/                Next.js 16 app
│  ├─ src/app/              pages and /api/v1 route handlers
│  ├─ src/components/ds/    design system components and their stories
│  ├─ src/server/           auth, db, storage, guards, housekeeping, account erasure
│  ├─ src/db/               Drizzle schema and SQL migrations
│  └─ e2e/                  Playwright suites
├─ python/                  uv workspace, Python 3.11
│  ├─ core/                 SDXL + InstantID engine, face checks, scoring, video plug-ins (V2)
│  ├─ worker/               M0 command line and the Modal image worker (built, switched off)
│  ├─ bench/                clipcart-bench: subjects, calibration, runs, reports, publishing
│  ├─ local_gpu/            laptop worker: claim loop, sweeper, heartbeat, Windows service scripts
│  └─ real_models/          Modal app for LTX-Video, Kokoro and Ditto (branch real-models-modal)
├─ docs/                    requirements, system design, architecture, OpenAPI spec, runbooks
├─ scripts/                 CI and demo helpers
└─ .github/workflows/       CI
```

## Docs

- [Architecture walkthrough](docs/architecture.md)
- [System design and decisions](docs/02-system-design.md)
- [Requirements research](docs/01-requirements-research.md)
- [API spec (OpenAPI 3.1)](docs/api/openapi.yaml)
- [Developer commands](docs/runbooks/developer-commands.md): M0 command line, test tiers, web test commands
- Runbooks: [CI](docs/runbooks/ci.md), [laptop worker](docs/runbooks/local-worker-ops.md), [Google sign-in](docs/runbooks/google-oauth.md), [Modal cut-over](docs/runbooks/modal-cutover.md)
- [Demo recording script](docs/demo-script.md)

---

## Licences and notices

No model weights are stored in this repository. They are downloaded at pinned revisions and checked by hash. Full details are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

| Model | Licence | What it means here |
|---|---|---|
| SDXL base 1.0 | CreativeML Open RAIL++-M | Use restrictions apply. Weights are not redistributed |
| InstantID checkpoints | Hugging Face card says Apache-2.0, but the authors' README says "for research purposes only" | Treated as research-only, non-commercial |
| InsightFace models (antelopev2, buffalo_l; also Ditto's `det_10g` face detector) | Non-commercial research only (InsightFace code is MIT) | Fine for a portfolio demo. Not for commercial use |
| LTX-Video 0.9.8 2B distilled | LTX-Video Open Weights License 0.X | Free for entities under $10M revenue. AI output must be labelled |
| Kokoro-82M | Apache-2.0 (kokoro-onnx: MIT) | Its phonemizer (espeak-ng) is GPL-3.0 and runs only inside the Modal container |
| Ditto talking head | Apache-2.0 (code and weights) | Its InsightFace detector is non-commercial |
| IP-Adapter (bench subject maker), SFace, CLIP | Apache-2.0, Apache-2.0, MIT | Bench only |
| Windows SAPI voices | Part of Windows | Used through the OS, not redistributed |

The bench uses synthetic people only. Real people need a consent checkbox, and their face data is hard-deleted with their account.

ClipCart's own licence: TBD.
