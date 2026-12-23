# ClipCart

[![CI](https://github.com/LuckyGoyal039/Clipcart/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/LuckyGoyal039/Clipcart/actions/workflows/ci.yml?query=branch%3Adev)

A Higgsfield-style studio that keeps one person's face the same across AI images and videos, and measures how well it does it.

<!-- DEMO: replace this block with the recording, e.g. ![ClipCart demo](docs/media/demo.gif) or a linked mp4. Script: docs/demo-script.md -->
> **Demo video: TBD.** A 2-minute recording is planned. The script is in [docs/demo-script.md](docs/demo-script.md).

ClipCart is a portfolio project: an engineering exercise, not a business. It runs on free tiers plus a Modal GPU budget of $16/month for production and $10/month for development. Nothing runs, and nothing is billed, while nobody is using it.

---

## What it does

| Version | Feature | Status |
|---|---|---|
| **V1 images** | Create a character from 10–20 photos (with a consent checkbox), up to 5 characters per user | Merged |
| | Automatic photo check: no face, several faces, face too small, too blurry, duplicate, different person. Up to 5 photos are held out for scoring | Merged |
| | Generate with SDXL + InstantID (or plain SDXL as a baseline), 1–4 images per request | Merged |
| | Every image gets an ArcFace identity score against the held-out photos, with time and cost | Merged |
| | Test bench (`clipcart-bench`) with synthetic people, fixed prompts and seeds, a calibrated threshold and bootstrap confidence intervals; public leaderboard page | Merged. First run published on the dev site; production gets it with the next release |
| | Sign-in with email + password or Google; account deletion that removes face data and files | Merged |
| | Housekeeping: stuck-job sweeps, lazy expiry, orphan-file cleanup, a worker status badge | Merged |
| | Security: cross-origin API writes refused, forged cursors refused, upload URLs signed with the declared type and size, security headers | Merged |
| | Next.js 16 web app on its own design system (47 components) with Storybook | Merged |
| **V2 image → video** | "Animate" a generated image or an accepted photo into a 3–5 s clip, through a plug-in engine interface | Merged |
| | Placeholder engine: ffmpeg Ken Burns zoom/pan on a CPU | Merged |
| | Real engine: LTX-Video 0.9.8 2B distilled on a Modal L4 | Merged as an opt-in engine |
| **V3 video controls** | 18 camera presets, an intensity slider, start + end frame | In progress (built on branch `video-v3`, in hostile testing, no PR yet) |
| **V4 talking avatar** | Type a script, pick a voice, get a talking-head clip with sound | In review ([PR #32](https://github.com/LuckyGoyal039/Clipcart/pull/32)) |
| | Placeholders: a test-tone voice + an ffmpeg waveform clip (Windows SAPI voices for local tests) | In review (PR #32) |
| | Real models: Kokoro-82M speech + Ditto talking head on Modal | Merged as opt-in engines; wired into the talking flow by PR #32 |
| **Long story** | Up to 36 scenes / 3 min: storyboard keyframes, cut / dissolve / continue joins, a coherency score | Built on the `lv-*` branches, not merged yet |
| **LoRA** | Per-character LoRA training on Modal, and the LoRA / LoRA + InstantID methods | In review ([PR #27](https://github.com/LuckyGoyal039/Clipcart/pull/27); needs one real training run before merge) |
| **Cloud-first** | Every job runs on Modal; the laptop worker is gone from the product | In review ([PR #33](https://github.com/LuckyGoyal039/Clipcart/pull/33)); measured on the dev deployment |

"Merged" means merged into `dev`.

---

## Architecture

Cloud-first ([PR #33](https://github.com/LuckyGoyal039/Clipcart/pull/33), in review): every job runs on Modal, in development and in production. There is no laptop worker, not even as a fallback.

```mermaid
flowchart LR
  B["Browser"] -->|"pages + /api/v1"| W["Next.js 16 on Vercel"]
  B -->|"presigned PUT / GET"| S[("Backblaze B2 (S3 API)<br/>photos, images, videos")]
  W -->|"1. insert row + job<br/>in one transaction"| Q[("Neon Postgres<br/>jobs table = the queue")]
  W -->|"2. POST wake<br/>bearer token"| K["Modal wake endpoint"]
  K -->|"spawn each pool<br/>that has work"| P
  T["Modal sweep<br/>cron safety net"] -->|"spawn"| P
  subgraph P["Modal worker pools, scale to zero"]
    G["run_gpu<br/>L4: images"]
    A["run_analyze<br/>CPU: photo checks"]
    V["run_media<br/>CPU + ffmpeg: videos"]
    L["train_worker<br/>A10: LoRA"]
  end
  P -->|"3. claim: FOR UPDATE SKIP LOCKED"| Q
  P -->|"4. upload results"| S
  V -->|"LTX-Video call"| R["clipcart-real-models<br/>L4"]
  B -->|"poll status"| W
```

1. The browser uploads photos straight to object storage with presigned URLs. The web app never proxies file bytes. Production storage is Backblaze B2 through the S3 API (Neon Object Storage was the original choice; it moved on 2026-12-11 after a quota error).
2. A request (photo upload, generate, animate) inserts a row and a `jobs` row in one transaction.
3. The web app then POSTs the Modal wake endpoint. In one query it counts the runnable jobs of each pool, and it spawns every pool that has work. A status poll re-wakes anything still queued after 60 s. A scheduled sweep (every 30 min in production, every 120 min in dev) is only the safety net.
4. A pool claims the oldest due job with `FOR UPDATE SKIP LOCKED`, runs it, writes `stage` and `progress`, uploads the result and marks the job done. It keeps claiming until the queue is empty, then scales to zero.
5. The UI polls the row until it is finished.

The deeper walkthrough, with the job state machine, the video pipeline and the real-model path, is in [docs/architecture.md](docs/architecture.md).

---

## Key engineering decisions

**The queue is a Postgres table.** Jobs live in a `jobs` table and workers claim them with `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1)`. Why: the app already needs Postgres, so there is no Redis or SQS to run, pay for or keep in sync. The job row and the user's request row are written in one transaction, so a job can never point at a missing row. Retries use `run_after = now() + 30 s × 2^attempts`, with 3 attempts. Advisory locks keep two photo checks of the same character from running at once.

**Wake on enqueue, scale to zero.** Each Modal pool starts only when the wake endpoint (or the safety-net sweep) sees work for it, drains the queue, and stops. There is no keep-warm anywhere, so idle costs $0. The price is a cold start: about 30 s of model loading before the first image.

**Models are plug-ins behind a fixed interface.** A video engine implements `plan(...)` and `make_video(image, prompt, settings, out_path, ctx)`. V4 adds `speak(...)` and `animate_talking(image, wav, ...)`. The worker does everything around the engine: download, image prep, ffprobe checks, poster, upload and DB writes. One setting (`CLIPCART_VIDEO_ENGINE`) picks the engine. Why: the model is the part most likely to change. Swapping Ken Burns for LTX-Video changed no worker, DB, API or UI code.

**Placeholder first.** Each new feature shipped end to end with an instant CPU placeholder (ffmpeg Ken Burns, a test-tone voice) before any real model. Why: the pipeline, the API, the UI and the failure handling could be built and hostile-tested in seconds per job, without waiting on a GPU or spending money.

**Provisional calibration, on the record.** The bench's identity threshold (tau) is set at a 1 % false-accept rate on synthetic people. The gate requires a tau confidence interval no wider than 0.08. The measured widths were 0.100 (ArcFace) and 0.087 (SFace), and they did not shrink from 30 to 42 identities. Instead of loosening the gate, the owner accepted tau as provisional. The file records the reason, the date and the failed checks, `passed` stays `false`, and the leaderboard shows a "Provisional threshold" note.

**Off the laptop.** Images first ran on a laptop RTX 4050 (6 GB) that polled the queue. One night the laptop slept, the DB connection died, and the worker never came back. Fixes followed: TCP keepalives, bounded reconnects, sleep detection, an honest heartbeat, and giving back orphaned jobs, which brought it back within about a minute. But a product cannot depend on a laptop being awake. With wake-on-enqueue pools that cost nothing when idle, the laptop's only advantage was gone, so it was removed from the product. Its remaining scripts are deleted after production has run on Modal for 7 days.

**Cost guards.** Cloud GPU spend is capped at several layers:
- The Modal workspace has a hard limit of $29/month. Inside it, production gets $16/month ($0.60/day) and dev gets $10/month ($1.50/day).
- The same budget sums over the `usage_events` ledger are checked in three places. The web app refuses new work (429 `GLOBAL_DAILY_BUDGET` / `GLOBAL_MONTHLY_BUDGET`, and the Generate button is disabled first). Wake and sweep do not spawn. Each pool re-checks before every claim. Waiting jobs fail with `BUDGET_EXHAUSTED`.
- A video also needs $0.10 of headroom (`VIDEO_RESERVE_USD`). A LoRA training reserves its worst-case cost before it is queued.
- A kill switch (`ops pause --env …`) fails waiting jobs with `SERVICE_PAUSED`, and the API answers 503 until `resume`.
- Every pool runs at most 1 container, with no keep-warm and a short scale-down (60 s on the GPU, 30 s on the CPU pools). Real-model classes have no retries and strict timeouts (LTX 420 s, Ditto 900 s, Kokoro 300 s). On a deadline, a stop or Ctrl-C, the caller cancels the remote call, so the GPU stops billing.
- A container refuses a Secret whose environment does not match its own, so a dev deploy can never use production credentials.
- Per-user caps: 50 images and 10 videos a day, 3 queued or running generations, 2 queued or running videos, 5 characters.

---

## Measurements

### Cloud jobs (Modal dev deployment, 2026-12-09)

Measured end to end through the real web app, from a cold container:

| Job | Time | Cost |
|---|---|---|
| Photo check (CPU pool) | 18 s from upload to "accepted" | $0.00017 |
| One 1024 px image (L4 pool) | 82 s from clicking Generate: 29 s model load + 26 s run | $0.0158 for the attempt; $0.038 including the container's boot and 60 s idle tail |
| Ken Burns video (media pool) | 20 s | $0.00013 for the attempt; $0.0036 including the container |
| LTX-Video clip (media pool → real-models L4) | 90 s, of which the LTX run is 64 s | $0.041 of L4 + $0.0024 of CPU |

The whole cloud-first test, including weight downloads, image builds and every real run, cost about $0.16 on Modal billing, against a $6 cap.

### Test bench (quick run `quick-2026-12-09`, Modal L4)

4 synthetic subjects × 8 prompts × 2 seeds × 2 methods = 128 images at draft settings (768 px, 16 steps). 128 of 128 succeeded, in about 20 min including model load. The bench's Modal spend was $0.39 ($0.34 for the quick run itself).

| Method | Identity pass rate (95 % CI) | ArcFace mean | CLIP score | Copies the reference pose | Face detected | s / image (L4) |
|---|---|---|---|---|---|---|
| **InstantID** | **95.3 %** (84.3–100) | 0.614 | 22.9 | 98.4 % | 100 % | 8.45 |
| Prompt only (SDXL, no face lock) | 1.6 % (0–6.3) | 0.174 | 27.3 | 0 % | 79.7 % | 5.54 |

- InstantID minus prompt-only: identity pass rate **+0.94** (CI +0.81 to +1.00), ArcFace +0.44 (CI +0.31 to +0.57), CLIP −4.4 (CI −6.0 to −2.6). InstantID keeps the face but follows the prompt less.
- InstantID puts the face on the reference photo's pose in 98 % of images, so the run flags it as copying the reference.
- Flags shown with the run: `few_subjects` (4 people, so the intervals are optimistic) and `provisional_calibration`.
- Intervals come from a crossed, paired bootstrap over subjects and prompts. Every method runs on the same subjects, prompts and seeds.

| Calibration and subjects (laptop RTX 4050) | Value |
|---|---|
| Calibration pool | 48 synthetic identities made, 42 usable; 42 genuine and 6,888 impostor scores |
| ArcFace tau at 1 % FAR | 0.4885 (95 % CI 0.4295–0.5293, width 0.100) |
| SFace tau at 1 % FAR | 0.6200 (95 % CI 0.5673–0.6547, width 0.087) |
| Status | Provisional (gate limit 0.08), accepted by the owner on 2026-12-09 |
| Frozen subjects (`subjects-v1`) | 7 synthetic people, 14 photos each; 12 candidates were made and 7 passed the gates |
| Prompt set v1 | 24 prompts in 8 categories, frozen by a lock file |

Two lessons from building it:
- The first calibration recipe asked SDXL for 2×2 "character reference sheets". It drew grids of tiny faces or grey busts, and only 1 of 11 sheets was usable. The recipe changed to one seed face plus 4 IP-Adapter sibling photos per identity.
- SDXL plus the InstantID ControlNet does not fit in 6 GB. Whole-model CPU offload spilled into shared memory (over 15 min per image). Leaf-level group offload brought it to 64 s per warm 768 px image at 1.6 GB peak. The same fix took a bench render from about 280 s to about 37 s.

### Real-model test session (2026-12-09)

| Run | Measured |
|---|---|
| LTX-Video 2B distilled, warm L4: 3 s at 768×448 / 5 s at 768×768 | 5.7 s / 18.0 s |
| LTX-Video start + end frame, 4 s at 576×576 | 8.5 s |
| Kokoro-82M on 2 CPUs | 2.9–3.1 s for about 5 s of audio |
| Ditto on L4 | 15.6–17.1 s for 5.0–5.5 s clips |
| Whole session (weights, deploys, smoke tests, clips) | about $0.27 of a $15 cap |

### Testing

Test cases defined in the source on `dev` (parametrized tests and loops add more at run time):

| Suite | Count |
|---|---|
| Python (pytest): core 466, worker 228, bench 390, local_gpu 593 | 1,677 test functions |
| Playwright (API, browser flows, real worker, leaderboard, Google sign-in, hardening) | 909 tests in 89 spec files |
| Vitest unit tests | 162 tests in 20 files |
| Storybook interaction tests (light, dark, reduced motion, with axe accessibility checks) | 146 play functions in 65 story files |
| node:test (Google sign-in and env checks) | 95 tests |

**Hostile testing.** Before a feature merges, testers who did not build it try to break it: the same request sent twice in parallel, a source image deleted before the render, a worker killed mid-job, forged pagination cursors, 1,000-character prompts, phone widths. A feature merges only when real failures are under 5 % of each tester's checks (V2 video: 2.3 %, all fixed). Confirmed bugs are fixed in place, and the testers' checks stay as permanent suites (for example `ai_worker/local_gpu/tests/hostile_h1/` and `apps/web/e2e/leaderboard-hardening/`). Bugs this caught include:
- parallel requests with one `Idempotency-Key` returned a 500 instead of a replay;
- `GREATEST(0, NULL)` is `0` in Postgres, so the cloud worker read an empty queue as "a job is due now" and would have kept a GPU loaded until its drain limit;
- the heartbeat kept saying "online" while the job loop had lost the database.

CI (GitHub Actions) runs lint, typecheck, the Next.js build, the Storybook build and the offline Python suites on every pull request. Tests that need Neon or Modal run on demand; the paid Modal tests need an explicit opt-in.

---

## Tech stack

| Part | Choice |
|---|---|
| Web + API | Next.js 16.5 (App Router), React 19.3, TypeScript, zod 4 |
| UI | Tailwind CSS 4, Radix UI, own design system, Storybook 10 with the a11y addon |
| Auth | Better Auth (email + password, Google OAuth) |
| Database | Neon Postgres, Drizzle ORM + drizzle-kit migrations, pgvector |
| Files | Backblaze B2 in production since 2026-12-11, through the S3 API (AWS SDK v3, presigned URLs); Neon Object Storage before that |
| Queue | Postgres `jobs` table, `FOR UPDATE SKIP LOCKED`, wake-on-enqueue |
| ML (Python 3.11, uv workspace) | diffusers 0.43, PyTorch, SDXL + InstantID, InsightFace (ArcFace), OpenCV SFace, CLIP, onnxruntime, peft (LoRA), psycopg 3, structlog |
| Video | ffmpeg (libx264, zoompan); LTX-Video 0.9.8 2B distilled |
| Speech + talking head | Kokoro-82M, Ditto; test-tone and Windows SAPI placeholders |
| GPU | Modal: L4 (images, LTX-Video, Ditto), A10 (LoRA training), CPU pools for photo checks and ffmpeg |
| Hosting | Vercel (web), Neon (Postgres), Backblaze B2 (files), Modal (workers) |
| Tests + CI | pytest, Playwright, Vitest, Storybook play tests, node:test, GitHub Actions |

---

## Local setup

These steps run the web app locally against a Neon dev branch and the Modal `dev` environment. They describe the cloud-first setup from PR #33. Until it merges, `dev` still runs jobs on the laptop worker ([older steps](docs/runbooks/local-worker-ops.md)).

**You need:** Node 24+, pnpm 10.27, [uv](https://docs.astral.sh/uv/) (it installs Python 3.11), a Neon project with Postgres and Object Storage, and a Modal account with the Modal CLI logged in. Google sign-in is optional. Commands are PowerShell on Windows, the owner's platform.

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
   - Worker: `WORKER_MODE` (`modal`), `MODAL_WAKE_URL`, `MODAL_WAKE_TOKEN` (both filled after step 6)
   - Guards: `GENERATION_ENABLED`, `VIDEO_ENABLED`, `DAILY_BUDGET_USD`, `MONTHLY_BUDGET_USD`, `LORA_ENABLED`

   In the bucket's CORS settings, allow browser uploads (PUT) from your app's origin, for example `http://localhost:3000`.
3. **Create the tables.**
   ```bash
   pnpm --filter web db:migrate
   ```
4. **Set up the Python workspace.** Keep the venv outside the repo (OneDrive and long Windows paths break it):
   ```powershell
   $env:UV_LINK_MODE = "copy"
   $env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv"
   cd ai_worker
   uv sync --frozen
   uv run --frozen --offline pytest        # fast tier: no network, no weights, no GPU
   ```
5. **Fetch the weights into Modal (paid, about $0.02 of CPU).** Weights go into a Modal Volume and never to the laptop:
   ```powershell
   $env:CLIPCART_ALLOW_PAID = "1"           # this shell only
   uv run --frozen python -m clipcart_worker.cloud.ops weights --confirm
   ```
   The real models (LTX-Video, Kokoro, Ditto) have their own fetch functions in `ai_worker/real_models/rm_app.py`. They are only needed for the opt-in real-model engines (for example `CLIPCART_VIDEO_ENGINE=ltx_modal`).
6. **Create the Modal Secret and deploy the dev workers.**
   ```powershell
   uv run --frozen python -m clipcart_worker.cloud.ops secret --env dev       # reads only the keys it needs; prints names only
   uv run --frozen python -m clipcart_worker.cloud.ops deploy --env dev --confirm
   ```
   The wake URL and token are saved to `%LOCALAPPDATA%\clipcart\modal-wake-dev.env`, outside the repo. Copy them into `MODAL_WAKE_URL` and `MODAL_WAKE_TOKEN` in `.env.local`.
7. **Start the web app.**
   ```bash
   pnpm --filter web dev                   # http://localhost:3000
   ```
   Sign up, create a character, upload 10–20 photos of one consenting person, wait for the photo check, then generate.
8. **Day to day.**
   ```powershell
   uv run --frozen python -m clipcart_worker.cloud.ops status --env dev   # kill switch, breakers, wake URL
   uv run --frozen python -m clipcart_worker.cloud.ops pause  --env dev   # kill switch on
   uv run --frozen python -m clipcart_worker.cloud.ops stop   --env dev   # stop the apps
   pnpm --filter web storybook                                           # design system on http://localhost:6006
   pnpm --filter web test:unit                                           # Vitest
   ```

The full deploy guide, including production, is [docs/runbooks/modal-environments.md](docs/runbooks/modal-environments.md) (PR #33). The bench has its own runbook in [ai_worker/bench/README.md](ai_worker/bench/README.md).

---

## Project structure

```
clipcart/
├─ apps/web/                Next.js 16 app
│  ├─ src/app/              pages and /api/v1 route handlers
│  ├─ src/components/ds/    design system components and their stories
│  ├─ src/server/           auth, db, storage, guards, wake, housekeeping, account erasure
│  ├─ src/db/               Drizzle schema and SQL migrations
│  └─ e2e/                  Playwright suites
├─ ai_worker/               uv workspace, Python 3.11
│  ├─ core/                 SDXL + InstantID engine, face checks, scoring, video and talking plug-ins, remote calls
│  ├─ worker/               Modal app: wake, sweep, the worker pools, ops commands; M0 command line
│  ├─ bench/                clipcart-bench: subjects, calibration, runs, reports, publishing, Modal runner
│  ├─ real_models/          Modal app for LTX-Video, Kokoro and Ditto
│  └─ local_gpu/            the shared job loop and handlers the Modal pools run; laptop-only scripts retire after the switch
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
- Runbooks: [Releasing to production](docs/runbooks/release.md), [CI](docs/runbooks/ci.md), [Google sign-in](docs/runbooks/google-oauth.md), [laptop worker (being retired)](docs/runbooks/local-worker-ops.md), [Modal cut-over (history)](docs/runbooks/modal-cutover.md)
- [Demo recording script](docs/demo-script.md)

---

## Third-party models and notices

No model weights are stored in this repository. They are downloaded at pinned revisions, into Modal Volumes, and checked by hash. Full details are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

| Model | Licence | What it means here |
|---|---|---|
| SDXL base 1.0 | CreativeML Open RAIL++-M | Use restrictions apply. Weights are not redistributed |
| InstantID checkpoints | Hugging Face card says Apache-2.0, but the authors' README says "for research purposes only" | Treated as research-only, non-commercial |
| InsightFace models (antelopev2, buffalo_l; also Ditto's `det_10g` face detector) | Non-commercial research only (InsightFace code is MIT) | Fine for a portfolio demo. Not for commercial use |
| LTX-Video 0.9.8 2B distilled | LTX-Video Open Weights License 0.X | Free for entities under $10M revenue. AI output must be labelled |
| Kokoro-82M | Apache-2.0 (kokoro-onnx: MIT) | Its phonemizer (espeak-ng) is GPL-3.0 and runs only inside the Modal container |
| Ditto talking head | Apache-2.0 (code and weights) | Its InsightFace detector is non-commercial |
| IP-Adapter (bench subject maker), SFace, CLIP | Apache-2.0, Apache-2.0, MIT | Bench only |
| Windows SAPI voices | Part of Windows | Local tests only, not redistributed |

The bench uses synthetic people only. Real people need a consent checkbox, and their face data is hard-deleted with their account.

## License

TBD by owner. Until a licence file is added, no licence is granted for ClipCart's own code.
