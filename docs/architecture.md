# ClipCart architecture

This is a walkthrough of how a request becomes an image or a video. The short version, with the overview diagram, is in the [README](../README.md#architecture). Every rule and decision is in [02-system-design.md](02-system-design.md). The API contract is [api/openapi.yaml](api/openapi.yaml).

Status note:
- **Merged into `dev`:** V1 images, V2 video and the real-model engines.
- **In review:** cloud-first ([PR #33](https://github.com/LuckyGoyal039/Clipcart/pull/33)), V4 talking videos ([PR #32](https://github.com/LuckyGoyal039/Clipcart/pull/32)) and LoRA ([PR #27](https://github.com/LuckyGoyal039/Clipcart/pull/27)).
- **In progress:** V3 video controls (branch `video-v3`).

This page describes the cloud-first design. Sections that depend on an open PR say so.

---

## 1. The parts

| Part | Where it runs | What it does |
|---|---|---|
| Web app + API (`apps/web`) | Vercel | Pages, `/api/v1` routes, auth, caps, budgets and kill switches. Inserts jobs and wakes the workers. Never touches a GPU |
| Postgres (Neon) | Neon, US East | All state, plus the job queue (`jobs`), the cost ledger (`usage_events`) and worker heartbeats |
| Object storage (Backblaze B2) | Backblaze B2, S3 API | Photos, images, videos, posters and thumbnails. Private bucket, presigned URLs. Production moved here from Neon Object Storage on 2026-12-11 after a quota error |
| Modal app `clipcart-worker` | Modal, one deployment per environment (`dev`, `main` = production) | The wake endpoint, four worker pools, the sweep and the daily housekeeping |
| Modal app `clipcart-real-models` | Modal, L4 GPU and CPU | LTX-Video, Kokoro and Ditto. One model call at a time, for a worker pool |
| Test bench (`ai_worker/bench`) | Modal L4 (runs), laptop (sync and publish) | Runs the same `run_job` the workers run, on fixed synthetic people, prompts and seeds |

The pools and the bench import the same `clipcart_core` package, so the bench measures exactly what production runs.

### The Modal pools

| Function | Runs on | Jobs | Notes |
|---|---|---|---|
| `wake` | CPU, web endpoint | – | The web app POSTs here after every enqueue. Spawns each pool that has work, unless paused or over budget |
| `run_gpu` | L4, max 1 container | `generate` | SDXL + InstantID. About 30 s to load the models when cold; 60 s scale-down |
| `run_analyze` | 2 CPUs, 4 GiB | `analyze_photos` | The face check. 30 s scale-down |
| `run_media` | 2 CPUs + ffmpeg | `generate_video` | `kenburns` (default) or `ltx_modal`, which calls the real-models app on an L4 |
| `train_worker` | A10, max 1 container | `train_lora` | One LoRA per call (PR #27, locked until one real run is measured) |
| `sweep` | CPU, every 30 min (production) / 120 min (dev) | – | Safety net: stale jobs back to waiting, overdue jobs fail, a control row for the status badge, spawns |
| `housekeep` | CPU, daily | – | Old pending uploads, old heartbeat rows, files of deleted users |

No pool keeps a container warm, so idle costs $0.

---

## 2. The queue

A job is a row in `jobs`: `type`, `status`, `payload` (for example `{"generationId": "…"}`), `attempts`, `max_attempts` (3; LoRA training 1), `run_after`, `locked_at`, `locked_by`, `last_error`.

**Enqueue.** The API inserts the user-facing row (a generation or a video) and its job in one transaction, then answers `202`. Paid POSTs take an `Idempotency-Key`: the same key within 24 h returns the original row instead of a second job. Per-user caps and the global budgets are checked first, under a per-user lock.

**Wake.** Right after the commit, the web app POSTs the wake endpoint with a bearer token (production also uses Modal proxy auth). In one query, the endpoint counts the runnable jobs of every pool and spawns each pool that has work. When a status poll sees a job still queued after 60 s, it wakes again. The scheduled sweep is only a safety net.

**Claim.** A pool runs one statement:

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

`SKIP LOCKED` lets several workers poll the same table without waiting on each other or taking the same job. Each pool claims only its own job types. Before every claim, the pool checks the daily and monthly budgets against the `usage_events` ledger.

**Guarded writes.** Every progress write and every final write checks that the job is still `running` and still locked by this worker. If it is not (the user deleted the account or cancelled, or the sweep gave the job away), the write hits 0 rows, the worker raises `LostLock`, and it deletes anything it just uploaded.

**Retries.** Retryable errors (`GPU_OUT_OF_MEMORY`, `TIMEOUT`, `STORAGE_ERROR`, `WORKER_CRASHED`, and for video also `ENGINE_UNAVAILABLE`) put the job back to `waiting` with `run_after = now() + 30 s × 2^attempts`. Final errors (`NO_FACE_IN_REFERENCE`, `VALIDATION_FAILED`, `SOURCE_MISSING`, …) fail it at once.

### Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> waiting: API inserts the row and its job, then wakes Modal
  waiting --> running: a pool claims it with SKIP LOCKED, budget checked first
  running --> done: success
  running --> waiting: retryable error with attempts left, run_after backs off
  running --> failed: final error, or no attempts left
  running --> waiting: stale, container gone, reset by the sweep
  waiting --> failed: user cancels, 30 min with no worker, budget gone, or kill switch on
  done --> [*]
  failed --> [*]
```

The user-facing row follows its job:

| Job | Generation or video row |
|---|---|
| `waiting` | `queued` (with a queue position) |
| `running` | `running`, with `stage` and `progress` 0–100 |
| `done` | `succeeded` |
| `failed` | `failed` with an error code and a safe message (for example `TIMEOUT`, `BUDGET_EXHAUSTED`, `SERVICE_PAUSED`), or `canceled` if the user cancelled it |

Only queued rows can be cancelled. A multi-image generation that fails part-way keeps the images it made: with at least one image it ends `succeeded` with an error code and "Made k of n images".

### Who cleans what

| Problem | Owner | Rule |
|---|---|---|
| Jobs stuck in `running` on Modal | `sweep` | `locked_at` older than 900 s: back to `waiting`, or `failed` when out of attempts |
| Jobs waiting 30 min past `run_after` | `sweep`, and the web app (lazy expiry) | the same SQL text, so running it twice is harmless |
| Stuck or overdue LoRA trainings | `sweep` | 15 min without a heartbeat, or 90 min waiting |
| Uploads never finished | `housekeep` | after one day |
| Files whose user is gone | `housekeep` | older than 24 h, with a breaker that refuses to delete if more than half the files look dead |

**Lazy expiry.** When a user loads their list or creates something, the web app fails that user's own overdue jobs in one statement first. The user sees "No GPU worker picked this up within 30 minutes. Try again." instead of a spinner that never ends.

---

## 3. Why there is no laptop worker

Until cloud-first, images ran on a laptop RTX 4050 (6 GB) that polled the queue every 2 s:
- SDXL plus the InstantID ControlNet does not fit in 6 GB, so it used leaf-level group offload: 64 s per warm 768 px image, 1.6 GB peak.
- One night the laptop slept, the DB connection died, and reconnects hung until the worker never came back. The fixes:
  - TCP keepalives, so a dead socket fails in about 45 s instead of 2 hours;
  - reconnects backing off from 1 s to 30 s, each capped at 45 s;
  - sleep detection with a CUDA check;
  - giving back jobs a lost reply had left marked as its own;
  - a heartbeat that stops writing when the job loop cannot claim, so the badge never says "online" for a dead worker.

These fixes brought the laptop back within about a minute. But polling every 2 s also kept the free Neon database awake, and a product cannot depend on a laptop being open. Wake-on-enqueue pools cost nothing when idle and need no laptop, so the laptop worker was removed from the product. The shared job-loop code (`run_loop`, `process_job`, the handlers) is what the Modal pools run. The laptop-only parts (Windows service scripts, the GPU lock, the local badge states) are deleted once production has run on Modal for 7 days.

---

## 4. The video pipeline

A video is a row in its own `videos` table (not a kind of generation), so every image query, the bench and the gallery stay unchanged. Its job type is `generate_video`, and the `run_media` pool claims it. V4 (PR #32) adds talking videos as a `kind` of the same row, with the job type `generate_talking`.

The model is a plug-in. A `VideoEngine` has:
- `name`, `version` and `needs_gpu`;
- `check()`, run at startup, which raises `EngineUnavailable` if the engine cannot run;
- `load()` and `unload()`;
- `plan(...) -> VideoSettings`, which keeps the model's own size and frame rules inside the plug-in (LTX needs multiples of 32 and 8k+1 frames);
- `make_video(image, prompt, settings, out_path, ctx) -> VideoFile`, which only writes the mp4.

The engine is picked by `CLIPCART_VIDEO_ENGINE` in the Modal Secret (default `kenburns`). Engines load lazily, so the placeholder never imports torch.

```mermaid
flowchart TD
  A["POST /api/v1/videos<br/>Idempotency-Key, caps, budget + 0.10 USD reserve"] --> B["videos row 'queued'<br/>+ generate_video job, one transaction"]
  B --> W["POST wake: spawn run_media"]
  W --> C["run_media claims the job<br/>FOR UPDATE SKIP LOCKED"]
  C --> D{"Source image<br/>still exists?"}
  D -->|"no"| X["failed: SOURCE_MISSING (final)"]
  D -->|"yes"| E["Prepare: check the header size before decoding,<br/>apply EXIF, convert to RGB, fit to the planned size"]
  E --> F["engine.plan(...) then engine.make_video(...)"]
  F --> G{"Which engine?"}
  G -->|"kenburns"| H["ffmpeg zoompan + libx264<br/>in the CPU container"]
  G -->|"ltx_modal"| I["LTX-Video on an L4<br/>in clipcart-real-models, section 5"]
  H --> J["ffprobe check: H.264, yuv420p, planned size,<br/>duration, faststart, at most 50 MB"]
  I --> J
  J --> K["Poster + 256 px thumbnail"]
  K --> L{"Job lock held and<br/>video row still running?"}
  L -->|"no"| Y["LostLock: upload nothing"]
  L -->|"yes"| M["Upload mp4, poster, thumb<br/>to u/user/c/character/vid/video/"]
  M --> N["videos row 'succeeded', job 'done',<br/>usage_events rows for CPU and GPU time"]
  N --> O["Browser plays it from a presigned URL<br/>no autoplay, Range requests"]
```

**Failure handling.** If an upload fails part-way, the worker deletes what it already uploaded before it records the failure. A cancel removes files that an earlier attempt left. A render that ends early always kills the whole ffmpeg process tree. Deleting a character while one of its videos is running is refused with 409 `CHARACTER_BUSY`.

**The prompt never reaches a command line.** Any plug-in that shells out puts only numbers, fixed enum strings and paths inside its temp folder on the command line. Prompts are never logged.

**V3 controls (branch `video-v3`, in progress).** V3 adds 18 camera presets, an intensity slider and an end frame. They are stored in the existing `videos.settings` jsonb, so no migration is needed. Each camera maps to one of the 5 V2 motions, so the existing check constraint and older workers keep working.

**V4 talking videos (PR #32, in review).** A talking video uses two plug-ins in a row:
- `speak(text, voice, settings, out_path, ctx) -> AudioFile`;
- `animate_talking(image, wav, settings, out_path, ctx) -> VideoFile`.

The default engines run on a CPU: `tones` for the voice and `audiopulse` for the clip (an ffmpeg zoom plus a waveform strip, with AAC audio). Kokoro and Ditto are the opt-in real engines. Scripts are 1–2500 code points (up to about 3 minutes of speech), English only for now, and the switch `TALKING_ENABLED` is off unless set.

**Long story (up to 36 scenes, about 3 minutes).** A story is a `kind` of the same `videos` row (job `generate_story`).
The user writes one line per scene (a blank line starts a sequence, an `@ place` first line says where), gets one
keyframe per scene, checks them, picks how each seam joins, and the worker renders and joins the clips. Joining is
where a long video falls apart, so every clip is checked and every seam is planned:

```mermaid
flowchart TD
  W["/story step 1: Write<br/>lines, sequences, @ place, style, outfit, voiceover"] --> K["POST /api/v1/packs/storyboard<br/>one keyframe per scene, one seed per sequence"]
  K --> S["/story step 2: Storyboard<br/>pick / re-roll keyframes, cut | dissolve | continue per seam"]
  S --> P["POST /api/v1/videos/story<br/>videos row + generate_story job (2 attempts)"]
  P --> V["Voice first (fails early)"]
  V --> R["Per scene: render 5 s from its keyframe<br/>(continue: start from the last frame, end on the keyframe)"]
  R --> C{"Face drift, frozen<br/>or black?"}
  C -->|"yes, budget left"| R
  C -->|"no"| G["Partial coherency + progress written"]
  C -->|"still bad"| F["Ken Burns fallback from the keyframe"]
  F --> G
  G --> J["Colour match per sequence, trim the seams,<br/>12-frame dissolves, one final encode + voiceover"]
  J --> U["Upload, videos.coherency with the score"]
```

`videos.coherency` (written by the worker only; the web reads it for "scene k of n" and the score card):

```jsonc
{
  "v": 1,
  "score": 82,          // 0..100; null while rendering
  "identity": 0.71,     // face likeness of each keyframe vs scene 1's, or null
  "weak": 2,            // scenes whose status is not "ok"
  "scenes": [ { "status": "ok", "tries": 1, "face": 0.62, "flicker": 0.02, "frozen": false, "black": false,
                "join": "cut", "seam": null } ]   // seam: colour difference (Delta-E) at the cut, null for scene 1
}
```

**Story scripts (a pasted story, up to 12 minutes).** `kind = 'script'` reuses the `generate_story` job. The user
pastes a story with characters, dialogue and action lines; the web casts a voice and a picture per character and plans
one scene per line and one keyframe per camera setup (at most 36). The worker speaks every line, renders the scenes
three at a time (LTX segments of at most 161 frames at 25 fps, Ken Burns when the AI fails), moves the speaker's lips
to their line, stores each scene under `parts/` so a retry resumes, and joins them with one voice track. A story longer
than 12 minutes is cut at the last scene that fits.

```mermaid
flowchart TD
  T["POST /api/v1/videos/script<br/>scenes + cast + setups (ids only)"] --> K["Keyframes from the GPU pool<br/>(pack video:scenes)"]
  T --> A["Voices, one TTS call per line<br/>(between the picture polls)"]
  K --> X["Real cut: measured speech, at most 720 s"]
  A --> X
  X --> R["3 scenes at a time: LTX segments -> face check<br/>-> lip-sync of the speaker -> part stored"]
  R --> J["Joins (cut / dissolve per place) + one 48 kHz voice track"]
  J --> U["Upload, videos.coherency (kind script), parts deleted"]
```

---

## 5. The real-model path

The real models live in a separate Modal app, `clipcart-real-models`. The `run_media` pool (or a test worker) keeps everything around the model: claim, prepare, validate, poster, upload and DB writes. Only the model call goes to the GPU class. The GPU time is written to the ledger as its own row.

| Plug-in | Model | Modal resource | Measured (2026-12-09) |
|---|---|---|---|
| `make_video` | LTX-Video 0.9.8 2B distilled, 8 steps | L4 | warm: 5.7 s for 3 s at 768×448, 18.0 s for 5 s at 768×768. Through the cloud pipeline: 90 s per clip from a cold start (LTX run 64 s) |
| start + end frame | same model, conditions on frame 0 and the last frame | L4 | 8.5 s for 4 s at 576×576 |
| `speak` | Kokoro-82M (ONNX) | 2 CPUs | 2.9–3.1 s for about 5 s of audio |
| `animate_talking` | Ditto (PyTorch backend) | L4 | 15.6–17.1 s for 5.0–5.5 s clips |

```mermaid
sequenceDiagram
  participant W as run_media container
  participant E as ltx_modal engine
  participant R as remote call loop
  participant M as LtxVideo on L4
  participant D as Modal Dict for progress
  W->>E: check() at startup
  Note over E: chosen by CLIPCART_VIDEO_ENGINE in the Secret. Outside run_media it also needs CLIPCART_REAL_MODELS=1
  W->>E: make_video(image, prompt, settings, out_path, ctx)
  E->>R: run_remote(fitted image, planned settings)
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

**Weights.** Setup functions download pinned revisions inside Modal into a Volume and check every file's sha256. The T5 text encoder is converted from fp32 to bf16 once. Nothing is downloaded to a laptop or committed.

---

## 6. Cost guards

| Layer | Guard |
|---|---|
| Modal workspace | Hard limit $29/month |
| Budgets | Production $16/month and $0.60/day; dev $10/month and $1.50/day. The same sums over `usage_events` are checked by the web app (429, and Generate is disabled first), by wake and sweep (no spawn) and by every pool before each claim. Waiting jobs fail with `BUDGET_EXHAUSTED` |
| Reserves | A video needs $0.10 of headroom (`VIDEO_RESERVE_USD`). A LoRA training reserves its worst case (quick $0.508, standard $0.827) before it is queued |
| Kill switch | `ops pause --env …`: waiting jobs fail with `SERVICE_PAUSED`, the API answers 503 |
| Pools | At most 1 container each, no keep-warm, 60 s (GPU) or 30 s (CPU) scale-down, strict timeouts |
| Real-model classes | No retries, timeouts of 420 s (LTX), 900 s (Ditto), 300 s (Kokoro) and 600 s (LipSync); LtxVideo and LipSync run up to 6 containers (the others 1); the caller cancels on a deadline, a stop or Ctrl-C |
| Environments | A container refuses a Secret whose `CLIPCART_ENV` does not match its environment, so dev can never use production credentials |
| Paid commands | Deploys and weight fetches need `CLIPCART_ALLOW_PAID=1` in the shell and `--confirm`; production also needs `--i-mean-prod` |
| Web app | Kill switches `GENERATION_ENABLED`, `VIDEO_ENABLED` (and `TALKING_ENABLED`, `LORA_ENABLED` from the open PRs); 50 images and 10 videos per user per UTC day; 5 characters per user; input caps |
| Bench | `--max-cost` (default $1), `--max-minutes`, `--max-images`; the Modal bench runner has its own opt-in and a 2 h 45 min timeout |

---

## 7. Measuring face consistency

The test bench answers one question: does the generated face look like the person, measured fairly?

1. **Subjects.** Synthetic people only (`subjects-v1`, 7 people, 14 photos each). Each photo is its own SDXL + IP-Adapter render with its own seed, so a held-out photo is never a copy of the reference.
2. **Roles.** The product's own photo-check code picks the holdouts (up to 5, one in four). Holdouts are never the reference and never training data.
3. **Threshold.** Tau is the ArcFace similarity at which 1 % of different-person pairs would pass. It is calibrated on a separate pool of 42 synthetic identities (6,888 impostor pairs). ArcFace tau is 0.4885. The confidence interval is wider than the gate allows, so tau is marked provisional (see the README).
4. **Runs.** Every method runs on the same subjects, prompts and seeds, cell by cell. Prompt set v1 has 24 prompts in 8 categories. Runs execute on a Modal L4. Sync and publish run on the laptop, so no database or storage secret reaches Modal, and the GPU function has no network.
5. **Metrics.** Identity pass rate against the holdout centroid, ArcFace and SFace means, face-detect rate, CLIP prompt match, a "copies the reference pose" rate, speed and cost.
6. **Intervals.** 95 % confidence intervals come from a crossed, paired bootstrap over subjects and prompts.
7. **Publishing.** Results sync to `eval_runs` / `eval_results` and appear on the public `/leaderboard` page. A run can only be published if it is not a smoke run, it finished, and the git tree was clean.

First result (`quick-2026-12-09`, 128 images): InstantID keeps the identity in 95.3 % of images (CI 84.3–100), against 1.6 % for plain SDXL (CI 0–6.3). The full table is in the [README](../README.md#measurements).
