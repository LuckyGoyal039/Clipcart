# Local GPU worker (laptop)

Runs ClipCart `generate` jobs from the Postgres `jobs` table on the laptop GPU, with the same
`clipcart_core.run_job` pipeline the Modal worker uses, and `analyze_photos` jobs (the M2 face
check) on the CPU. It stands in for Modal while there is no Modal account. Zero Modal calls,
zero spend.

Machine it was built for: NVIDIA RTX 4050 Laptop (6 GB VRAM), driver 581.86 (CUDA 13.0), 23.7 GB RAM,
Windows 11.

## Why a separate uv project

`ai_worker/uv.lock` pins `torch==2.15.0` (CPU wheel on Windows, cu132 on Modal). The cu132 build needs a
newer driver than 581.86, so this project (`ai_worker/local_gpu/`, **not** a workspace member) has its own
`uv.lock` with `torch==2.14.1+cu130` from the PyTorch cu130 index. `clipcart-core` is installed from
`../core` (editable); every other package is constrained to the exact version in `ai_worker/uv.lock`.
Face models stay on CPU onnxruntime, as in core.

## Setup (once)

PowerShell, from `ai_worker/local_gpu/`:

```powershell
$env:UV_LINK_MODE = "copy"
$env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv-gpu"
uv sync --frozen            # ~3 min, ~3 GB (torch cu130)
uv run --frozen python -c "import torch; print(torch.__version__, torch.cuda.is_available())"
```

Model weights must already be in `%LOCALAPPDATA%\clipcart\models` (`READY.json` present), from
`uv run --frozen clipcart-m0 fetch-local --with-diffusion` in `ai_worker/`.

## Run the worker (one command)

PowerShell, from `ai_worker/local_gpu/`:

```powershell
.\start-worker.ps1            # loads models once (~1 min), then polls the jobs table every 2 s
.\start-worker.ps1 --once     # process at most one job, then exit
.\start-worker.ps1 --help
```

Equivalent without the helper (same env vars as Setup):
`uv run --frozen --no-sync clipcart-local-worker`.

