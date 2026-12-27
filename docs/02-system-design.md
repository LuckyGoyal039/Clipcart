# ClipCart V1 — System Design

Status: accepted, 2026-12-02. Supersedes the stack ideas in `01-requirements-research.md`.
API contract: [`api/openapi.yaml`](api/openapi.yaml) (OpenAPI 3.1).

## 1. Scope (V1)

Face consistency on still images, measured.

- Sign in with Google.
- Create a character (consent checkbox), upload 10–20 photos.
- Automatic face check on every photo; up to 5 photos (one in four) held out for scoring.
- Optional LoRA training per character.
- Generate with: base model (SDXL) + face method (prompt only, InstantID, LoRA, LoRA + InstantID).
- Every image shows ArcFace, FaceNet and CLIP scores, time and cost.
- Gallery.
- Offline Python test bench + public read-only leaderboard page.

Out of V1: video, products, payments, mobile apps, community, lipsync, content blocking.

## 2. Decisions

| # | Area | Decision |
|---|---|---|
| D0 | Scope | Above |
| D1 | Web + API | Next.js 16 (pinned), App Router, TypeScript, on Vercel |
| D2 | Database | Neon Postgres, US East. One pooled `DATABASE_URL` for app, worker and migrations (Drizzle works through the pooler). Add a direct URL only if a migration fails |
| D3 | Queue | `jobs` table + `FOR UPDATE SKIP LOCKED`, behind `addJob / takeNextJob / finishJob / failJob` |
| D3b | Waking the worker | API calls Modal wake endpoint after insert; poll-time re-wake; Modal scheduled sweeper every 30 min (not Vercel Cron — Hobby cron runs once/day only) |
| D4 | Live progress | Polling every 2 s → 4 s after 30 s; stop on terminal; pause on hidden tab |
| D5 | Files | **Production now uses Backblaze B2 through the S3 API (moved 2026-12-11 after a Neon Object Storage quota error; only the `S3_*` values changed).** Original choice: Neon Object Storage (S3-compatible, no card) in the **same Neon project** as the database for now. Risk: files and Postgres share 5 GB/month egress; going over suspends the database. Watch network transfer weekly; at ~3 GB move files to a separate project `clipcart-files` (new `S3_*` values + one copy script). Private buckets, presigned PUT/GET, direct browser upload. Plan B: Cloudflare R2 (needs a card) |
| D6 | Auth | Better Auth (option A) + Google OAuth. No Apple ($99/yr). Google Cloud client created at M1 |
| D7 | GPU | Modal Starter ($30/month credits) |
| D8 | Models | V1: SDXL + 4 face methods. V1.5: + Z-Image or FLUX.1 dev (decide with data) |
| D9 | Scoring | ArcFace identity and CLIP prompt match, against held-out photos. The bench's second identity metric is SFace (OpenCV Zoo, Apache-2.0) instead of FaceNet: FaceNet's weights exist only as a GitHub-release `.pt` that the pinned weights manifest cannot describe. The product's `facenet_*` columns stay unused |
| D10 | Caching | None in V1 |
| D11 | Experiment tracking | Postgres `eval_runs` / `eval_results` + images in object storage + generated report |
| D12 | ORM | Drizzle ORM + drizzle-kit migrations; Python uses psycopg 3 with plain SQL |
| D13 | Safety | Consent checkbox + stored consent version. No content blocking in V1 |
| D14 | Access | Sign-up open to all; any signed-in user may generate. No email allowlist, no tiers: one daily limit per user (50 images/day), plus the kill switch and global daily budget |
| D15 | API naming | camelCase keys in all requests/responses; enum values snake_case (match DB); error codes UPPER_SNAKE |
| D16 | Third parties | No Sentry, no Hugging Face account (public model downloads need no token) |
| D17 | Git | Feature branches, one focused commit per feature, merged into `main` |

## 3. Data model

Conventions: snake_case, plural table names (Better Auth keeps its own singular names),
UUID primary keys, `timestamptz` in UTC, `created_at`/`updated_at` everywhere,
`text + CHECK` for statuses (easier to change than Postgres enums), `numeric` for money,
an index on every foreign key, hard delete for face data.

```sql
CREATE EXTENSION IF NOT EXISTS vector;   -- pgvector, for 512-number face embeddings

-- Better Auth creates and owns: "user", session, account, verification.

CREATE TABLE characters (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  name                text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  consent_version     text NOT NULL,
  consent_accepted_at timestamptz NOT NULL,
  arcface_ref         vector(512),          -- mean of held-out photo embeddings
  facenet_ref         vector(512),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);
CREATE INDEX characters_user_idx ON characters (user_id, created_at DESC);

CREATE TABLE character_photos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  character_id      uuid NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  storage_key       text NOT NULL UNIQUE,
  content_type      text NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
  size_bytes        integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),  -- browser resizes first
  sha256            text,
  status            text NOT NULL DEFAULT 'pending_upload'
                    CHECK (status IN ('pending_upload','uploaded','analyzing','accepted','rejected')),
  role              text NOT NULL DEFAULT 'unassigned' CHECK (role IN ('unassigned','train','holdout')),
  reject_reason     text CHECK (reject_reason IN ('no_face','multiple_faces','face_too_small','too_blurry',
                                                   'duplicate','different_person','unreadable','too_small')),
  width             integer,
  height            integer,
  face_count        smallint,
  face_bbox         jsonb,                  -- {x,y,w,h}
  face_pose         jsonb,                  -- {yaw,pitch,roll}
  arcface_embedding vector(512),
  facenet_embedding vector(512),
  quality           real,                   -- 0..1, ranks accepted photos (best non-holdout = reference)
  analysis          jsonb,                  -- {v, detScore, faceShortSide, sharpness, qualityReject, consistency, thumbKey, error?}
  analyzed_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX character_photos_char_idx ON character_photos (character_id, status);

CREATE TABLE loras (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  character_id  uuid NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  base_model    text NOT NULL,
  preset        text NOT NULL CHECK (preset IN ('quick','standard')),
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','training','ready','failed','canceled')),
  trigger_word  text NOT NULL,
  config        jsonb NOT NULL,             -- steps, rank, learning rate, resolution
  photo_ids     uuid[] NOT NULL,            -- exactly which photos trained it
  step          integer,
  total_steps   integer,
  volume_path   text,                       -- .safetensors on the Modal Volume (never leaves Modal)
  train_seconds integer,
  cost_usd      numeric(10,4),
  error_code    text,
  error_message text,
  idempotency_key text,                     -- M4: replay of POST /characters/{id}/loras
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  completed_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- M4 (migration 0009_loras, idempotent): CHECKs on preset/status, trigger_word ~ '^[a-z]{3,12}$', total_steps 1..1500,
  -- 0 <= step <= total_steps, ready => volume_path set, 1..20 photo_ids
  UNIQUE (character_id, idempotency_key)
);
CREATE INDEX loras_char_idx ON loras (character_id, created_at DESC);
CREATE UNIQUE INDEX loras_one_active_idx ON loras (character_id) WHERE status IN ('queued','training');
-- also: generations_lora_idx ON generations (lora_id);
--       jobs_train_user_day_idx ON jobs ((payload->>'userId'), created_at) WHERE type = 'train_lora'
--       (the 2-trainings-per-day count reads jobs, so deleting a character cannot reset it)

CREATE TABLE generations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  character_id    uuid NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  lora_id         uuid REFERENCES loras(id) ON DELETE SET NULL,
  base_model      text NOT NULL,
  face_method     text NOT NULL CHECK (face_method IN ('prompt_only','instantid','lora','lora_instantid')),
  prompt          text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 1000),
  negative_prompt text,
  num_images      smallint NOT NULL DEFAULT 1 CHECK (num_images BETWEEN 1 AND 4),
  seed            bigint NOT NULL,
  settings        jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  stage           text NOT NULL DEFAULT 'queued',
  progress        smallint NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  idempotency_key text,
  gpu_type        text,
  queue_ms        integer,
  cold_start_ms   integer,
  run_ms          integer,
  cost_usd        numeric(10,6),
  error_code      text,
  error_message   text,
  last_wake_at    timestamptz,              -- for poll-time re-wake throttling
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  completed_at    timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX generations_user_idx ON generations (user_id, created_at DESC);
CREATE INDEX generations_char_idx ON generations (character_id, created_at DESC);

CREATE TABLE generation_images (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  generation_id uuid NOT NULL REFERENCES generations(id) ON DELETE CASCADE,
  position      smallint NOT NULL CHECK (position BETWEEN 0 AND 3),
  seed          bigint NOT NULL,
  storage_key   text NOT NULL UNIQUE,       -- full-size WebP
  thumb_key     text NOT NULL,              -- 256 px WebP for the gallery grid
  width         integer NOT NULL,
  height        integer NOT NULL,
  face_detected boolean NOT NULL,
  arcface_score real,
  facenet_score real,
  clip_score    real,
  face_pose     jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (generation_id, position)
);

CREATE TABLE jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type         text NOT NULL CHECK (type IN ('analyze_photos','train_lora','generate')),
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','running','done','failed')),
  payload      jsonb NOT NULL,              -- e.g. {"generationId": "..."}
  result       jsonb,
  attempts     smallint NOT NULL DEFAULT 0,
  max_attempts smallint NOT NULL DEFAULT 3,
  run_after    timestamptz NOT NULL DEFAULT now(),   -- retry backoff
  locked_at    timestamptz,
  locked_by    text,                        -- worker container id
  last_error   text,
  request_id   text,                        -- trace back to the API request
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX jobs_waiting_idx ON jobs (run_after) WHERE status = 'waiting';
CREATE INDEX jobs_running_idx ON jobs (locked_at) WHERE status = 'running';

CREATE TABLE usage_events (               -- append-only cost ledger
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     text REFERENCES "user"(id) ON DELETE SET NULL,
  job_id      uuid REFERENCES jobs(id) ON DELETE SET NULL,
  kind        text NOT NULL CHECK (kind IN ('generate','train_lora','analyze_photos','bench')),
  gpu_type    text NOT NULL,
  gpu_seconds numeric(10,3) NOT NULL,
  cost_usd    numeric(10,6) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_events_time_idx ON usage_events (created_at);
CREATE INDEX usage_events_user_idx ON usage_events (user_id, created_at);

-- Test bench (M5), migration 0004_eval_tables. Written only by `clipcart-bench sync`.
CREATE TABLE eval_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- the bench uses uuid5(name|config sha)
  name               text NOT NULL UNIQUE,
  mode               text NOT NULL CHECK (mode IN ('smoke','quick','full')),
  status             text NOT NULL CHECK (status IN ('running','paused','done','failed')),
  git_commit         text NOT NULL,
  git_dirty          boolean NOT NULL DEFAULT false,
  prompt_set_version text NOT NULL,
  subject_set        text NOT NULL,
  calibration        jsonb NOT NULL,                 -- tau, its CI, FAR, counts
  config             jsonb NOT NULL,
  config_sha256      text NOT NULL,
  gpu_type           text NOT NULL,
  cost_basis         text NOT NULL,                  -- 'local_gpu (RTX 4050 Laptop)' = not billed
  image_count        integer NOT NULL DEFAULT 0,
  failed_count       integer NOT NULL DEFAULT 0,
  total_cost_usd     numeric(10,4) NOT NULL DEFAULT 0,
  summary            jsonb,                          -- the public BenchmarkRun (openapi), precomputed
  published          boolean NOT NULL DEFAULT false,
  published_at       timestamptz,
  notes              text,
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT published OR (mode <> 'smoke' AND status = 'done' AND summary IS NOT NULL AND NOT git_dirty))
);
CREATE INDEX eval_runs_published_idx ON eval_runs (finished_at DESC) WHERE published;

CREATE TABLE eval_results (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id            uuid NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  subject_code      text NOT NULL CHECK (subject_code ~ '^S[0-9]{2,3}$'),   -- never a real name
  subject_kind      text NOT NULL CHECK (subject_kind IN ('synthetic','consented')),
  prompt_id         text NOT NULL,
  prompt_category   text NOT NULL,
  base_model        text NOT NULL,
  face_method       text NOT NULL,
  seed              bigint NOT NULL,
  status            text NOT NULL CHECK (status IN ('succeeded','failed')),
  error_code        text,
  storage_key       text,          -- null for failed rows and public-numbers-only subjects
  thumb_key         text,
  face_detected     boolean NOT NULL DEFAULT false,
  identity_pass     boolean NOT NULL DEFAULT false,
  arcface_score     real,          -- vs the HOLDOUT centroid
  arcface_ref_score real,          -- vs the conditioning reference (copy diagnostic only)
  sface_score       real,
  clip_score        real,
  face_pose         jsonb,
  kps_dist          real,
  pose_copy         boolean,
  run_ms            integer NOT NULL,
  cost_usd          numeric(10,6) NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, subject_code, prompt_id, base_model, face_method, seed)
);
CREATE INDEX eval_results_run_idx ON eval_results (run_id, face_method);
-- + eval_runs_set_updated_at trigger (0002 pattern). `local`-scope subjects never get rows.
```

