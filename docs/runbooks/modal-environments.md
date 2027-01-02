# Runbook: deploy the workers to Modal (dev and prod)

Every ClipCart job runs on Modal, in development and in production. There is no laptop worker, not even as a
fallback. One Modal app, `clipcart-worker`, is deployed into two Modal **environments**:

| Stage | Modal environment | Database | Secret | Wake URL |
|---|---|---|---|---|
| development | `dev` | dev (Neon) | `clipcart` in `dev` | `https://<workspace>-dev--clipcart-wake.us-east.modal.run` |
| production | `main` | prod (Neon) | `clipcart` in `main` | `https://<workspace>--clipcart-wake.us-east.modal.run` |

The weights live once, in the `main` environment (Volumes `clipcart-weights` and `clipcart-rm-weights`); the dev
deployment mounts them from there. `ops deploy` also deploys the real-models app (`clipcart-real-models`: LTX
video (2B on an L4; 13B on an L40S and LTX-2.5 on an H100 for story videos whose model is `ltx_13b` / `ltx_2_5`),
Kokoro voice, Ditto talking head,
LatentSync lip-sync) into the same environment.

What runs where (idle costs $0: no keep-warm anywhere, every pool scales to zero):

| Function | Runs on | Jobs | Notes |
|---|---|---|---|
| `wake` | CPU 0.25, web endpoint | - | The web app POSTs here after every enqueue (images, photo checks, videos). Spawns each pool that has work, unless paused or over budget. |
| `run_gpu` | L4, max 1 container | `generate` | SDXL + InstantID. Cold start about 30 s model load; 60 s scaledown. |
| `run_analyze` | CPU 2 cores / 4 GiB | `analyze_photos` | Face check. Cold start a few seconds; 30 s scaledown. |
| `run_media` | CPU 2 cores + ffmpeg | `generate_video`, `generate_talking` | Videos: `CLIPCART_VIDEO_ENGINE` in the Secret, `kenburns` (default) or `ltx_modal` (calls `clipcart-real-models` on an L4). Talking: `CLIPCART_TTS_ENGINE` = `tones` (default) or `kokoro_modal` (Kokoro on a CPU container), and `CLIPCART_TALKING_ENGINE` = `audiopulse` (default) or `ditto_modal` (Ditto on an L4). Each real-model call is its own ledger row (its container's price + idle tail). SAPI never runs on Modal. |
| `sweep` | CPU 0.25, every 30 min (main) / 120 min (dev) | - | Safety net: stale jobs back to waiting, overdue jobs fail, control row for the badge, spawns. |
| `housekeep` | CPU, daily 03:17 UTC | - | Old pending uploads, old heartbeat rows, orphan files of deleted users (moved from the laptop sweeper). |

## Commands (one per environment)

All commands are PowerShell, from `ai_worker/`, with the workspace venv:

```powershell
cd ai_worker
$env:UV_LINK_MODE = "copy"
$env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv"
```

Deploy (paid gate in THIS shell only; the command prints the cost lines first):

```powershell
$env:CLIPCART_ALLOW_PAID = "1"
uv run --frozen python -m clipcart_worker.cloud.ops deploy --env dev  --confirm                 # development
uv run --frozen python -m clipcart_worker.cloud.ops deploy --env main --confirm --i-mean-prod   # production
```

Other commands (free, not gated):

```powershell
uv run --frozen python -m clipcart_worker.cloud.ops status --env dev            # kill switch, breakers, wake URL
uv run --frozen python -m clipcart_worker.cloud.ops pause  --env main --i-mean-prod   # kill switch ON
uv run --frozen python -m clipcart_worker.cloud.ops resume --env main --i-mean-prod   # kill switch OFF
uv run --frozen python -m clipcart_worker.cloud.ops stop   --env dev            # stop both apps (free)
uv run --frozen python -m clipcart_worker.cloud.ops costs                       # worst-case numbers
```

`pause` makes every waiting job fail at once with `SERVICE_PAUSED`, the badge says "Paused by the owner" and
POST /generations answers 503 until `resume`. Spend is watched with `modal billing report --for today -r h`.

## Secrets (never typed, never printed)

`ops secret` builds the Secret `clipcart` of an environment from an env file. It reads ONLY these keys from the
file and prints key names only: `DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`, `S3_BUCKET` (plus `DAILY_BUDGET_USD` / `MONTHLY_BUDGET_USD` when present). It adds
`MODAL_WAKE_TOKEN` (a new random token, or the one already saved), `CLIPCART_ENV` (`dev` / `prod`) and, when
asked, `CLIPCART_VIDEO_ENGINE` (`--video-engine`), `CLIPCART_TTS_ENGINE` (`--tts-engine tones|kokoro_modal`),
`CLIPCART_TALKING_ENGINE` (`--talking-engine audiopulse|ditto_modal`) and (dev only) `CLAIM_EMAIL_LIKE`. The
Secret is rebuilt every time: pass every engine flag you want again (an omitted one falls back to its default). The wake token and, after a deploy, the wake
URL are saved in `%LOCALAPPDATA%\clipcart\modal-wake-<env>.env` (outside every repo) for the web app.

A container refuses to run when the Secret's `CLIPCART_ENV` does not match its environment, so a dev deploy can
never use production credentials (and `CLAIM_EMAIL_LIKE` is refused in production).

```powershell
uv run --frozen python -m clipcart_worker.cloud.ops secret --env dev                       # from the repo's .env.local
uv run --frozen python -m clipcart_worker.cloud.ops secret --env main --i-mean-prod --env-file <prod values file>
```

Dev while other tools still share the dev database: `--claim-email-like "e2e-cf-%@test.clipcart.local"` makes
the dev worker count, claim and fail ONLY jobs of matching users. Run `ops secret --env dev` again without it
when the dev deployment should serve every dev user.

## Environment variable NAMES

Web app (Vercel project `clipcart`, Production; and `.env.local` for a local dev server):

| Name | Prod value | Dev value |
|---|---|---|
| `WORKER_MODE` | `modal` (the default) | `modal` |
| `MODAL_WAKE_URL` | from `modal-wake-main.env` | from `modal-wake-dev.env` |
| `MODAL_WAKE_TOKEN` | from `modal-wake-main.env` | from `modal-wake-dev.env` |
| `MODAL_PROXY_TOKEN_ID`, `MODAL_PROXY_TOKEN_SECRET` | a Modal proxy auth token (prod wake endpoint has proxy auth on) | unset (dev deploys without proxy auth) |
| `DAILY_BUDGET_USD` | `0.60` | `1.50` |
| `MONTHLY_BUDGET_USD` | `16` | `10` |
| `CLIPCART_VIDEO_ENGINE` | same as the Modal Secret (`kenburns` unless you chose `ltx_modal`) | same as the dev Secret |
| `VIDEO_RESERVE_USD` | unset (defaults to $0.33 with `ltx_modal`, else $0.10) | unset |
| `CLIPCART_TALKING_ENGINE` | same as the Modal Secret (`audiopulse` unless you chose `ditto_modal`) | same as the dev Secret |
| `TALKING_RESERVE_USD` | unset (defaults to $0.46 with `ditto_modal`, else $0.10) | unset |
| `TALKING_ENABLED` | `true` when talking videos should be on | `true` |

A Vercel production deploy (`VERCEL_ENV=production`) refuses to boot in modal mode without `MODAL_WAKE_URL`,
`MODAL_WAKE_TOKEN` and the proxy pair `MODAL_PROXY_TOKEN_ID` / `MODAL_PROXY_TOKEN_SECRET` (the prod wake endpoint has
proxy auth on, so without the pair every wake gets a 401, which the app logs as an error). Elsewhere the app boots
without them and logs once; jobs then start only on the sweep.
A production build now fails if these are missing (`next build` checks the same rules and lists the missing names, never values), so the release's `build` job fails, nothing is promoted and the previous deployment keeps serving.

**Why dev deploys without proxy auth:** a Modal proxy auth token can only be created in the Modal dashboard (there
is no CLI or SDK call for it), and every local dev server would need the pair. The dev wake endpoint still needs the
bearer token (`MODAL_WAKE_TOKEN`, 48 random bytes, compared in constant time), only reaches the dev database, and a
wake can only start containers for jobs that exist. To turn it on for dev too: create a proxy token, put the pair in
your dev env, and deploy with `ops deploy --env dev --confirm --proxy-auth on`.

Modal Secret `clipcart` (one per environment): `DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `MODAL_WAKE_TOKEN`, `DAILY_BUDGET_USD`, `MONTHLY_BUDGET_USD`,
`CLIPCART_ENV`, optional `CLIPCART_VIDEO_ENGINE`, `CLIPCART_TTS_ENGINE`, `CLIPCART_TALKING_ENGINE`, optional (dev
only) `CLAIM_EMAIL_LIKE`.
Keep the two budgets equal on both sides: the web refuses new work, the worker stops claiming.

## Budgets

The Modal workspace has a hard limit of $29/month ($30 free credits). Inside it: prod $16/month and $0.60/day,
dev $10/month and $1.50/day. All three sides use the same sums over `usage_events` (every pool, every user):
the web refuses new work (429 `GLOBAL_DAILY_BUDGET` / `GLOBAL_MONTHLY_BUDGET`, `Me.capacity` disables
Generate, Animate and Train first), wake and sweep do not spawn, a drain stops claiming, and waiting jobs (LoRA
trainings too) fail with `BUDGET_EXHAUSTED`; the owner's pause fails them with `SERVICE_PAUSED`.
Reserves keep costly work from starting on the last cents: a video is queued only while (videos queued or running
+ 1) x the video reserve (a talking video counts at the talking reserve) plus every in-flight training's reserve fits, the media pool claims a video only while one
worst-case clip of its engine fits (about $0.33 with `ltx_modal`), and a training needs its preset's reserve.
LoRA training has its own breaker (`breaker:train`): a training that cannot load its models never stops images.
Waiting video and talking jobs fail after 30 minutes (`TIMEOUT`), both on the web (lazy expiry) and in the sweep.

Measured on the dev deployment (2026-12-09): a photo check about $0.0002 (18 s from upload to "accepted", cold);
one 1024 px image about $0.016 for the attempt (29 s model load + 26 s run on a cold L4), about $0.04 of ledger
including the container's boot and 60 s idle tail; about 80 s from clicking Generate to the image (cold).

## Owner steps for PRODUCTION (do these yourself; nothing here was run against prod)

1. Prod migrations: the release pipeline runs them, not you ([release.md](release.md)). Merging `dev` -> `main`
   builds a staged deployment, waits for your **Approve**, runs `db:migrate` on the prod DB, and only then puts the
   new code on the domain. Never migrate prod by hand. The migration guard (CI) checks that the journal lists every
   migration with `when` rising, because drizzle skips one whose `when` is older than the last applied one.
2. Make a file with the PRODUCTION values (outside the repo): `DATABASE_URL` (prod pooled URL), the prod `S3_*`.
3. Create the prod Secret:
   `uv run --frozen python -m clipcart_worker.cloud.ops secret --env main --i-mean-prod --env-file <that file>`
   (add `--video-engine ltx_modal` only if you want LTX videos in prod, and `--tts-engine kokoro_modal
   --talking-engine ditto_modal` for the real voice and talking head), then delete the file.
4. In the Modal dashboard (Settings -> Proxy Auth Tokens) create a proxy token for the wake endpoint.
5. Deploy: `$env:CLIPCART_ALLOW_PAID = "1"` then
   `uv run --frozen python -m clipcart_worker.cloud.ops deploy --env main --confirm --i-mean-prod`.
   Once, for the "LTX 13B" choice of story videos (with `ltx_modal`): download its weights into the Volume
   (~48 GB in, 38.1 GB stored; done 2026-12-28 in 152 s of a CPU container, about $0.05; it skips when READY.json exists):
   `$env:CLIPCART_REAL_MODELS = "1"` then `modal run --env main ai_worker/real_models/rm_app.py::fetch_ltx13`.
   Until then the 13B class answers ENGINE_UNAVAILABLE (weights_missing), so such a video's scenes come out as Ken Burns.
   Once, for the "LTX 2.5" choice (the same way): LTX-2.5 is a gated Hugging Face repo, so first, on huggingface.co,
   open `Lightricks/LTX-2.5-Diffusers`, accept its licence, and make a read token (Settings -> Access Tokens). Then
   (~70 GB, not run yet): `$env:CLIPCART_REAL_MODELS = "1"`, `$env:HF_TOKEN = "<the token>"`, then
   `modal run --env main ai_worker/real_models/rm_app.py::ltx25`. The token is used for that download only.
6. In Vercel (Production) set the names in the table above: `MODAL_WAKE_URL` and `MODAL_WAKE_TOKEN` from
   `%LOCALAPPDATA%\clipcart\modal-wake-main.env`, the proxy token pair from step 4, `MONTHLY_BUDGET_USD=16`,
   `DAILY_BUDGET_USD=0.60`, `VIDEO_RESERVE_USD=0.10`; remove `WORKER_MODE=local` if it is set. Then release:
   Actions > **Release** > **Run workflow** on `main` (Vercel no longer redeploys `main` by itself).
7. Smoke: sign up on the live site, upload a photo (accepted within about 30 s), make one image (about 1-2 min
   cold). `uv run --frozen python -m clipcart_worker.cloud.ops status --env main --i-mean-prod` and
   `modal app logs --env main clipcart-worker` show what ran. The badge says "Cloud GPU on demand" when idle.
8. Stop the laptop worker for good (it is no longer needed anywhere).

Rollback: `ops pause --env main --i-mean-prod` (instant, keeps the app deployed) or `ops stop --env main`
(stops both apps; waiting jobs then fail on their own after 30 minutes).