- Secrets: read from `CLIPCART_ENV_FILE`, else `<repo root>/.env.local` (from a git worktree it falls
  back to the main checkout's `.env.local`). Needs `DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`,
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`. Values are never logged.
- Stop: Ctrl-C once = finish the current job, then exit. Ctrl-C twice = give the job back
  (`waiting`, attempt not counted) and exit (code 41).
- Exit codes: 0 ok, 3 config/tables/model weights missing (or bad `--types`), 4 no CUDA (only when claiming `generate`), 5 retired after a CUDA error or a CUDA context lost over a sleep (restart it), 41 interrupted (a second Ctrl-C, also during startup).
- Database lost (Wi-Fi drop, laptop sleep, Neon closing the connection): the dead connection is closed at once
  and the worker reconnects with a 1 s .. 30 s backoff, each attempt capped at 45 s, so it is back within about a
  minute of the network. Connections use TCP keepalives (a dead socket fails in ~45 s, not the 2 h Windows
  default). After a reconnect it gives back any job still `running` under its own id (a claim whose reply was
  lost). While it cannot claim, its heartbeat writes nothing, so the app shows "offline" rather than "online".
  It also starts (and waits) when the database is unreachable at startup.
- Sleep/resume: a sleep slice that took >= 30 s means the laptop slept: the worker replaces its connections and
  runs a tiny CUDA check before the next job; if CUDA is gone it exits 5 (the supervisor restarts it).
- Startup: waits (polling every 30 s) until the web app's migration has created the tables, resets
  this host's jobs stuck in `running` for > 10 min, then loads the models.

What one job does: claim (`FOR UPDATE SKIP LOCKED`, oldest `waiting` `generate` job) -> load the
generation + the character's reference photo (accepted, not holdout, best quality) -> download it -> `run_job` ->
upload `u/{userId}/c/{characterId}/gen/{generationId}/0.webp` and `0-thumb.webp` (256 px long side,
`image/webp`, `Cache-Control: private, max-age=31536000, immutable`) -> insert `generation_images`,
set the generation `succeeded` and the job `done`. Progress (`stage`, `progress` 0-100, monotonic:
starting_gpu 0, loading_model 2, generating 5..90 by step, scoring 92, uploading 95, done 100) is written
at most once per second. Failures: the core `JobError` code goes to `generations.error_code` with its
safe message; retryable errors (GPU_OUT_OF_MEMORY, TIMEOUT, STORAGE_ERROR) go back to `waiting` with
`run_after = now() + 30 s * 2^attempts` until `max_attempts`, then `failed`.

Several images (`numImages` 1-4): one `run_job(image_index=i)` per image, seed `seed + i`, keys `{i}.webp` /
`{i}-thumb.webp`. Each image is uploaded and its `generation_images` row saved as soon as it is made (that
write also refreshes `jobs.locked_at`, a heartbeat). Progress: image k of n owns 1/n of `generating`; only the
last image reports `scoring`/`uploading`. Resume: a retry (or a crash) only makes the missing positions. Partial
rule: the loop stops at the first failed image; retryable with attempts left -> `waiting` (saved images kept);
otherwise, with >= 1 image saved -> `succeeded` with `error_code` set and "Made k of n images. ..." as the message.
`prompt_only` (plain SDXL, no face lock, still scored with ArcFace) runs on the same loaded weights.
Kill switch: `CLIPCART_DISABLED_FACE_METHODS=prompt_only` (process env, comma list) or `--disable-face-method
prompt_only` fails those jobs at once with `VALIDATION_FAILED`, before any GPU work.

## Photo analysis (`analyze_photos`, CPU)

By default the worker claims both job types and runs photo checks first (they take seconds and
unblock the user). A CPU-only analyzer needs no GPU and no SDXL weights, only the face models:

```powershell
uv run --frozen --no-sync clipcart-local-worker --types analyze_photos          # CPU analyzer only
uv run --frozen --no-sync clipcart-local-worker --types generate                # GPU generations only
uv run --frozen --no-sync clipcart-local-worker --types analyze_photos --user-email-like "e2e-%@test.clipcart.local"  # test users only
```

One job = one character: the photos waiting for a check are marked `analyzing`; only photos without
facts of the current analyzer version are downloaded (~0.6 s each on the CPU) and get a 256 px
thumbnail `u/{userId}/c/{characterId}/photos/{photoId}-thumb.webp`; then the whole set is decided
again in one transaction (rules: docs/02-system-design.md, "Photo analysis (M2)"). A delete or a
re-check of analysed photos downloads nothing. A missing object is `unreadable`; other storage
errors retry with backoff; after the last attempt the photos go back to `uploaded` with
`analysis.error` (the UI shows "Check failed" and a Re-check button). Over 240 s, the job finalizes
what it has and queues a follow-up job.

Do not leave the GPU worker and a CPU analyzer polling idle 24/7: each poll keeps the Neon compute
awake (free plan: 100 CU-hours/month).

## Videos (`generate_video`, V2)

The worker runs the configured video engine (`clipcart_core.video`, default the CPU Ken Burns placeholder, which needs
ffmpeg with libx264 on PATH). The default types include `generate_video`; if the engine check fails (no ffmpeg) the
worker logs `video_disabled` and keeps the other types. A video-only worker needs no GPU, no GPU lock, no SDXL and no
face models, so it can run beside the GPU worker or the bench:

```powershell
uv run --frozen --no-sync clipcart-local-worker --types generate_video                      # video only (exit 3 without ffmpeg)
uv run --frozen --no-sync clipcart-local-worker --types generate_video --video-engine kenburns --video-deadline-seconds 600
uv run --frozen --no-sync clipcart-local-worker --types generate_video --once --job-id <id> --user-email-like "e2e-vid-%@test.clipcart.local"  # one test job
```

Per job: download the source, center-crop and resize, render the mp4 (progress `rendering` 5-90 %), validate it with
ffprobe (h264, yuv420p, size, duration, faststart, <= 50 MB), make the poster + 256 px thumb, then upload to
`u/{userId}/c/{characterId}/vid/{videoId}/` only while the job and the video row are still ours. Design:
docs/02-system-design.md §14. The web app needs `VIDEO_ENABLED=true`.

**V3 video controls** (camera presets, intensity, an optional end frame; design §14.1). The engine `kenburns@2` renders
18 camera presets scaled by the intensity (50 = the V2 move) and blends into an end image with a fixed crossfade. Its
capabilities depend on the ffmpeg filters: `zoompan` is required; `xfade` adds end frames; `tmix` adds crash zoom and
whip pan; `perspective` adds the orbits (the gyan.dev "full" build has all of them). A video worker publishes them in
its heartbeat as `info.videoEngine`; see what the app uses with `GET /api/v1/videos/capabilities` (signed in), or:

```sql
select worker_id, state, info->'videoEngine' from worker_heartbeats where 'generate_video' = any(job_types) order by last_seen_at desc limit 5;
```

**Update this worker BEFORE the V3 web app goes live** (there is no on/off switch): a pre-V3 worker publishes no
capabilities, so while it is online the app greys out the V3 options; but if no video worker is online when a V3
video is queued and a pre-V3 worker starts later, it renders the mapped legacy motion without the end frame (its
`videos.engine` reads `kenburns@1`). The worker checks every job against its own engine first: an unsupported camera
or end frame fails `VALIDATION_FAILED / unsupported_setting` before any download. Runbook §7.

## Talking videos (`generate_talking`, V4)

A still image speaks a script: the voice engine writes a wav, the talking engine renders the mp4 with that audio.
Defaults are CPU placeholders: `CLIPCART_TTS_ENGINE=tones` (a tone per word) and `CLIPCART_TALKING_ENGINE=audiopulse`
(ffmpeg: zoom + waveform). `sapi` (the Windows desktop voices Zira and David, through comtypes) is for dev and tests
only and is never a default. `kokoro_modal` and `ditto_modal` are the paid cloud engines on Modal: opt-in, they need
`CLIPCART_REAL_MODELS=1`.

```powershell
uv run --frozen --no-sync clipcart-local-worker --types generate_talking                     # talking only (no GPU, no GPU lock)
uv run --frozen --no-sync clipcart-local-worker --types generate_talking --tts-engine sapi  # dev: the Windows voices
uv run --frozen --no-sync clipcart-local-worker --types generate_talking --once --job-id <id> --user-email-like "e2e-v4-%@test.clipcart.local"
```

Startup logs `talking_engines_ready` (with `sapi`, also `tts_engine_ready` and the voices found, or
`tts_voice_missing`). With the default types a failed check logs `talking_disabled` with the reason
(`unknown_engine`, `ffmpeg_missing`, `tts_unavailable`, `no_voices`, `real_models_disabled`) and the other types keep
running; an explicit `--types generate_talking` exits 3 (`talking_engine_unavailable`). A video worker on a DB
without the `0008_talking_videos` migration exits 3 with `schema_too_old`: run `pnpm --filter web db:migrate` first.
SAPI voices: Settings -> Time & language -> Speech; only SAPI5 "Desktop" voices count. Design:
docs/02-system-design.md §15. The web app needs `TALKING_ENABLED=true` too.

## Auto-start on Windows, pause, status

`service\install-worker-task.ps1` registers a scheduled task that starts the worker 60 s after you log on (below-normal
priority, no admin, a supervisor that restarts it by exit code), `service\worker-control.ps1 pause|resume|status|logs`
controls it, and `service\uninstall-worker-task.ps1` removes it. Full steps:
[docs/runbooks/local-worker-ops.md](../../docs/runbooks/local-worker-ops.md).

Worker flags for this: `--stop-file` (default `%LOCALAPPDATA%\clipcart\worker.stop`: exit after the current job while
it exists), `--sweep-every-minutes` (default 10; 0 = off), `--no-gpu-lock` (testing only). The worker takes the GPU
lock shared with the bench (`%LOCALAPPDATA%\clipcart\gpu.lock`) and waits, heartbeat `paused`, while a bench run
holds it. It writes a heartbeat row every 30 s (`worker_heartbeats`) for the app's "GPU worker online" badge.

## Sweeper

The worker cleans up by itself: at startup (before the first claim) and every 10 minutes while idle it resets stuck
`generate` jobs of dead workers (never Modal's, never its own; never a job still making progress), fails jobs waiting
30 minutes past `run_after` (Modal's exact rule), removes photo uploads that never finished after a day and old
heartbeat rows; once a day it deletes stored files of users that no longer exist (24 h grace, breaker on). By hand:
`.\sweep.ps1` (a dry run until `--apply`; see the runbook). Other job types (`analyze_photos`) are never touched.

A CPU-only analyzer (`--types analyze_photos`) takes no GPU lock and never sweeps; its heartbeat (job types
without `generate`) never makes the badge say "online". Test runs (`--job-id`, `--user-email-like`) write no heartbeat
and never sweep.

## Low-VRAM placement (measured)

SDXL UNet (5.1 GB fp16) + InstantID ControlNet (2.5 GB) do not fit in 6 GB, so the engine takes
`offload=` (`SdxlInstantIdEngine.load(..., offload=...)`, worker flag `--offload`). fp16 weights and
the fp16-fix VAE throughout; face models on CPU onnxruntime. 768x768, 25 steps, RTX 4050 Laptop:

| Strategy | s / image | Peak VRAM (torch alloc / reserved) | Notes |
|---|---|---|---|
| `model` (model CPU offload) | > 15 min (killed) | ~5.7 GB in use (nvidia-smi) | ControlNet stays resident next to the UNet, so it spills into shared system memory: 51 s for step 1 alone |
| `group` with pre-pinned weights | - | - | CUDA OOM while pinning ~9 GB of host memory (Windows limit) |
| **`group` (leaf level, CUDA stream, pin on the fly)** | **64 s warm**, 167 s first image | 1.6 GB / 3.0 GB | **default**; first image pays the one-time pinning/warm-up |
| `sequential` | not run | - | strictly slower than `group` |

Future work (not needed for the demo): fp8 layerwise casting of UNet + ControlNet (should fit fully
on the GPU), VAE tiling for 1024+ sizes, `torch.compile`.

prompt_only under `group` (opt-in `pytest -m gpu`, 768x768, 8 steps): instantid 70 s cold / 25 s warm,
prompt_only 20 s, peak 1.6-1.9 GB allocated; the IP processors are restored after every call.

## Tests

```powershell
uv run --frozen pytest                    # fakes only: no GPU, no DB, no network (+ the .ps1 scripts on Windows)
uv run --frozen pytest -m integration -k "sweeper_integration or cloud_sql"  # real SQL in a throwaway schema, no GPU
uv run --frozen pytest -m integration -s  # ONE real job: dev DB + storage + GPU; cleans up after itself
uv run --frozen pytest -m gpu -s          # GPU only: instantid -> prompt_only -> instantid, no leak (~5 min)
uv run --frozen pytest -m integration tests/test_analyze_integration.py -s  # photo analysis only: CPU, no GPU
uv run --frozen pytest -m ffmpeg          # the video tests that run real ffmpeg (they also run by default when ffmpeg is on PATH)
```

`ffmpeg`-marked tests skip when ffmpeg is not on PATH; `CLIPCART_REQUIRE_FFMPEG=1` (set on CI) makes that a failure.
The real placeholder worker end to end runs from the web app: `pnpm --filter web exec playwright test --project=videos-real`
(it uses `%LOCALAPPDATA%\clipcart\venv-gpu-v2`, override with `CLIPCART_E2E_VENV`, e.g. `venv-gpu-v3` for the V3
worktree; the V3 specs make `e2e-v3-*` users and run the worker with `--user-email-like "e2e-v3-%@test.clipcart.local"`). The hostile round's attacks on the
real worker run in `--project=videos-hardening --workers=1` (about 20 min, CPU only).

The integration test inserts a tagged user (`worker-test-<ts>@test.clipcart.local`), character,
photo (fixture A, uploaded to storage), generation and job, runs `clipcart-local-worker --once --job-id <its job>`
(so other queued jobs are left alone), checks the result, then deletes every row and object it created.

## Known gaps

- LoRA methods: rejected by core validation (available now: prompt_only, instantid).
- Polling every 2 s keeps the Neon compute awake while the worker runs; stop it when not demoing.
- Files of users who still exist whose rows are gone (`orphan`) are only deleted by a person (`sweep.ps1 orphans --apply --delete`).