```sql
-- One row per worker process, refreshed every 30 s (migration 0005_worker_heartbeats; see §13).
CREATE TABLE worker_heartbeats (
  worker_id      text PRIMARY KEY,                 -- = jobs.locked_by ("host:pid"; Modal "modal:task:pid")
  kind           text NOT NULL CHECK (kind IN ('local','modal','bench')),
  host           text NOT NULL,
  job_types      text[] NOT NULL DEFAULT '{}',     -- what this process claims
  state          text NOT NULL CHECK (state IN ('starting','idle','busy','paused','stopped')),
  current_job_id uuid,                             -- no FK: account deletion removes jobs
  info           jsonb NOT NULL DEFAULT '{}',      -- only offload, version, pausedReason, videoEngine (V3)
  started_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX worker_heartbeats_seen_idx ON worker_heartbeats (last_seen_at DESC);
```

Object key layout (prefix per user and character so delete = delete one prefix):

```
u/{userId}/c/{characterId}/photos/{photoId}.{ext}             (+ {photoId}-thumb.webp, 256 px, written by the analyzer)
u/{userId}/c/{characterId}/gen/{generationId}/{position}.webp  (+ {position}-thumb.webp)
u/{userId}/gen/{generationId}/{position}.webp                  (a generation with no character: prompt_only, no score)
u/{userId}/c/{characterId}/vid/{videoId}/video.mp4             (+ poster.webp, poster-thumb.webp 256 px; V2, §14)
bench/{runId}/{subject}/{method}/{promptId}-{seed}.webp      (separate bucket)
```

### Photo analysis (M2)

One `analyze_photos` job per character (payload `{characterId, reason, photoIds?}`); the web app
reuses a waiting job under `pg_advisory_xact_lock(hashtext('analyze:' || characterId))`, and the
claim never takes a second analyze job for a character while one runs. Code:
`clipcart_core.photo_analysis` (one photo), `clipcart_core.photo_set` (the whole set, pure),
`clipcart_local.analyze` (the job). Runs on the CPU (`clipcart-local-worker --types analyze_photos`).

