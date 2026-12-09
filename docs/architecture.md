# ClipCart architecture

This is a walkthrough of how a request becomes an image or a video. The short version, with the overview diagram, is in the [README](../README.md#architecture). Every rule and decision is in [02-system-design.md](02-system-design.md). The API contract is [api/openapi.yaml](api/openapi.yaml).

Status note: V1 (images) is merged. V2 video is on branch `video-v2`, the real models are on `real-models-modal`, and V4 talking is on `avatar-v4`. None of the three is merged yet. Sections that describe them say so.

---

## 1. The parts

| Part | Where it runs | What it does |
|---|---|---|
| Web app + API (`apps/web`) | Vercel | Pages, `/api/v1` routes, auth, caps and kill switches. Inserts jobs. Never touches a GPU |
| Postgres (Neon) | Neon, US East | All state, plus the job queue (`jobs` table) and the cost ledger (`usage_events`) |
| Object storage (Neon) | Neon | Photos, images, videos, posters and thumbnails. Private bucket, presigned URLs |
| Local worker (`python/local_gpu`) | Owner's laptop, RTX 4050 6 GB | Claims and runs `generate`, `analyze_photos` and (V2) `generate_video` jobs. Also sweeps stuck jobs and orphan files |
| Real-model app (`python/real_models`, V2–V4 branch) | Modal: L4 GPU for LTX-Video and Ditto, CPU for Kokoro | Runs one model call for the local worker, then scales to zero. Test only |
| Modal image worker (`python/worker`) | Modal, A10G | The cloud twin of the local worker for `generate`. Built and tested, switched off |
| Test bench (`python/bench`) | Laptop GPU | Runs the same `run_job` the workers run, on fixed synthetic people, prompts and seeds |

The worker and the bench import the same `clipcart_core` package, so the bench measures exactly what production runs.

---

## 2. The queue

A job is a row in `jobs`: `type`, `status`, `payload` (for example `{"generationId": "…"}`), `attempts`, `max_attempts` (3), `run_after`, `locked_at`, `locked_by`, `last_error`.

**Enqueue.** The API inserts the user-facing row (a generation or a video) and its job in one transaction, then answers `202`. Paid POSTs take an `Idempotency-Key`: the same key within 24 h returns the original row instead of a second job. Per-user caps are checked inside the same transaction, under a per-user lock.

**Claim.** A worker runs one statement:

```sql
UPDATE jobs SET status = 'running', locked_at = now(), locked_by = $worker,
       attempts = attempts + 1, updated_at = now()
 WHERE id = (SELECT j.id FROM jobs j
              WHERE j.type = ANY($types) AND j.status = 'waiting' AND j.run_after <= now()
              -- (+ rules that keep two photo checks of one character apart)
              ORDER BY (j.type = 'analyze_photos') DESC, j.created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1)
RETURNING *
```

`SKIP LOCKED` lets several workers poll the same table without waiting on each other or taking the same job. Photo checks go first because they take seconds and unblock the user. `locked_by` is `host:pid` on the laptop and `modal:task:pid` on Modal, so each cleaner knows whose jobs it owns.

**Guarded writes.** Every progress write and every final write checks that the job is still `running` and still locked by this worker. If it is not (the user deleted the account, cancelled, or a sweeper gave the job away), the write hits 0 rows, the worker raises `LostLock`, and it deletes anything it just uploaded.

**Retries.** Retryable errors (`GPU_OUT_OF_MEMORY`, `TIMEOUT`, `STORAGE_ERROR`, `WORKER_CRASHED`, and for video also `ENGINE_UNAVAILABLE`) put the job back to `waiting` with `run_after = now() + 30 s × 2^attempts`. Final errors (`NO_FACE_IN_REFERENCE`, `VALIDATION_FAILED`, `SOURCE_MISSING`, …) fail it at once.

### Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> waiting: API inserts the row and its job
  waiting --> running: a worker claims it with SKIP LOCKED
  running --> done: success
  running --> waiting: retryable error with attempts left, run_after backs off
  running --> failed: final error, or no attempts left
  running --> waiting: stale, worker gone, reset by a sweeper or at startup
  waiting --> failed: user cancels, or 30 min past run_after with no worker
  done --> [*]
  failed --> [*]
```

The user-facing row follows its job:

| Job | Generation or video row |
|---|---|
| `waiting` | `queued` (with a queue position) |
| `running` | `running`, with `stage` and `progress` 0–100 |
| `done` | `succeeded` |
| `failed` | `failed` with an error code and a safe message, or `canceled` if the user cancelled it |

Only queued rows can be cancelled. A multi-image generation that fails part-way keeps the images it made: with at least one image it ends `succeeded` with an error code and "Made k of n images".

### Who cleans what

Each cleanup has exactly one owner, so two cleaners never fight.

| Problem | Owner | Rule |
|---|---|---|
| Modal jobs stuck in `running` | Modal `sweep`, every 30 min | `locked_at` older than 900 s |
| This laptop's stuck jobs | Local worker at startup | its own `host:` jobs older than 10 min |
| Another local worker's stuck job | Local sweeper, every 10 min while idle | running 10+ min, no progress for 10+ min, and no fresh heartbeat for that exact worker (or a 90-min ceiling) |
| Jobs waiting 30 min past `run_after` | Modal `sweep`, the local sweeper and the web app (lazy expiry) | the same SQL text, so running it twice is harmless |
| Uploads never finished | Local sweeper | after one day |
| Files whose user is gone | Local sweeper, once a day | older than 24 h, with a breaker that refuses to delete if more than half the files look dead |

**Lazy expiry.** With the laptop off, nothing sweeps. So when a user loads their list or creates something, the web app fails that user's own overdue jobs in one statement first. The user sees "No GPU worker picked this up within 30 minutes. Try again." instead of a spinner that never ends.

---

## 3. The laptop worker

The laptop worker is a long-running Python process. A Windows scheduled task starts it 60 s after logon, through a supervisor script that restarts it by exit code.

**Startup.** It waits for the tables to exist, resets its own stale jobs, then loads the models once (about 1 min). SDXL and the InstantID ControlNet do not fit in 6 GB together, so the engine uses leaf-level group offload: 64 s per 768×768 image when warm, 1.6 GB peak allocated.

**Sleep and network drops.** The first version died overnight when the laptop slept. The fixes:
- TCP keepalives on every connection, so a dead socket fails in about 45 s, not 2 hours.
- A failed claim closes the dead connection at once. Reconnects back off from 1 s to 30 s, and each attempt is capped at 45 s.
- After a reconnect, the worker gives back any job still `running` under its own id (a claim whose reply was lost).
- A sleep slice that took 30 s or more means the laptop slept. The worker replaces its connections and runs a tiny CUDA check. If CUDA is gone, it exits 5 and the supervisor restarts it.

**Heartbeat.** The worker writes a `worker_heartbeats` row every 30 s, but only while its job loop checks in. If the loop loses the database or hangs, the row goes stale and the app's badge says "offline" instead of "online".

**One GPU, one user.** The worker and the bench share a lock file. While a bench run holds it, the worker waits with the heartbeat state `paused`. A video-only placeholder worker needs no GPU and never takes the lock.

---

## 4. The video pipeline (V2, branch `video-v2`)

A video is a row in its own `videos` table (not a kind of generation), so every image query, the image worker, the bench and the gallery stay unchanged. Its job type is `generate_video`. Only local workers claim it.

The model is a plug-in. A `VideoEngine` has:
- `name`, `version` and `needs_gpu`;
- `check()`, run at worker startup, which raises `EngineUnavailable` if the engine cannot run;
- `load()` and `unload()`;
- `plan(src_w, src_h, aspect, duration_s, motion, seed) -> VideoSettings`, which keeps the model's own size and frame rules inside the plug-in (LTX needs multiples of 32 and 8k+1 frames);
- `make_video(image, prompt, settings, out_path, ctx) -> VideoFile`, which only writes the mp4.

The engine is picked by `CLIPCART_VIDEO_ENGINE` (default `kenburns`). Engines load lazily, so the placeholder never imports torch.

```mermaid
flowchart TD
  A["POST /api/v1/videos<br/>Idempotency-Key, caps: 2 active, 10 a day"] --> B["videos row 'queued'<br/>+ generate_video job, one transaction"]
  B --> C["Local worker claims the job<br/>FOR UPDATE SKIP LOCKED"]
  C --> D{"Source image<br/>still exists?"}
  D -->|"no"| X["failed: SOURCE_MISSING (final)"]
  D -->|"yes"| E["Prepare: check the header size before decoding,<br/>apply EXIF, convert to RGB, fit to the planned size"]
  E --> F["engine.plan(...) then engine.make_video(...)"]
  F --> G{"Which engine?"}
  G -->|"kenburns"| H["ffmpeg zoompan + libx264<br/>CPU, about 1 s"]
  G -->|"ltx_modal"| I["LTX-Video on a Modal L4<br/>see section 5"]
  H --> J["ffprobe check: H.264, yuv420p, planned size,<br/>duration, faststart, at most 50 MB"]
  I --> J
  J --> K["Poster + 256 px thumbnail"]
  K --> L{"Job lock held and<br/>video row still running?"}
  L -->|"no"| Y["LostLock: upload nothing"]
  L -->|"yes"| M["Upload mp4, poster, thumb<br/>to u/user/c/character/vid/video/"]
  M --> N["videos row 'succeeded', job 'done'"]
  N --> O["Browser plays it from a presigned URL<br/>no autoplay, Range requests"]
```

**Failure handling.** If an upload fails part-way, the worker deletes what it already uploaded before it records the failure. A cancel removes files that an earlier attempt left. Deleting a character while one of its videos is running is refused with 409 `CHARACTER_BUSY`.

**The prompt never reaches a command line.** Any plug-in that shells out puts only numbers, fixed enum strings and paths inside its temp folder on the command line. Prompts are never logged.

**V3 controls (planned, not built).** The plan adds 18 camera presets, an intensity slider and an end frame, all stored in the existing `videos.settings` jsonb, so no migration is needed. Each camera maps to one of the 5 V2 motions, so the existing check constraint and older workers keep working. Workers will publish what their engine supports through the heartbeat, and the UI will hide options no online worker can render.

**V4 talking videos (branch `avatar-v4`, in progress).** A talking video is a new `kind` of row in the same `videos` table, with a new job type `generate_talking`. So list, detail, player, delete, cancel, caps, sweeper and account deletion all apply to it unchanged. It uses two plug-ins in a row:
- `speak(text, voice, settings, out_path, ctx) -> AudioFile` (TTS);
- `animate_talking(image, wav, settings, out_path, ctx) -> VideoFile`.

The placeholders are Windows SAPI for speech (through `comtypes`, in a child process) and `audiopulse`, an ffmpeg clip with a slow zoom, a waveform strip that moves with the voice, and AAC audio. A pure-Python `tones` engine stands in for speech on CI.

---

## 5. The real-model path (branch `real-models-modal`, test only)

The laptop has 6 GB of VRAM and 24 GB of RAM. LTX-Video's text encoder alone is about 9.5 GB in bf16, so the real models run on Modal. The local worker still does everything around the model: claim, prepare, validate, poster, upload and DB writes. Only the model call goes to the cloud. The `ltx_modal` engine sets `needs_gpu = False`, so the laptop GPU is never touched.

| Plug-in | Model | Modal resource | Measured (2026-12-09) |
|---|---|---|---|
| `make_video` | LTX-Video 0.9.8 2B distilled, 8 steps | L4 | warm: 5.7 s for 3 s at 768×448, 18.0 s for 5 s at 768×768 |
| start + end frame | same model, conditions on frame 0 and the last frame | L4 | 8.5 s for 4 s at 576×576 |
| `speak` | Kokoro-82M (ONNX) | 2 CPUs | 2.9–3.1 s for about 5 s of audio |
| `animate_talking` | Ditto (PyTorch backend) | L4 | 15.6–17.1 s for 5.0–5.5 s clips |

```mermaid
sequenceDiagram
  participant W as Local worker
  participant E as ltx_modal engine
  participant R as remote call loop
  participant M as Modal LtxVideo on L4
  participant D as Modal Dict for progress
  W->>E: check() at startup
  Note over E: needs CLIPCART_REAL_MODELS=1, else ENGINE_UNAVAILABLE
  W->>E: make_video(image, prompt, settings, out_path, ctx)
  E->>R: run_remote(fitted image, planned settings)
  R->>R: check the opt-in again
  R->>M: spawn with a random progress token
  loop short polling slices
    M->>D: write a progress note
    R->>D: read the latest note
    R-->>W: ctx.on_progress, stage rendering
  end
  alt the call finishes
    M-->>R: ok + mp4 bytes, frames, size, fps
    R-->>E: result
    E-->>W: write out.mp4, then the normal ffprobe check
  else deadline, user stop or Ctrl-C
    R->>M: cancel the call, so the GPU stops billing
    R-->>W: VideoTimeout or VideoStopped
  end
```

**Error mapping.** Modal trouble (app not deployed, auth, network, container crash) becomes `ENGINE_UNAVAILABLE`, which is retryable. A remote timeout becomes `TIMEOUT`, and a remote out-of-memory becomes `GPU_OUT_OF_MEMORY`. Bad input or a model error is `INTERNAL` (final). Users see fixed messages. The remote's free text is never shown or logged next to a prompt.

**Weights.** Setup functions download pinned revisions inside Modal into a Volume and check every file's sha256. The T5 text encoder is converted from fp32 to bf16 once. Nothing is downloaded to the laptop or committed.

**Talking path.** For a talking video the worker calls `kokoro_modal.speak` for the wav, then `ditto_modal.animate_talking` for a 25 fps mp4 with the face moving to the audio. Both map their failures to the V4 codes (`NO_SPEECH`, `SCRIPT_TOO_LONG`, `VOICE_UNAVAILABLE`, `NO_FACE`).

---

## 6. Cost guards

| Layer | Guard |
|---|---|
| Real-model calls | Opt-in `CLIPCART_REAL_MODELS=1`, checked at engine startup and before every call. The Modal app refuses to import on a laptop without it |
| Real-model Modal classes | At most 1 container each, no keep-warm, no schedule, no retries, 60 s scale-down, timeouts of 420 s (LTX), 300 s (Ditto) and 120 s (Kokoro) |
| Remote call loop | Cancels the remote call on the job deadline (600 s by default), a stop or Ctrl-C |
| Modal image worker (switched off) | Daily budget `DAILY_BUDGET_USD` (default $1.00) from the `usage_events` ledger, checked before every claim; at most 1 container; 120 s scale-down; $30/month workspace budget |
| Paid command-line runs | Need `CLIPCART_ALLOW_PAID=1` in the shell and `--confirm-spend`; without the flag they print the worst-case cost and exit |
| Web app | Kill switches `GENERATION_ENABLED` and `VIDEO_ENABLED`; 50 images and 10 videos per user per UTC day; at most 3 queued or running generations (8 images) and 2 queued or running videos per user; input caps |
| Bench | `--max-cost` (default $1), `--max-minutes`, `--max-images`; stops after three failures in a row |
| Neon | The Modal sweep runs every 30 min, not every minute, so the free database can sleep |

Known gap: the video API has no global budget check, because the local placeholder costs $0. The real-model engines are test-only for that reason. A paid video engine must add the `usage_events` budget check before it ships.

---

## 7. Measuring face consistency

The test bench answers one question: does the generated face look like the person, measured fairly?

1. **Subjects.** Synthetic people only (`subjects-v1`, 7 people, 14 photos each). Each photo is its own SDXL + IP-Adapter render with its own seed, so a held-out photo is never a copy of the reference.
2. **Roles.** The product's own photo-check code picks the holdouts (up to 5, one in four). Holdouts are never the reference and never training data.
3. **Threshold.** Tau is the ArcFace similarity at which 1 % of different-person pairs would pass. It is calibrated on a separate pool of 42 synthetic identities (6,888 impostor pairs). ArcFace tau is 0.4885. The confidence interval is wider than the gate allows, so tau is marked provisional (see the README).
4. **Runs.** Every method runs on the same subjects, prompts and seeds, cell by cell. Prompt set v1 has 24 prompts in 8 categories.
5. **Metrics.** Identity pass rate against the holdout centroid, ArcFace and SFace means, face-detect rate, CLIP prompt match, a "copies the reference pose" rate, speed and cost.
6. **Intervals.** 95 % confidence intervals come from a crossed, paired bootstrap over subjects and prompts.
7. **Publishing.** Results sync to `eval_runs` / `eval_results` and appear on the public `/leaderboard` page. A run can only be published if it is not a smoke run, it finished, and the git tree was clean.

The first published quick run is TBD.
