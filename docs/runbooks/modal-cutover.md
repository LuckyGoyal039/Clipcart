> **Superseded (cloud-first, 2026-12-09):** every job now runs on Modal in both stages, with one command per
> environment. Use [modal-environments.md](modal-environments.md). This page describes the old one-environment,
> GPU-only cutover with a laptop fallback and is kept for history only.

# Runbook: switch the GPU worker from the laptop to Modal (M3)

The Modal app `clipcart-worker` (`ai_worker/worker/src/clipcart_worker/cloud_app.py`) is built and tested with
fakes only. Nothing has been deployed and nothing costs money until you follow this page. Everything paid
sits behind **Gate G**: it only opens when `CLIPCART_ALLOW_PAID=1` is set **in your own shell** (never in a
file). Close the gate at the end by closing that shell.

What the app does once deployed:

| Function | Runs on | What it does |
|---|---|---|
| `wake` | CPU, web endpoint `clipcart-wake` | The web app POSTs here (Bearer token) after it queues a generation, and again every 60 s while a generation stays queued. Spawns `run_worker` when a job is runnable, the breaker is closed and today's spend is under `DAILY_BUDGET_USD`. |
| `run_worker` | one A10 (`max_containers=1`) | Loads the models once per container, then drains the `jobs` table with the laptop worker's own code. Writes one `usage_events` row per attempt plus container overhead. Extra wakes queue on the same container and return `empty`. |
| `sweep` | CPU, every 30 min | Resets `modal:` jobs stuck in `running` > 15 min, fails jobs still waiting 30 min after `run_after` (TIMEOUT), spawns the worker if needed. |

All commands below are PowerShell, from the repo root unless a step says otherwise.

```powershell
# Workspace venv (Modal CLI, cloud ops) - every step that says "workspace" uses this shell setup:
cd ai_worker
$env:UV_LINK_MODE = "copy"
$env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv"
```

## 1. Before you start (free)

1. Add the card in the Modal dashboard.
2. Set the Modal **workspace budget to $30** (Settings -> Usage and billing). This is the hard stop.
3. Log the CLI in (workspace): `uv run modal token new`.
4. Re-check prices: open modal.com/pricing and compare with `ai_worker/core/src/clipcart_core/pricing.py`
   (`RATES_DATE`, A10 per second, CPU core and memory). Update the file first if they changed.
5. Read the worst case (workspace, free, no gate needed):
   ```powershell
   uv run --frozen python -m clipcart_worker.cloud.ops costs
   ```
   Today's numbers: about $0.00034/s expected, worst single call about $1.05 (2520 s timeout + 120 s idle),
   worst overshoot past the daily budget about $0.55 (one 4-image job of up to 1260 s + idle tail).
   The timeout is sized for the largest generation: 4 images, each up to its 270 s soft deadline, claimed
   just before the worker stops claiming (1200 s into a call).
6. Open Gate G **in this shell only**:
   ```powershell
   $env:CLIPCART_ALLOW_PAID = "1"
   ```

## 2. Weights (only if the Volume is not READY)

If M0 already filled the `clipcart-weights` Volume, skip this. Otherwise (workspace, paid, about $0.10):

```powershell
uv run --frozen clipcart-m0 setup-weights --confirm-spend
```

## 3. The Secret `clipcart-dev` (free)

1. Make a wake token (do not paste it anywhere else):
   ```powershell
   uv run python -c "import secrets; print(secrets.token_urlsafe(48))"
   ```