- Per-photo facts, written once (`character_photos.analysis` jsonb, `arcface_embedding`, bbox, pose):
  the generator's own decode (`load_reference`), then the first failing check wins:
  `unreadable`, `no_face`, `multiple_faces` (2nd face >= 25 % of the largest's area),
  `face_too_small` (< 64 px, the generator's limit), `too_blurry` (contrast-normalized Laplacian
  variance of the face at 112 px < 30). Invariant: accepted => usable as the InstantID reference.
- Set decision (re-run from stored facts on every job, so delete / re-check need no download):
  `duplicate` (same sha256 or cosine >= 0.97 to an older photo), `different_person` (majority
  anchor: most neighbours at cosine >= 0.30; accepted if in its core or cosine to the core
  centroid >= 0.28), quality = 0.30 frontal + 0.25 sharp + 0.20 size + 0.10 det + 0.15 consistency.
- Roles: holdouts = min(5, accepted // 4), sticky (a holdout that stays accepted keeps its role
  while the target allows; a new majority can still reject it as different_person), new ones by
  sha256(characterId:photoId). Holdouts are never the reference and never LoRA training data.
  `characters.arcface_ref` = normalized mean of the holdout embeddings (all accepted when none).
- Reference photo (one rule, worker and web): `status = 'accepted' AND role <> 'holdout'`
  ordered by `quality DESC NULLS LAST, created_at, id`.
- Generation guard: InstantID methods need >= 1 accepted non-holdout photo, else 409
  `PHOTOS_STILL_ANALYZING` (photos still being checked) or `NOT_ENOUGH_PHOTOS`. A photo whose
  check failed for good (`analysis.error`) is not counted as being checked.
- Queue safety: the web reuses only a job that is still `waiting` (else it queues a new one);
  analyze claims are serialized by an advisory lock; re-analyze takes a per-user lock for the cap
  of 3; a crashed worker's final failure puts its photos back to `uploaded` with an error.
- Thresholds are versioned (`ANALYZER_VERSION`); a new version re-analyses every photo.

### Migration order (drizzle)

- The drizzle migrator ignores `idx` and file names. It reads the newest `created_at` in
  `drizzle.__drizzle_migrations` and applies only journal entries whose `when` is greater. An entry dated before a
  migration a DB already applied is skipped there forever, with no error.
- Rule: branches that add migrations in parallel each date theirs after every `when` already in `dev` and already
  applied on the shared dev DB. Whoever merges LAST renumbers: new number after the last one in `dev`, new `when`
  after every known `when`, snapshot `prevId` set to the latest snapshot in `dev`, and SQL made idempotent
  (`CREATE ... IF NOT EXISTS`, constraints / FKs / triggers added inside `DO` blocks that check `pg_constraint` /
  `pg_trigger` first) when any DB may already have the old version.
- Example: the LoRA migration was `0006_loras` (when 1796729808587) and the dev DB applied it. `0007_videos`
  (1796796472859, on the dev DB) and V4's `0008_talking_videos` (1796810000000) came after it in `dev`, so it is now
  `0009_loras` (when 1796840000000, idempotent, snapshot chained on 0008). On the dev DB it runs once more and
  changes nothing; on a fresh or prod DB it creates everything. Cloud-first's `0010_*` (1796850000000) sorts after
  it and only needs its snapshot chained on 0009. `src/db/migrations-journal.test.ts` checks the order and the guards;
  `src/db/migration-0009-loras.test.ts` (opt-in, a throwaway local Postgres) proves both paths with the real migrator.

## 4. API

See [`api/openapi.yaml`](api/openapi.yaml). Open it in https://editor.swagger.io or the
VS Code "OpenAPI (Swagger) Editor" extension. Later served at `/docs` in the app.

## 5. Worker on Modal

- One Modal app `clipcart-worker`: `run_worker` (GPU, A10G), `train_worker` (GPU, M4 LoRA), `wake` (web endpoint, CPU), `sweep` (scheduled, CPU).
- Other GPUs for training (L4, A100-40GB) are NOT priced in `pricing.GPU_USD_S` and so cannot be used; their
  numbers (unverified estimates: L4 ~1.6x slower than the A10 at a similar price, A100-40GB ~2x faster at ~2.5x
  the price) need a re-check on modal.com/pricing and a new `RATES_DATE` first.
- Model weights on a Modal Volume (downloaded once). Loaded in `@modal.enter()` once per container.
- `wake`: checks bearer token, calls `run_worker.spawn()`, returns 202.
- `run_worker`: loop `takeNextJob → process → finishJob/failJob` until queue empty, then return. Container stays warm for `scaledown_window`.
- `sweep` every 30 min: reset `running` jobs with `locked_at` older than timeout (attempts < max → waiting, else failed); spawn worker if old waiting jobs exist; fail jobs waiting > 30 min. 30 min, not 1 min, so Neon can sleep (free plan: 100 CU-hours/month).
- Guards: `timeout` per function, `max_containers` (generate 1, train 1), Modal workspace budget.
- M3 as built (`ai_worker/worker/src/clipcart_worker/cloud_app.py` + `cloud/`, locked behind Gate G until the
  card is added; switch-over steps in [runbooks/modal-cutover.md](runbooks/modal-cutover.md)):
  - `run_worker` reuses the laptop worker's code (`clipcart_local.worker.run_loop` / `process_job`) by import, so
    both workers run every job the same way. Models load lazily inside the call, once per container (not in
    `@modal.enter()`), after `weights.check_ready`; a load failure opens a breaker stored in the Modal Dict
    `clipcart-worker-state` (6 h for missing weights, 15 min otherwise) and never fails a job.
  - Jobs claimed on Modal have `locked_by = 'modal:<task>:<pid>'`; the sweep only resets `modal:` generate jobs,
    never the laptop's, and fails jobs still waiting 30 min after `run_after` (retry backoff is safe).
  - Ledger rule: one `usage_events` row (`kind = 'generate'`) per attempt (success, retry, failure, skip,
    cancellation; a multi-image job is one attempt however many images it makes), plus container overhead rows with `job_id` and `user_id` NULL (boot estimate, idle, 120 s
    scaledown tail). On a final state `generations.cost_usd` and `jobs.result.costUsd` are the same sum of the
    job's rows; `jobs.result.pipeline = 'modal'`. The budget is checked before every claim.
  - `wake` and `sweep` run on a light CPU image (stdlib + psycopg only); they fail open with one spawn when the
    DB is unreachable (safe because `run_worker` has `max_containers = 1`).
- M4 LoRA as built (locked until runbook section 10; the web flag `LORA_ENABLED` is off by default):
  - `train_worker` (A10, `max_containers = 1`, `retries = 0`, timeout 2700 s, scaledown 60 s) trains ONE LoRA per
    call (`cloud/train.py`, our own small trainer `clipcart_core/lora/train.py`: one caption `a photo of ohwx
    person`, face-centred crops, UNet attention LoRA via peft, no prior preservation). Jobs `type = 'train_lora'`,
    payload `{loraId, characterId, userId}`, `max_attempts = 1` (every failure is final), `locked_by =
    'modal-train:<task>:<pid>'` (never `modal:`: the generate sweep and the laptop never touch them).
  - The file goes to the Modal Volume `clipcart-loras` (`/loras`) at `u/{userId}/c/{characterId}/{loraId}.safetensors`
    (written to a `.tmp` dir, renamed, then `commit()`); `loras.volume_path` stores that path. It never goes to S3
    and the API never returns it. `run_worker` mounts the Volume read-side (one `reload()` when a file is missing).
  - Generation: `lora` = the LoRA on plain SDXL (prompt_only base), `lora_instantid` = LoRA + InstantID. The engine
    loads the LoRA for one call and always unloads it, restoring the exact attention processors and every
    `requires_grad` flag (peft flips them; the tiny A/B/A test caught the drift); a LoRA layer left behind retires
    the container (`INTERNAL/lora_unload_failed`). LoRA needs `offload = none`, so it runs on Modal only.
  - `wake` also runs the training spawn check (waiting training, none running, spend + reserve <= budget, breaker
    closed); it fails CLOSED on a DB error, and the wake response is unchanged. The `sweep` mounts the LoRA Volume:
    it fails stale (15 min without heartbeat), overdue (90 min waiting) and orphan trainings, spawns
    `train_worker` when needed and deletes LoRA files whose lora row is not queued/training/ready (character or
    account deleted -> file gone within 30 min).
  - Training deadline (decided 2026-12-09): the standard preset's soft deadline is **2000 s**, not the 2200 s of the
    first plan. Why: every queued/running training reserves its worst case (soft deadline + 60 s cleanup + 15 s boot
    at the worst A10 rate, ~$0.000398/s). At 2000 s that is $0.827, so the default `DAILY_BUDGET_USD = 1.00` still
    leaves ~$0.17 for images on a training day; 2200 s would reserve $0.906 and leave ~$0.09 (barely one 4-image
    job). The cost: less headroom. The estimate is 180 s load + 800 steps x 1.8 s/step = ~1620 s (27 min), 19%
    under 2000 s; the run still fits at up to ~2.27 s/step. Past the deadline the training fails for good
    (`TIMEOUT/soft_deadline`, `max_attempts = 1`) and its seconds are charged. The hard Modal timeout stays 2700 s
    (>= 2000 + 300 s for load, save and commit). If the first real run (runbook section 10 step 6) measures more
    than ~2.0 s/step, raise `soft_deadline_s` in `clipcart_core/lora/presets.py` and `lora-presets.json` together
    (a parity test keeps them equal; `test_lora_presets.py` fails if a reserve passes the budget), plus
    `TRAIN_MAX_SOFT_DEADLINE_S`, and redo the budget line in runbook step 4. Quick stays 1200 s (~10 min est.).

## 6. Live progress

Worker writes `stage` + `progress` (throttled to ≤1 write/s). UI polls `GET /generations/{id}`.
Stages: queued → starting_gpu → loading_model → generating (step n/N) → scoring → uploading → done.
Several images (`numImages` 2-4) run one after another, seed `seed + i`: image k of n owns 1/n of the `generating` bar, and only the last image reports scoring/uploading, so neither the value nor the stage label goes back. Each image is saved (row + objects) as soon as it is made; a retry only makes the missing positions.
Partial rule: the loop stops at the first failed image. Retryable with attempts left → back to `waiting`, saved images kept; otherwise with ≥1 image → `succeeded` with `error_code` set and "Made k of n images. …" as the message; with none → `failed` as before.

## 7. Errors and logging

- `X-Request-Id` on every request; copied into `jobs.request_id`; logged by the worker.
- JSON logs: pino (Next.js), structlog (Python). Fields: ts, level, msg, requestId, userId, jobId, generationId, durationMs.
- No Sentry (D16). Unhandled errors are logged as JSON with stack traces and requestId; job failures are kept in the DB.
- Durable error record in DB: `jobs.last_error`, `*.error_code`, `*.error_message`.
- Error codes split into retryable (GPU_OUT_OF_MEMORY, TIMEOUT, WORKER_CRASHED, STORAGE_ERROR) and final (NO_FACE_IN_REFERENCE, LORA_FILE_MISSING, NOT_ENOUGH_PHOTOS, VALIDATION).
- M4 reasons (all final; exit codes 50-56 in `clipcart_worker/exit_codes.py`): `LORA_FILE_MISSING/lora_file_missing`,
  `LORA_FILE_MISSING/lora_not_on_this_worker` (the laptop), `VALIDATION_FAILED/lora_file_invalid`,
  `VALIDATION_FAILED/lora_needs_full_gpu`, `NOT_ENOUGH_PHOTOS/photos_removed`, `INTERNAL/non_finite_loss`,
  `INTERNAL/lora_unload_failed` (retires the container). A training job is never retried (`max_attempts = 1`).
- Retry with backoff: `run_after = now() + 30s * 2^attempts`.
- Users see `code` + safe message + requestId; never stack traces.

## 8. Cost guards

| Layer | Guard | Default |
|---|---|---|
| Modal | Workspace budget | $30/month |
| Modal | `timeout` | generate 300 s (M0 CLI) / 2520 s per M3 `run_worker` call (covers a 4-image job claimed at the 1200 s drain stop), analyze 300 s, train 2700 s (`train_worker`: the largest soft deadline 2000 s + 300 s and more; a hung run costs at most ~$1.11) |
| Modal | `max_containers` | generate 1 (M3: one A10 drains the queue serially; extra wakes queue as inputs), train 1 |
| Modal | `scaledown_window` | 120 s |
| App | Kill switch env `GENERATION_ENABLED` | true |
| App | Global daily budget `DAILY_BUDGET_USD` (sum of usage_events today) | 1.00 |
| App | Per user per day (same for every signed-in user; no allowlist) | 50 images (`DAILY_IMAGE_LIMIT_PER_USER`; counts requested images: sum of `numImages` of today's queued, running and succeeded generations), 2 LoRA trainings (counted from `jobs`, any state, also after the character is deleted) |
| App | LoRA training (M4, `LORA_ENABLED`) | 1 queued/running training per user and per character; steps <= 1500; soft deadline quick 1200 s / standard 2000 s (why 2000: §5 "Training deadline"); every queued/running training reserves its worst case (quick $0.508, standard $0.827) and the POST refuses when today's spend + reserves + the new reserve > `DAILY_BUDGET_USD`; the training and generation POSTs share the per-user advisory lock `gen:<userId>` and the generation check also counts the reserves; the worker re-checks spend + reserve before it claims |
| App | Queued jobs per user | 3 generations and 8 images (queued + running) |
| App | Characters per user | 5 |
| App | Guests ("Try it free", Better Auth `anonymous` plugin, `src/server/guests.ts`; constants in `guards.ts`) | 1 image per guest (`numImages` forced to 1), 1 guest image per client IP per UTC day (a keyed hash of the IP in `generations.guest_ip_hash`, never the IP), 30 guest images per UTC day site-wide, 1 character with 1 photo; every other write is 403 `SIGN_UP_REQUIRED`. Signing up or in as a guest moves the guest's rows (and copies its files to the new `u/{userId}/` prefix) before Better Auth deletes the guest. The Modal sweep deletes guests not linked within 24 h (step `guests`); their files go with the daily orphan pass, which keeps any file whose row still exists |
| App | Input caps | ≤4 images, ≤50 steps, ≤1216 px, prompt ≤1000 chars, ≤20 photos, ≤5 MB each after browser resize to 1536 px |
| App | Idempotency-Key on paid POSTs | 24 h |
| Queue | max_attempts | 3 (train_lora: 1) |
| Bench | `--max-cost` flag; quick mode by default | $1 |
| Neon | Sweeper every 30 min, not every minute | — |
| Storage | Sweeper deletes `pending_upload` leftovers after 1 day (Neon stores lifecycle rules but does not run them) | — |
| Storage | Egress budget 5 GB/month: WebP not PNG, 256 px thumbnails in grids, `Cache-Control` on objects, signed URLs reused within the hour, Modal caches photos on its Volume, LoRAs never leave Modal | — |

## 9. Code layout

```
clipcart/
├─ apps/
│  └─ web/                     Next.js 16 (UI + API route handlers)
│     ├─ src/app/              pages and /api routes
│     ├─ src/server/           auth, db, queue, storage, modal, guards, logger
│     ├─ src/db/               Drizzle schema + migrations
│     └─ src/lib/              zod schemas shared by UI and API
├─ ai_worker/                  uv workspace
│  ├─ core/                    pipelines, face analysis, scoring (shared)
│  ├─ worker/                  Modal app
│  └─ bench/                   test bench CLI + prompt sets + configs
├─ docs/
├─ .github/workflows/
├─ package.json  pnpm-workspace.yaml
└─ .env.example
```

Worker and bench import the same `core`, so the bench measures exactly what production runs.

## 10. Environments and secrets

Three environments: local, preview, production. Separate Neon branch (database project and files project) and
Modal environment for dev vs prod. `.env.example` committed, real `.env*` git-ignored.
Validated at startup with zod; the app refuses to boot if one is missing.

Web (Vercel env vars): `DATABASE_URL`, `BETTER_AUTH_SECRET`,
`BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `S3_ENDPOINT`,
`S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `WORKER_MODE`, `MODAL_WAKE_URL`,
`MODAL_WAKE_TOKEN`, `GENERATION_ENABLED`, `DAILY_BUDGET_USD`.

Web also reads `WORKER_MODE` (`local` = the laptop worker polls, default; `modal` = the API wakes the Modal
worker). In modal mode `MODAL_WAKE_URL` (https, or http on loopback) and `MODAL_WAKE_TOKEN` (32+ chars) are
required at boot; in local mode they may be empty.

Google sign-in is optional: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are both set or both empty (one
alone fails boot and `next build`). Both empty = no Google button; sign-in/social and link-social answer
404 and the callback only redirects to an error page. On Vercel they are set for Production only, because
preview URLs are not registered redirect URIs. Linking rule: Google joins
an existing password account only from a signed-in password session and only when Google's email is verified
and the same (`/connect-google`); it never joins one on its own (pre-hijack), not even
after the email is verified. A Google sign-up whose email Google has not verified is refused. Setup:
[`runbooks/google-oauth.md`](runbooks/google-oauth.md).

Web hardening (QA round 1): signed-in `/api/v1` writes from another origin get 403 `INVALID_ORIGIN` (Better
Auth's own rule for `/api/auth/*`, on top of SameSite=Lax cookies); every response carries a CSP with
`frame-ancestors 'none'` (no `script-src` yet: Next.js inline scripts would need nonces), `X-Frame-Options`,
`nosniff`, `Referrer-Policy` and HSTS; upload URLs sign `Content-Type` and `Content-Length`; sign-up and
profile updates cap the name at 100 characters and take only an https image link.

Worker (Modal Secret `clipcart-dev`; `clipcart-prod` later): `DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`,
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `MODAL_WAKE_TOKEN`, `DAILY_BUDGET_USD` (same value
as the web app's).

Storage credentials are scoped to one branch: the `dev` credential cannot touch `main` (prod).
The worker only needs read + write; nothing gets delete-bucket rights it doesn't need.
Known gap: Neon `DeleteObject` is a soft delete with undocumented retention.

## 11. Test bench

Code and runbook: `ai_worker/bench` (`clipcart-bench`, see `ai_worker/bench/README.md`). Summary:
- Subjects: synthetic people (`subjects-v1`), each photo its own SDXL + IP-Adapter Plus-Face render
  (own seed and prompt), so a holdout is never the reference's render. Roles come from the product's
  `photo_set.decide()` unchanged; fewer than 12 accepted photos (3 holdouts) refuses a subject.
  Drifting photos are replaced, then dropped; gates G1-G5 + H are measured and recorded. Fallback:
  a pre-declared replacement round, then synthetic + consented pools (F2) or consented only (F1).
  Consented people live outside the repo; their consent record sets what may be published.
- Versioned prompt set v1 (24 prompts, 8 categories, frozen by a lock file), seeds 1001-4004.
- Every method on the same subjects, prompts and seeds, cell by cell (paired).
- Calibration (tau): 32 out-of-pool identities (C000.., own seed namespace, never benchmarked; one
  pre-declared top-up of 16). **Method changed 2026-12-08 from 2x2 SDXL sheets to IP-Adapter
  siblings:** each identity is now one plain seed face + 4 separate IP-Adapter Plus-Face photos at
  768 px, the path `subjects pilot`/`build` already proved. Reason: on the RTX 4050 SDXL drew grids of
  ~20 tiny faces or grey 3D busts instead of a 2x2 sheet; 1 of 11 sheets was usable (~220-340 s per
  sheet). Downstream is unchanged (4 usable photos that `decide` accepts as one person, K = 3
  gallery, tau at 1 % FAR, identity bootstrap CI, gate: >= 24 identities, >= 2 000 impostors, CI
  width <= 0.08). Cost: 5 renders x ~40 s per identity, ~1.8 h for 32, ~0.9 h for the top-up; the
  pool is saved after every identity so a crash resumes. Old recipe kept as `--recipe sheet`.
- Metrics: identity pass rate against the HOLDOUT centroid at a calibrated tau (out-of-pool, FAR 1 %,
  CI from resampling identities, counts stated), ArcFace/SFace means, face-detect rate, CLIP score,
  pose-copy rate (+ "copies the reference" flag and no-copy pass rate), floor and ceiling rows,
  diversity, s/image, $/image.
- 95 % CIs from a crossed, paired bootstrap over subjects AND prompts; per-category breakdown.
- Smoke (4 images, never published), quick (128 images, draft settings), full (Modal, later).
- Every run stores git commit, config hash, prompt-set version; resumable local ledger; results
  synced to the `eval_*` tables only after the run.

## 12. Testing

Approach to be provided by the user before building starts.

## 13. Housekeeping (laptop worker, account deletion, worker status)

**Who cleans what** (each cleanup has exactly one owner, so two cleaners never fight):

| Cleanup | Owner | Rule |
|---|---|---|
| `modal:` jobs stuck in `running` | Modal `sweep` (every 30 min) | `locked_at` older than 900 s |
| this host's stuck jobs | laptop worker at startup (`PgRepo.reset_stale`) | `locked_by LIKE '<host>:%'`, older than 10 min |
| a `generate_video` or `generate_talking` job stuck on this host | laptop worker at startup (`PgRepo.reset_stale`) | the same rule; the video goes back to `queued` (or `failed` / `WORKER_CRASHED` when out of attempts) |
| a `generate_video` or `generate_talking` job stuck on another dead local worker | laptop sweeper `stuck_videos` | the `stuck` rule with `videos.updated_at` as progress (a crash plus a restart within 10 min is caught here, not by `reset_stale`) |
| `generate_video` / `generate_talking` jobs waiting 30 min | the web only (lazy expiry, `expireOverdueVideosForUser`) | code `TIMEOUT`, reason `queue_timeout`, "No video worker picked this up within 30 minutes. Try again." |
| video jobs on Modal | never: Modal claims only `generate` | – |
| any other non-Modal stuck `generate` job | laptop sweeper `stuck` | running 10+ min, no progress (`generations.updated_at`) for 10+ min, and its worker is gone (no fresh heartbeat for that exact `locked_by`) or it hit the 90-min ceiling; never `modal:%`, never its own id |
| `generate` jobs waiting 30 min past `run_after` | Modal `sweep`, laptop sweeper `overdue`, and the web (lazy expiry, per user) | the same SQL text, code `TIMEOUT`, reason `queue_timeout`, message "No GPU worker picked this up within 30 minutes. Try again." (idempotent, so running more than one is harmless) |
| photos still `pending_upload` after a day | laptop sweeper `pending_uploads` | delete the object, then the row; a failed object delete keeps the row for the next run |
| heartbeat rows not seen for 7 days | laptop sweeper `heartbeats` | – |
| files whose user is gone | laptop sweeper `orphans`, timer mode (worker, once a day) | older than 24 h; breaker on |
| files whose row is gone but the user exists | a person: `sweep.ps1 orphans --apply --delete` | dry run by default |
| `analyze_photos` / `train_lora` jobs | their own tracks | the sweeper never touches other job types |

**Laptop sweeper** (`ai_worker/local_gpu/src/clipcart_local/sweeper.py`, `sweeper_sql.py`). The worker runs the DB steps
at startup (before its first claim) and every 10 minutes while idle, each step in its own `try` with its own short-lived
connection. The orphan pass lists `u/`, classifies every key (`unknown` keys are never deleted, objects under 24 h are
skipped, then `alive` / `user_gone` / `orphan` from batched lookups), and trips a breaker (exit 2, nothing deleted) when
the user table is empty or when more than 20 and more than half of the known keys look dead (`--force` overrides only
the ratio). The CLI is a dry run unless `--apply` (DB writes rolled back; nothing deleted from storage).

**Lazy expiry** (`apps/web/src/server/housekeeping.ts`, SQL in `overdue-sql.ts`). With the laptop off nothing sweeps,
so the generation list, the generation detail and create (before the queue-limit check) call `expireOverdueForUser`:
one `EXISTS` query normally; when the user has a queued generation older than 30 minutes, one statement fails that
user's overdue `generate` jobs (`FOR UPDATE SKIP LOCKED`) and their queued generations, with Modal's exact values.
Generations without a job are never touched. Failed images do not count against the daily limit.

**Worker heartbeat and badge.** The local worker writes its row every 30 s on its own thread and connection
(`starting`, `idle`, `busy` + `current_job_id`, `paused` with `pausedReason=gpu_in_use` while the bench holds the GPU
lock, `stopped` on exit). Its `info` holds only allow-listed keys: `offload`, `version`, `pausedReason` and (V3) a
video worker's `videoEngine` capabilities (§14.1). It never raises; a missing table turns it off. `GET /api/v1/worker-status` reads rows seen in
the last 10 minutes by DB time (memoized 15 s) and `computeWorkerStatus` keeps only `kind='local'` rows whose
`job_types` include `generate`, younger than 120 s and not `stopped`, and the freshest of those rows decides (after a crash the restarted
process's newer `starting` row beats the dead one's last `idle`): an analyzer-only process or a bench run never
shows "online". Rows whose `worker_id` starts with `test:` are ignored, and no test writes heartbeat rows outside a
throwaway schema. Modal mode always shows "On demand".

**Auto-start on Windows** (`ai_worker/local_gpu/service/`). A scheduled task at logon (60 s delay, Interactive / Limited,
no stored password) runs `run-worker-service.ps1`, a single-instance supervisor (named mutex) at below-normal priority
that restarts the worker by exit code (0 again; 3 wait 10 min; 4 wait 60 s; 5 wait 10 s; 41 stop; else backoff
10/30/60/120/300 s). A stop file (`worker-control.ps1 pause`) makes the worker exit after its current job and frees the
GPU. The worker and the bench share one lock file (`%LOCALAPPDATA%\clipcart\gpu.lock`, byte 0). Steps:
[runbooks/local-worker-ops.md](runbooks/local-worker-ops.md).

**Account deletion** (`DELETE /api/v1/account`, `apps/web/src/server/account-erasure.ts`). Email typed again + password
(Better Auth's own verifier, `$context.password.verify`; a wrong password waits 1 s and deletes nothing). A user with no
password (signed up with Google) sends no password; instead the session must be fresh: created within the last 10
minutes (`session.createdAt`, read from the database because writes skip the cookie cache; Better Auth's `freshAge` is set
to the same window). A session refresh moves only `expiresAt`, so an old or stolen cookie stays stale and gets 403
`REAUTH_REQUIRED`; the dialog then offers "Sign in with Google again", which makes a new session and returns to
`/account?deleting=1` with the dialog open. The rule lives in `apps/web/src/lib/account-delete.ts`. Order:
storage pass 1 (`u/{userId}/`, retried 3 times in the request; if it still fails: 503 `STORAGE_UNAVAILABLE`, database untouched, a retry is safe) → one transaction (the user's jobs of every type by
`generationId` / `characterId`, verification rows, then the user row, which cascades to sessions, accounts, characters,
photos with face embeddings, generations and images) → storage pass 2 (catches an image a worker uploaded meanwhile) →
expire every Better Auth cookie. Kept on purpose: `usage_events` rows for cost totals, with `user_id` set to NULL.
Never blocked by a running job: the worker loses its row and its next guarded write raises `LostLock`. Files the best-effort
second pass could not delete are left for the sweeper's daily `user_gone` pass (the response says `filesPending`), so
no manual step is needed. Cookie cache: every write request (non-GET) re-reads the session row (`disableCookieCache`), so a
replayed cookie of a deleted account gets 401; the cost is one session read per write. GETs keep the 5-minute cache, so
for up to 5 minutes a replayed cookie can read the (now empty) user-scoped lists. Known gap: Neon object deletes are
soft deletes with undocumented retention (§10).

## 14. Video (V2: image -> video)

**What it does.** A signed-in user animates one of their generated images or an accepted character photo into a 3-5 s
clip (`/videos/new?generationId=&imageId=` or `?characterId=&photoId=`; list `/videos`; detail `/videos/{id}` with live
progress, player, download and delete; the gallery's Images | Videos view is kept in the URL as `?tab=videos`).
Switched on by `VIDEO_ENABLED=true` (unset = off, like `GENERATION_ENABLED`; POST answers 503 `VIDEO_DISABLED`). The
`(app)` layout passes only that boolean to the browser (`VideoFeatureProvider`), so when videos are off the Animate
buttons are hidden and the Animate page explains it before anything is filled in. Caps per user: 2 queued or running videos (429 `USER_QUEUE_LIMIT`), 10 per UTC day
(429 `USER_DAILY_LIMIT`; failed and canceled ones do not count). There is **no global budget gate** for videos (owner
decision: local videos cost $0); a paid or cloud engine must add the `usage_events` budget check before it ships.

**Table `videos`** (migration `0007_videos`). One row per clip: owner, character, source (`source_kind`
`generation_image` | `character_photo`, nullable FKs to the generation, image and photo that go NULL when the source is
deleted, plus a copy of the source `storage_key`), the request (`prompt` 1-500, `duration_s` 1-10 (the API allows 3-5),
`motion`, `aspect`, `seed`, `settings` jsonb for one plug-in), progress (`status`, `stage`
queued/preparing/loading_model/rendering/uploading/done, `progress`), the output (`engine` e.g. `kenburns@1`,
`storage_key` / `poster_key` / `thumb_key`, size, fps, frames, `duration_ms`, `size_bytes` <= 50 MB), timings and the
error. CHECKs: the source columns match `source_kind`; a `succeeded` row has all three keys. A separate table, not a kind
on `generations`, so every image query, the image worker, the bench and the gallery stay unchanged.

**Job type `generate_video`**, payload `{videoId, characterId}`. `characterId` makes the worker's `--user-email-like`
filter and account erasure (jobs by `characterId`) cover video jobs with no SQL change. Modal never claims it
(`QueueOps(types=("generate",))`).

**The plug-in interface** (`ai_worker/core/src/clipcart_core/video/`). `api.py`: a `VideoEngine` has `name`, `version`,
`needs_gpu`, `capabilities` (V3, §14.1), `check()` (startup; raises `EngineUnavailable`), `load()` / `unload()`,
`plan(src_w, src_h, request: VideoRequest) -> VideoSettings` (V3; model-specific size and frame rules stay in the plug-in) and
`make_video(image, prompt, settings, out_path, ctx) -> VideoFile`. The plug-in only writes the mp4; the worker does
the source load (`prepare.py`: header size checked before decode, EXIF, any mode to RGB), the ffprobe validation (h264,
yuv420p, planned size, duration, moov before mdat, <= 50 MB), the poster and its thumbnail, the upload and the DB.
`registry.py` loads engines lazily (`CLIPCART_VIDEO_ENGINE` or `--video-engine`, default `kenburns`), so swapping in
a real model is one registry entry plus one env value. Argument rule for any plug-in that shells out: argv holds only
numbers, enum-mapped strings and paths inside the run's tmp dir; the prompt never reaches argv or logs.

**The placeholder** (`kenburns.py`). CPU only (`needs_gpu=False`): ffmpeg `zoompan` (smoothstep-eased zoom or pan over
a 2x supersampled crop) + libx264 High 4.0, yuv420p, `+faststart`, 24 fps, no audio. Sizes: landscape 1024x576,
portrait 576x1024, square 768x768, source = long side 1024 (multiples of 16). About 1 s per clip. ffmpeg progress goes
to a file (`-progress`), polled every 250 ms with the deadline (Windows cannot poll a pipe).

**Worker wiring** (`ai_worker/local_gpu`). Default types are `generate,analyze_photos,generate_video`. The engine is
loaded and checked before the GPU rule (`needs_gpu = "generate" in types or ("generate_video" in types and
engine.needs_gpu)`), which alone controls the CUDA check, the GPU lock and the heartbeat offload info. A failed check
with the default types drops `generate_video` with a `video_disabled` warning (images keep running); with an explicit
`--types generate_video` it is exit 3. A video-only placeholder worker loads neither SDXL nor the face models, imports no
torch and never takes the GPU lock, so it runs beside the bench and the SDXL worker. `video_job.process_video` fails a
video whose source row was deleted (`SOURCE_MISSING`, final) before downloading; `VideoRepo.touch` (before the upload)
requires the job lock AND a `running` video row, so a cancel, an erasure or a character delete that cascaded the row
yields `LostLock` and nothing is uploaded; `finish_success` raises `LostLock` when either update hits 0 rows and the
worker then deletes its three keys. An upload that fails part-way deletes what it already uploaded before the
failure is recorded, and a cancel removes any files an earlier attempt left. Retryable: `TIMEOUT`, `ENGINE_UNAVAILABLE`, `STORAGE_ERROR`, `GPU_OUT_OF_MEMORY`,
`WORKER_CRASHED` (30 s x 2^attempts, 3 attempts). The crash and Ctrl-C paths of `run_loop` dispatch by job type.

**Storage and playback.** `video/mp4` and `image/webp`, `Cache-Control: private, max-age=31536000, immutable`. The
player uses the presigned GET directly (no `crossOrigin`, so no bucket CORS for GET; Range requests answer 206, tested
against Neon), never autoplays, `preload="metadata"`, grids show only the 256 px poster thumb (egress). Download is a
same-origin route that 302s to a 5-minute presigned URL with `Content-Disposition: attachment`. Deletes: a video delete
removes its `vid/{id}/` prefix; a character delete refuses while a video is `running` (409 `CHARACTER_BUSY`), retires
the waiting video jobs and removes the whole character prefix; account erasure needs no change (cascades, the
`characterId` job clause and both `u/{userId}/` storage passes); generation and photo deletes leave a finished video in
place (its source link goes null) and make a queued one fail `SOURCE_MISSING`. The sweeper knows the `vid/` key layout
(an explicit `video` branch), so the daily `user_gone` pass is the backstop for video files too.

**Real model (follow-up, not built).** First choice LTX-Video 2B distilled (diffusers, group offload, T5 on CPU,
VAE tiling; 768x448 / 448x768 / 576x576, 8k+1 frames); fallback Wan 2.2 TI2V-5B. It needs a `GpuSlot` (one heavy model on
the 6 GB GPU at a time), `ffmpeg.encode_frames`, a weights manifest entry and a THIRD_PARTY_NOTICES row; the worker,
DB, API and UI do not change. Gate: peak VRAM under 5.6 GB for 5 s at 768x448.

**Migration note (resolved: loras is now `0009_loras`, see §3 "Migration order").** `0007_videos` is numbered 0007 and its journal `when`
(1796796472859) is after the parked lora branch's `0006_loras` (1796729808587), which the dev DB has already applied.
The drizzle migrator ignores `idx` and applies an entry only when its `when` is greater than the newest applied one, so
any DB that applied 0007 without 0006 (prod, CI, a fresh branch) will **silently skip loras**. At that merge either
renumber loras to `0008_loras` with a new `when` and idempotent SQL (`CREATE TABLE IF NOT EXISTS`, constraints inside
`DO $$ ... IF NOT EXISTS ...`), because dev already has the table, or mark it applied by hand.
`apps/web/src/db/migrations-journal.test.ts` guards the order. The next `db:generate` comes out as `0008_*` by itself.

### 14.1 Video controls (V3: camera presets, intensity, start + end frame)

**What the user picks.** On `/videos/new`: a camera preset (18 tiles, each a CSS loop over the user's own thumbnail),
an intensity (0-100, step 5, "Subtle" 0-24 / "Medium" 25-74 / "Strong" 75-100) and, optionally, an END frame: another
accepted photo or generated image of the SAME character (a picker dialog with Photos | Generated tabs, loaded on the
first open). The clip moves on the start frame, then blends into the end frame.

**Cameras** (`VIDEO_CAMERAS` in `apps/web/src/db/schema.ts` == `clipcart_core.video.api.CAMERAS` == openapi
`VideoCamera`, contract-tested): `auto, zoom_in, zoom_out, pan_left, pan_right` (the V2 motions, first and in the same
order), `static, slow_push, dolly_in, dolly_out, crash_zoom, whip_pan, tilt_up, tilt_down, crane_up, crane_down,
orbit_left, orbit_right, handheld`. `videos.motion` keeps the nearest legacy motion (`VIDEO_CAMERA_MOTION` ==
`CAMERA_TO_MOTION`): static, tilt_up, tilt_down, handheld -> auto; slow_push, dolly_in, crash_zoom, crane_down ->
zoom_in; dolly_out, crane_up -> zoom_out; orbit_left -> pan_left; whip_pan, orbit_right -> pan_right. So the 0007
CHECK is unchanged and V2 readers still see a valid motion.

**Intensity.** `k = intensity / 50` scales every amplitude: 50 gives exactly the V2 filter strings (a golden test pins
them), 0 is a still frame for every preset, 100 doubles the move (largest zoom 1.9, crash zoom). `static` ignores it.

**`videos.settings` v1** (written only by the server; no migration, the column is jsonb with no CHECK):
`{"v":1, "camera":"dolly_in", "intensity":70, "end":{"kind":"generation_image","imageId":…,"generationId":…}}` or
`"end":{"kind":"character_photo","photoId":…}`; no `end` = no end frame. Ids only, never a storage key. A V2 row holds
`{}` and reads as camera = motion, intensity 50, no end frame. The API serializer reads it field by field (junk falls
back, never a 500) and reports `camera`, `intensity` and `endFrame` (`{kind, generationId, imageId, photoId,
thumbnailUrl}`; all null once that image or photo is deleted, or when the id is not this user's and character's).

**API.** `POST /api/v1/videos` takes `camera` (or V2's `motion`, not both: 422 on `motion`), `intensity` (default 50)
and `endFrame` (the `source` union, nullable). Order: body (422; an end frame equal to the source is 422 `endFrame`),
replay, the capabilities check below (422 per unsupported field), source (404/409), end frame (404 for another user's
or a missing image or photo, whatever the reason; 409 `SOURCE_NOT_READY` for a photo that did not pass the face check;
then 422 `endFrame` "The end frame must show the same character." — the ownership 404 always comes first, so another
user's image never reveals its character), then V2's lock, caps and insert. An end-frame video counts as one video.

**End frame rendering** (`kenburns.build_graph`, 24 fps, D seconds, N = 24·D frames): the start segment runs the
camera for N1 = N − 12 frames; a fixed crossfade (`xfade=transition=fade`) of NX = 6·D + 6 frames (1.0 / 1.25 / 1.5 s
for 3 / 4 / 5 s) starts at O = 18·(D − 1) frames (1.5 / 2.25 / 3.0 s); the end image holds for the last 12 frames
(0.5 s). O + NX = N1 and O + N2 = N exactly, so every time is an exact decimal and the output has exactly N frames.
The end image is fitted like the source (center crop, 2x supersample); too small a crop is `end_source_too_small`.
One `-filter_complex` argv element refers to the inputs only as `[0:v]`/`[1:v]`; the paths are separate argv
elements. The poster is still the first frame (the start image).

**Source checks (both frames, once, before any download; V2's rule).** The start by its null FK (V2, unchanged); the end
by `VideoRepo.load_end_source`, a lookup scoped to the video's `user_id` AND `character_id` (so a tampered
`settings.end` can never point the worker at another user's or character's image). Row gone → final
`SOURCE_MISSING / end_source_deleted` ("The end image was deleted before the video started."), nothing downloaded;
row there but file gone → the same; storage error → retryable `STORAGE_ERROR / end_source_download_failed`; an
unreadable, too large or too small end image → final `VALIDATION_FAILED / end_source_*`. A frame deleted DURING the
~1 s render does not stop the video (the same as a delete right after success; its ids then read null). A tampered
`settings` (bad camera, intensity not an int in 0..100, a bad `end`) is a final `invalid_payload` before any download.

**Capabilities: engine → heartbeat → intersection → UI, API and worker.**
- The engine declares `capabilities: VideoCapabilities {cameras, intensity, end_frame, durations, aspects}`. Ken Burns
  computes it in `check()` from `ffmpeg -filters` (name column only): `zoompan` is required; no `xfade` → no end
  frames; no `tmix` → no crash_zoom / whip_pan; no `perspective` → no orbits. An engine without the attribute counts
  as LEGACY (the five motions, no intensity, no end frame).
- The worker publishes `info.videoEngine = {engine:"kenburns@2", cameras, intensity, endFrame, durations, aspects}`
  in its heartbeat (`videoEngine` is now on the `INFO_KEYS` allow-list; test runs write no heartbeat).
- `GET /api/v1/videos/capabilities` (memoized 15 s, `no-store`, never exposes host or worker ids) takes the
  INTERSECTION over fresh (< 120 s), not stopped, `kind='local'` rows that claim `generate_video` (`test:` ids
  ignored). A row without a valid `videoEngine` (a pre-V3 worker) counts as LEGACY, so while an outdated worker is
  online the UI hides the V3 options and the API refuses them. `auto` is always offered. No such row → the full
  placeholder set (`source: "default"`).
- The UI greys out unsupported cameras, durations and aspects, hides the end frame field and disables intensity; a
  422 on `camera`/`endFrame` reloads the capabilities once. The API answers 422 per unsupported field (intensity is
  never refused). The worker is the last word: an unsupported camera, end frame, duration or aspect is a final
  `VALIDATION_FAILED / unsupported_setting` before any download; unsupported intensity is logged
  (`intensity_ignored`) and rendered at 50.
- A real engine plugs in by declaring `capabilities` and reading `VideoSettings.camera / intensity / end_image` in
  `plan()`/`make_video()`; the worker, the web app and the UI follow its declaration with no change. The test-only
  `ltx_modal` engine does exactly this: every camera becomes a prompt phrase, `intensity=False` (a phrase cannot scale;
  such jobs render at 50 with `intensity_ignored`), `end_frame=True` (make_video sends `end_image_png`, the same call
  as `make_keyframe_video`).

**Why no migration** (ids in `settings` instead of FK columns):

| | FK columns (`end_kind`, `end_image_id`, `end_generation_id`, `end_photo_id`, `end_storage_key`) | Ids in `settings.end` + checks (chosen) |
|---|---|---|
| Migration | Yes: `0008`, 5 columns, 3 FKs ON DELETE SET NULL, 3 indexes, a CHECK; ordering risk with later migrations | None |
| Deleted end detected by | the FK going null | the worker's lookup by id, scoped to user and character (missing → `SOURCE_MISSING`) |
| Ownership | create time only | create time AND the worker's scoped lookup |
| Stale data | none | ids stay in the jsonb after a delete; the serializer reports null; no key is ever stored |

**Migration ordering warning.** V3 adds no migration. `0008` is now V4's `0008_talking_videos` (journal `when`
1796810000000, section 15). A later migration takes the next free number with a `when` above 1796810000000: the
drizzle migrator applies an entry only when its `when` is newer than the newest applied one, so it would be silently
skipped otherwise (the `0006_loras` trap above).

**Rollout (no on/off switch).** V3 options are live as soon as V3 web code serves the shared DB, so the order is
**worker first, then web** (a V3 worker renders V2 rows exactly as before, except that `engine` reads `kenburns@2`).
Residual hole, not closable without a migration (a new job type would need the `jobs_type_check` CHECK changed): with
no video worker online the capabilities are the default set, so a V3 job is queued; if a PRE-V3 worker (an old live
checkout, a V2 or V4 worktree cut before V3) starts later, it claims it and renders the mapped legacy motion WITHOUT
the end frame, reporting success; its `videos.engine` reads `kenburns@1`, which is how to spot it. A job queued under
full capabilities but claimed by a narrower V3 worker fails `unsupported_setting` (correct, just a failure). Rule:
after V3 web is merged, never start a pre-V3 worker against that DB; any later branch must merge V3's worker changes
before its worker claims `generate_video`. Runbook: [runbooks/local-worker-ops.md](runbooks/local-worker-ops.md).

**Costs.** An end-frame render decodes two 2x PNGs and makes one x264 pass (~1-2 s on the laptop). `run_ffmpeg`'s
120 s cap, the 600 s deadline and the per-user caps are unchanged. A real engine that costs more per end-frame video
must add weighting or a budget check before it ships.

renumber loras (done: it is `0009_loras`, see section 3 "Migration order") to the next free number (0008 is taken by `0008_talking_videos`, section 15) with a `when` after the
newest applied one and idempotent SQL (`CREATE TABLE IF NOT EXISTS`, constraints inside `DO $$ ... IF NOT EXISTS ...`),
because dev already has the table, or mark it applied by hand. `apps/web/src/db/migrations-journal.test.ts` guards the
order.

## 15. Talking video (V4: a still image speaks a script)

**Kind, not a new table.** A talking video is a `videos` row with `kind = 'talking'`; V2 rows are `animate`. So the
list, detail, player, delete, download, cancel, caps, sweeper and account erasure cover talking videos with no new
path; the type checks became `IN ('generate_video','generate_talking')` (web: cancel, lazy expiry, queue position,
character delete; worker: `_reset_subject`, `release`, `stuck_videos`). The script is stored in `prompt` (the CHECK
is per kind since 0012: animate 1-500 code points, talking 1-2500), motion is `'auto'`, and the new columns are
`voice` (a format check only; the catalogue is `src/lib/voices.ts` = `clipcart_core.talking.voices`),
`audio_duration_ms` (1-180 000) and `tts_engine` (`engine` keeps the animator). `duration_s` is per kind: animate
1-10 s, talking 1-180 s (an estimate, code points / 14, until the worker records the audio length rounded up). `videos_kind_fields_check` keeps animate rows free of talking fields.
No new storage key: the wav is not stored (the mp4 carries the audio and the script can be spoken again), so the
three V2 keys and the sweeper are unchanged.

**API.** `POST /api/v1/videos/talking` {source, script, voice, aspect?, seed?}. Kill switches GENERATION, VIDEO and
`TALKING_ENABLED` (unset = off, 503 `TALKING_DISABLED`). The create steps are shared with animate in
`server/queue-video.ts`: one Idempotency-Key space (a replay returns the original video of either kind) and shared
caps (2 active, 10 per UTC day across both kinds). Script rules, the same in the form, the API and the worker (one
corpus, `src/lib/__fixtures__/script-cases.json`, read by vitest and pytest): 1-2500 code points (about 3 minutes
of speech), no C0 (except
newline and tab), DEL, C1, lone surrogates or bidi controls, not whitespace only, at least one letter or digit, and
English only for now ("English only for now with this voice": a letter or digit outside U+0000-024F and
U+1E00-1EFF is refused). Markup is data and is never interpreted.

**Plug-ins** (`clipcart_core.talking`): `TtsEngine.speak(text, voice, settings, out_path, ctx) -> AudioFile` and
`TalkingEngine.animate_talking(image, wav, settings, out_path, ctx) -> VideoFile`, with lazy registries:
- TTS (`CLIPCART_TTS_ENGINE` / `--tts-engine`): `tones` (the default; a deterministic tone per word, CPU, tests and
  CI), `sapi` (the Windows desktop voices through a comtypes child process with SVSFIsNotXML; DEV/TEST ONLY, never a
  default, because it needs the owner's laptop), `kokoro_modal` (Kokoro-82M on Modal; opt-in, needs
  `CLIPCART_REAL_MODELS=1`; the cloud-first work makes it the production voice).
- Talking (`CLIPCART_TALKING_ENGINE` / `--talking-engine`): `audiopulse` (the default; ffmpeg only: a slow zoom, a
  waveform strip that moves with the voice, AAC mono 48 kHz, 25 fps), `ditto_modal` (Ditto on Modal; opt-in, as above).

The engine contract: `text` is plain text (every markup, phoneme and filename mode is off); argv holds only numbers,
enum strings and tmp paths; the script never reaches argv or logs. The worker checks every wav (`check_wav`: size
before parsing, a 0-frame wav is NO_SPEECH, over 180 s is SCRIPT_TOO_LONG), every mp4 (the V2 rules plus an AAC mono
48 kHz track within 0.1 s of the video), and re-checks the script. NO_SPEECH, SCRIPT_TOO_LONG, VOICE_UNAVAILABLE and
an invalid script are final; a TTS timeout or an unavailable engine is retried.

**Worker.** `generate_talking` is in the default types. Both engines are checked before the GPU rule; with the
default types a failed check drops only `generate_talking` (`talking_disabled`), an explicit `--types
generate_talking` exits 3. The CPU placeholders need no GPU, so a talking-only worker imports no torch and takes no
GPU lock. Cleanup ownership is the V2 video table in section 13 (both video job types).

**Migration note.** `0008_talking_videos` has the hand-set journal `when` 1796810000000 (after 0007 and after V3's
reserved slot; V3 added no migration, so this is 0008 with `prevId` = 0007's snapshot). Apply it **before** any V4
web build or V4 worker uses the DB: V4 reads `kind`/`voice` on every video, and a V4 video worker refuses to start
without them (`schema_too_old`, exit 3). A branch that adds a migration before it needs a `when` above 1796810000000,
otherwise a DB that ran this one skips it silently. The next free number is 0009.

**Up to 3 minutes (0012).** `0012_talking_3min` widens three CHECKs (talking prompt 1-2500, talking `duration_s`
1-180, `audio_duration_ms` 1-180 000); animate rows keep 1-500 and 1-10. Its `when` (1796870000000) sorts after
0011's. The time limits that follow from 180 s of speech: a talking job's deadline is 1080 s (a video's stays 600 s)
and the media pool's `MEDIA_JOB_MAX_S` was 1200 s then (it is now set by the story script, section 17); on `clipcart-real-models` Kokoro's timeout is 300 s and Ditto's
900 s (measured about 3.2x the audio length on a warm L4, so 180 s is about 580 s), with `REMOTE_CAP_S` 450 s and
1260 s (startup + timeout + slack). Ditto writes a progress note every 15 s while it renders, so the job's heartbeat
never waits on one long call. Both encoders cap the bitrate (audiopulse 2 Mb/s, Ditto 1.8 Mb/s), so a 180 s clip
stays under the 50 MiB mp4 limit. The web's default Ditto reserve is $0.46.

## 16. Long story (up to 36 scenes, about 3 minutes)

Decisions locked for the long story (migration `0020_long_story`, journal `when` 1796950000000):
- **Shape.** 2-36 scenes of 5 s each, grouped in sequences (a blank line in the story text starts one; an `@ place`
  first line names where it happens). Length = `ceil(n x 5 - (n - 1) x 0.5)` s, 2-180. Voiceover up to 2500 characters.
- **Two screens on /story.** Write (text, style, outfit, aspect, voiceover), then Storyboard + Make: one keyframe per
  scene from `POST /api/v1/packs/storyboard` (one seed per sequence, keyframes 20 s apart in `run_after`), re-roll or
  pick an own image per card, and a join per seam: cut, dissolve (0.5 s) or continue (one take; only inside a sequence).
- **Prompt rule (web and worker).** `[scene line or motion, place, outfit, style]`, blanks dropped, joined with ", ".
- **Coherency.** The worker writes `videos.coherency` (camelCase, `v` 1, `score` 0-100 at the end, per-scene status
  ok / weak / fallback); the web shows the score (80+ Good, 60-79 Fair, under 60 Poor) and the weak / fallback counts.
- **Cost and retries.** One pricing helper (`storyReserveUsdOf`) for the new story's reserve and the in-flight sum;
  story jobs get 2 attempts. The media pool's job limit (`MEDIA_JOB_MAX_S`) covers 36 scenes; story scripts (section 17)
  raised it again.

## 17. Story scripts (a pasted story -> one lip-synced video of up to 12 minutes)

Decisions for script videos (migration `0021_script_videos`; `videos.kind = 'script'`, job type `generate_story`):
- **Shape.** The web parses the story (character names, descriptions, dialogue, action lines, `@ place` lines), casts a
  voice per character, plans one scene per line (dialogue chunks of at most 280 characters) and one camera setup
  (keyframe) per shot, at most 36. It stores ids only: `videos.scenes` (line, kind, speaker, text, place, shot, setup,
  cast) and `videos.settings.script` (aspect, style, places, narrator, cast with a picture each, setups, plannedCut).
  The row has no `character_id`; its keys live under `u/{user}/vid/{video}/` (`parts/` holds the rendered scenes).
- **Length.** A scene lasts `max(5, 0.35 + speech + 0.45 + 2 x 0.25)` s; the web estimates the speech at 14 characters
  a second, the worker measures it. A story longer than 720 s is cut at the scene that would pass it, with no warning
  (the coherency report says where: `cut {line, lines}`; the worker counts the frames the joins really keep, so the
  final video never passes 720 s). Largest mp4: 200 MiB.
- **Worker** (`clipcart_local.script_job`, `clipcart_core.video.script`). Keyframes come from the GPU pool
  (pack `video:scenes`); voices are spoken between the picture polls (one TTS call per scene, the voice engine fails
  the job before any clip is paid for). Scenes render 3 at a time at 25 fps as LTX segments of at most 161 frames
  (a later segment starts on the previous one's last frame), checked against the keyframe's face (new seed on drift,
  Ken Burns when out of tries, time or engine), then the on-screen speaker's lips are synced (a failure keeps the plain
  clip). Each finished scene is stored as a part, so a retry resumes from it. The story joins (cut inside a place,
  dissolve between places, colour matched per place) and one 48 kHz voice track make the final video.
- **Threads.** Only the main thread touches the DB and the lock (a touch at least every 60 s); a lost lock stops every
  scene. A full Modal (`modal_limit`) or a call that timed out in the queue waits 15 / 30 / 60 / 120 s and tries again;
  after the last wait only that scene falls back to Ken Burns (the engine is not marked down). A final failure deletes
  everything under `parts/`, and a stopped scene stores no part.
- **Coherency.** `{kind: "script", v, pictures, voices, scenes [{index, ok, fallback, lipsync, segments, face, status,
  tries}], score, identity, weak, cut}`; identity = each cast member's portrait vs every face in their scenes.
- **Job limit.** The script deadline is `script_policy.script_deadline_s(n)` (about 5 h at 160 scenes); the media
  pool's `MEDIA_JOB_MAX_S` is at least `script_policy.max_script_job_s()` (18220 s; Modal timeout 19180 s). The media
  pool runs 3 containers with 8 GiB; the worst budget overshoot is now about $6.10 (3 media containers x a 5 h
  script video + 3 parallel worst remote calls).