2. Create the Secret **in the Modal dashboard** (Secrets -> Create -> Custom), not on the command line, so the
   values never land in shell history. Name: `clipcart-dev`. Keys:
   - `DATABASE_URL` (the pooled dev string, same as `.env.local`)
   - `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`
   - `MODAL_WAKE_TOKEN` (the token from step 1)
   - `DAILY_BUDGET_USD=1.00` (keep it equal to the web app's value)

## 4. Deploy (paid from here on)

0. Create the LoRA Volume once (workspace, free; the app declares it with `create_if_missing=False`, so a deploy
   without it fails before anything runs):
   ```powershell
   uv run modal volume create clipcart-loras
   ```
   It stays empty until LoRA training is switched on (section 10). Deploying also creates `train_worker`; nothing
   spawns it while no `train_lora` job exists, and the web app creates none while `LORA_ENABLED` is off.
1. Deploy (workspace, gate open):
   ```powershell
   uv run --frozen python -m clipcart_worker.cloud.ops deploy --confirm
   ```
   It prints the cost lines, then runs `modal deploy -m clipcart_worker.cloud_app`. Without the gate it exits
   14; without `--confirm` it exits 2. The first deploy builds two images (a few minutes, a few cents).
2. Copy the `clipcart-wake` URL from the output (it ends in `.modal.run`).
3. Check the endpoint refuses strangers:
   ```powershell
   curl.exe -s -o NUL -w "%{http_code}`n" -X POST https://<workspace>--clipcart-wake.modal.run
   ```
   Expect `401`.
4. Check it accepts the token. Copy the token to the clipboard from the dashboard first, then read it into a
   variable (never type it literally):
   ```powershell
   $t = Get-Clipboard
   curl.exe -s -X POST -H "Authorization: Bearer $t" https://<workspace>--clipcart-wake.modal.run
   Remove-Variable t
   ```
   Expect `202` with `{"spawned": false, "reason": "no_runnable"}` (the queue is empty).
5. `uv run modal app list`: `clipcart-worker` is deployed. In the dashboard the `sweep` function shows a
   30-minute schedule.

## 5. Switch the web app

1. In `.env.local` set:
   ```
   WORKER_MODE=modal
   MODAL_WAKE_URL=https://<workspace>--clipcart-wake.modal.run
   MODAL_WAKE_TOKEN=<the same token as the Secret>
   ```
   In modal mode the app refuses to boot unless the URL is https and the token is at least 32 characters.
2. Restart `pnpm dev` (or redeploy the web app with the same variables).
3. Stop the laptop worker: Ctrl-C once in its window (it finishes the current job, then exits).
4. Check nothing runs on the laptop (from `ai_worker/local_gpu`, venv-gpu):
   ```powershell
   cd ai_worker\local_gpu
   $env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv-gpu"
   uv run --frozen --no-sync python -m clipcart_local.ops status
   ```
   Expect `running-laptop: 0`.

## 6. Smoke test (paid, about $0.05)

1. Create one generation in the app. Watch the logs: `uv run modal app logs clipcart-worker`.
   Expect the wake, a `run_worker` call, `models_loaded`, `job_succeeded` within 5 minutes.
2. Check the numbers in the database (Neon SQL editor):
   ```sql
   select g.status, g.gpu_type, g.cost_usd, j.result->>'pipeline' as pipeline, j.result->>'costUsd' as job_cost,
          (select sum(cost_usd) from usage_events u where u.job_id = j.id) as ledger
     from generations g join jobs j on j.payload->>'generationId' = g.id::text
    order by g.created_at desc limit 1;
   ```
   Expect `succeeded`, `A10`, `cost_usd > 0`, `pipeline = modal`, and `cost_usd = job_cost = ledger`.
3. Create a second generation within 2 minutes: it should be warm (`cold_start_ms = 0`).
4. After about 5 minutes the dashboard shows no running container.
5. Next day: compare Modal billing with `select sum(cost_usd) from usage_events where created_at >= current_date`.
   The ledger is an upper bound (rounded up, includes a 15 s boot estimate and the 120 s idle tail).
6. Close the gate: close this shell (or `Remove-Item Env:CLIPCART_ALLOW_PAID`).

## 7. Watch weekly

- Neon compute hours: the sweep wakes Neon 48 times a day (about 1 CU-hour a day, ~30 of the 100 free per month).
- Neon egress: the worker downloads each reference photo once per container (LRU of 8).
- Modal spend against the $30 workspace budget.

## 8. Rollback to the laptop (about 2 minutes, no hand-written SQL)

1. Set `WORKER_MODE=local` in `.env.local` and restart the web app (no more wakes).
2. Stop the Modal app (workspace; no gate needed, stopping is free):
   ```powershell
   uv run --frozen python -m clipcart_worker.cloud.ops stop --dry-run   # shows the command
   uv run --frozen python -m clipcart_worker.cloud.ops stop
   ```
3. List the jobs Modal was running when it stopped (from `ai_worker/local_gpu`, venv-gpu, read only):
   ```powershell
   uv run --frozen --no-sync python -m clipcart_local.ops requeue-modal --dry-run
   ```
   Read the rows (`job_id`, `generation_id`, `locked_by`, `locked_at`, `attempts`).
4. Give them back (one transaction; each job goes back to `waiting` with its attempt restored, never failed):
   ```powershell
   uv run --frozen --no-sync python -m clipcart_local.ops requeue-modal --confirm-app-stopped
   ```
5. Start the laptop worker: `.\start-worker.ps1`.
6. `uv run --frozen --no-sync python -m clipcart_local.ops status`: expect `running-modal: 0`.

To come back to Modal later: `ops deploy --confirm` again (gate open), then section 5.

## 9. Troubleshooting

| Symptom | Meaning | Fix |
|---|---|---|
| `breaker_open` in wake/sweep/worker logs | A model load failed. `weights_missing` blocks spawning for 6 h, anything else for 15 min. Jobs stay waiting (the sweep fails them after 30 min). | Check the Volume is READY (`clipcart-m0 setup-weights`). The breaker clears itself; to clear it now: `uv run modal dict clear clipcart-worker-state`. |
| `GLOBAL_DAILY_BUDGET` (429) in the app, `over_budget` in worker logs | Today's `usage_events` reached `DAILY_BUDGET_USD`. The guard is working. | Wait for 00:00 UTC, or raise `DAILY_BUDGET_USD` on purpose in **both** `.env.local` and the Secret. |
| Wake returns 503 `not_configured` | `MODAL_WAKE_TOKEN` is missing from the Secret, or `DAILY_BUDGET_USD` there is not a number >= 0. | Fix the Secret, redeploy. |
| Wake returns 401 | The web token and the Secret token differ. | Copy the Secret value into `.env.local` again. |
| `drain_config_error` in logs | A Secret key is missing (the log names the key, never the value). | Fix the Secret, redeploy. |
| Generations fail with `TIMEOUT` "No GPU worker picked this up within 30 minutes" | Nothing drained the queue for 30 min (breaker open, budget hit, Modal down, or the app stopped). | Check the logs above; roll back to the laptop if needed. |
| Jobs stuck `running` with `locked_by` starting `modal:` | A container died mid-job. | Every saved image refreshes the job's `locked_at`; with no refresh for 15 min the next worker call or the sweep resets the job (saved images are kept and the retry resumes after them). Or use section 8 steps 3-4. |

The M0 `modal_app.py` uses the same app name but is only ever run ephemerally by `clipcart-m0`. Never
`modal deploy` it.

## 10. LoRA training (M4)

Built and tested on fakes and the tiny CPU pipeline; LOCKED until this section is followed. Prerequisite:
sections 1-6 are done (card added, Gate G open in this shell only, `WORKER_MODE=modal` live, smoke test passed).

What it adds: `train_worker` (A10, `max_containers=1`, `retries=0`, timeout 2700 s, one training per call) writes
`u/{userId}/c/{characterId}/{loraId}.safetensors` to the Volume `clipcart-loras`; `run_worker` reads it for the
`lora` / `lora_instantid` methods; the sweep fails stuck/old trainings and deletes LoRA files whose character or
account is gone (within 30 minutes). The file never goes to S3 and is never served by the API.

Presets on an A10 (quick **measured** 2026-12-10 on Modal dev, standard still an **estimate**; one fixed caption
`a photo of ohwx person`, no prior preservation):

| preset | steps | px | rank | soft deadline | time | cost | reserves (worst case) | peak VRAM |
|---|---|---|---|---|---|---|---|---|
| quick | 400 | 768 | 8 | 1200 s | 359 s billed (0.671 s/step + ~91 s boot/load/save) | $0.121 | $0.508 | 5.3 GB (5455 MB) |
| standard | 800 | 1024 | 16 | 2000 s | est. ~26 min at 1.8 s/step (projected from quick: ~1.2 s/step, ~18 min) | est. ~$0.52 | $0.827 | not measured |

The soft deadline is a hard stop for the training: past it the run fails for good with `TIMEOUT/soft_deadline`
(no retry) and its seconds are still charged. Standard is 2000 s on purpose, not 2200 s: a 2200 s reserve ($0.906)
would leave only ~$0.09 of the default $1.00 budget for images on a training day. 800 steps fit in 2000 s at up to
~2.39 s/step (estimate 1.8, projected ~1.2 from the quick run). If a standard run measures more than ~2.0 s/step,
raise it (design doc §5 "Training deadline").

1. Run the free suites first (workspace + laptop): `uv run --frozen pytest` in `ai_worker/`,
   `pytest` in `ai_worker/local_gpu`, then `pnpm --filter web test:e2e:modal` (fake wake on loopback).
2. Check the Volume exists (section 4 step 0): `uv run modal volume ls clipcart-loras` (empty is fine).
3. Check the export contains peft: `Select-String -Path ai_worker/worker/requirements.modal.txt -Pattern '^peft=='`.
   Then `ops deploy --confirm` (gate open) and confirm in the dashboard that `train_worker` shows max 1 container
   and timeout 2700 s. `ops costs` now also prints the training lines.
4. **Budget.** `DAILY_BUDGET_USD` (app default and the worker's default: 1.00) must cover today's spend **plus** the
   reserve of every queued/running training **plus** the new training's reserve, or the POST answers 429
   `GLOBAL_DAILY_BUDGET` and the worker does not claim it. At 1.00 a fresh day fits one standard training (leaving
   ~$0.17 for images) or one quick training (~$0.49 left). For more trainings per day, raise it on purpose to e.g.
   2.00 on Vercel **and** in the Secret `clipcart-dev` (keep them equal), then redeploy.
5. Switch the app on: set `LORA_ENABLED=true` on Vercel (it refuses to boot unless `WORKER_MODE=modal`) and
   redeploy. The character page's LoRA panel unlocks; the composer shows the LoRA methods once a LoRA is ready.
6. Smoke test with **quick** (measured $0.121) on a character with at least 10 accepted photos (8 not held out):
   - the panel goes queued -> training (step n/400 moving) -> ready;
   - `jobs.result` of the `train_lora` job has `costUsd`, `sPerStep`, `peakVramMb`; there is exactly one
     `usage_events` row with `kind = 'train_lora'` for that job and its `cost_usd` equals `jobs.result.costUsd`
     (`loras.cost_usd` is the same, rounded up to 4 places);
   - `uv run modal volume ls clipcart-loras u/<userId>/c/<characterId>` shows the file; no `.safetensors` in S3;
   - make one `lora_instantid` and one `lora` image and compare their ArcFace scores with an `instantid` image;
   - record the measured s/step, peak VRAM, minutes and cost in BOTH `ai_worker/core/src/clipcart_core/lora/presets.py`
     and `apps/web/src/lib/lora-presets.json` (the parity test fails if they differ), then re-check that both
     reserves are still below `DAILY_BUDGET_USD` (`test_lora_presets.py` fails otherwise).
7. Delete a throwaway character that has a LoRA: its file is gone from the Volume within 30 minutes (next sweep).
8. A100 or L4 only after their price is checked on modal.com/pricing and added to `pricing.GPU_USD_S` with a new
   `RATES_DATE` (they are not in the price table today, so nothing can use them by accident).

**Rollback** (2 minutes): set `LORA_ENABLED=false` on Vercel and redeploy (LoRA methods answer 422 again, the panel
locks), then fail what is still waiting (workspace, free, SQL only; reads `DATABASE_URL` from this shell):
```powershell
$env:DATABASE_URL = Get-Clipboard   # the pooled dev string, never typed
uv run --frozen python -m clipcart_worker.cloud.ops fail-train-queue --confirm
Remove-Item Env:DATABASE_URL
```
A training already running finishes or hits its soft deadline; the sweep fails it if its container died.

**Troubleshooting**

| Symptom | Meaning | Fix |
|---|---|---|
| `LORA_FILE_MISSING` right after a training finished | `run_worker` did not see the new file (Volume not reloaded) | It reloads once by itself; if it persists, check `train_worker` logs for `lora_trained` and the commit. |
| `GPU_OUT_OF_MEMORY` on a training | The preset does not fit the A10 | Drop standard to rank 8 or 896 px in BOTH preset files. |
| `INTERNAL/non_finite_loss` | Training diverged | Lower the learning rate in both preset files; report. |
| `INTERNAL/lora_unload_failed` | A LoRA could not be taken out of the shared UNet | The container retires by itself (next input gets a fresh one). Report it. |
| Trainings fail with `TIMEOUT` "No GPU picked this training up within 90 minutes" | The budget or the breaker kept `train_worker` from claiming it | Check `over_budget` / `breaker_open` in the logs. |

