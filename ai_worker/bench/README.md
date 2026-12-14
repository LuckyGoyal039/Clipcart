# ClipCart test bench (`clipcart-bench`, M5)

Measures each face method on the same people, prompts and seeds, with confidence intervals that
include the variation between people and between prompts. It calls the same `run_job` the workers
call. Plan: `docs/02-system-design.md` section 11.

## Environments

| What | Venv | Command prefix |
|---|---|---|
| tests, report, status, calibrate (from a saved pool) | workspace | `cd ai_worker; uv run --frozen --offline` |
| anything that loads SDXL (run, resume, subjects pilot/build/dev, calibrate --make) | local GPU | `cd ai_worker; uv run --project local_gpu` |
| sync, publish (psycopg, boto3) | local GPU | same |

GPU commands take `%LOCALAPPDATA%\clipcart\gpu.lock` and need 3.5 GiB of free VRAM (the pipeline
peaks near 3 GiB; Windows keeps about 0.5 GiB of the 6 GB): **stop the local worker first**. A held
lock or too little VRAM is a clean refusal (exit 2, "stop the local worker first"). Bench outputs live in `%LOCALAPPDATA%\clipcart\bench` (override: `CLIPCART_BENCH_HOME`),
bench models in `<models>\bench` with their own `READY.json` (core's manifest is never touched).
Secrets come from `CLIPCART_ENV_FILE` and are never printed.

## Modes

| Mode | Subjects x prompts x seeds x methods | Settings | Images | Published |
|---|---|---|---|---|
| smoke | 1 x 2 (closeup, profile) x 1 x 2 | 768 px, 8 steps | 4 | never |
| quick | 4 x 8 (first per category) x 2 x 2 | 768 px, 16 steps, "draft settings" | 128 | yes |
| full | all x 24 x 4 x methods | 1024 px, 30 steps | 1 152+ | yes (Modal, later) |

Quick and full refuse: a dirty git tree, no `calibration/cal-v1.json`, missing CLIP/SFace models,
or a method the installed core cannot run (both `prompt_only` and `instantid` run on the current core; `lora` is not built yet). Smoke allows a dirty
tree, uses a flagged provisional tau without a calibration, and skips an unavailable method with a note.

```
clipcart-bench run --mode smoke --name smoke-1 [--dev-subject]
clipcart-bench run --mode quick --name quick-2026-12-20 --max-minutes 150
clipcart-bench resume quick-2026-12-20            # after Ctrl-C, a guard, a crash or exit 75
clipcart-bench status|report quick-2026-12-20
clipcart-bench sync quick-2026-12-20              # Neon (one transaction, replaces the run's rows) + storage
clipcart-bench subjects withdraw --code S101      # consent withdrawn: then sync each run again
clipcart-bench publish quick-2026-12-20 --stage   # thumbs -> apps/web/public/bench/<slug>/, then commit + deploy
clipcart-bench publish quick-2026-12-20 --go-live
```

Guards (`--max-images`, `--max-cost` default $1, `--max-minutes`) stop between cells; three failures
in a row stop the run; an out-of-memory error is retried once; a watchdog exits 75 after 600 s
without progress. A stop leaves the run `paused`, exit code 3, and prints the resume command.
Resume refuses a changed config (commit, prompt set, subjects, calibration, models, settings).

## Real smoke run (short, laptop GPU)

```
# stop the local worker first
cd ai_worker
set UV_LINK_MODE=copy
set UV_PROJECT_ENVIRONMENT=%LOCALAPPDATA%\clipcart\venv-gpu-c
set CLIPCART_ENV_FILE=<path to .env.local>
uv run --frozen --project local_gpu clipcart-bench subjects dev            # 13 InstantID photos, 768 px, 8 steps
uv run --frozen --project local_gpu clipcart-bench run --mode smoke --name smoke-gpu-1 --dev-subject
```

The dev subject (S90) is smoke-only: InstantID-made photos copy the reference pose and favour
InstantID, so it is `local`, never synced and never published; its gates are recorded, not enforced.
Optional first: `clipcart-bench fetch-models` (CLIP + SFace, about 0.65 GB) fills the CLIP and SFace columns.

## Full build (owner runbook)

Times are for the RTX 4050 laptop (6 GB, group offload): about 40 s per 768 px, 16-step render.
The subject/calibration maker uses the engine's offload modes (`--offload`, default `group`). Do not
use `model` on 6 GB: the whole UNet + IP-Adapter goes on the GPU, about 1 GiB spills into shared
memory and each render takes about 280 s (measured 2026-12-09: 1 400 s per calibration identity).

1. `fetch-models --with-maker` (about 4 GB).
2. `calibrate --make` (recipe `siblings`: 32 identities x 5 renders, about 1.8 h; one pre-declared
   top-up of 16 identities, about 0.9 h more; stops if the gate still fails). Resumable: rerun the
   same command after a crash and it continues from the last finished identity.
3. `subjects pilot` (2 identities, about 22 min). Pass: `subjects build --candidates 4`. Fail: `subjects pilot --scale 0.75` once; a second failure means consented subjects only (F1).
4. Fewer than 4 pass after the batch: `subjects build --start 6 --candidates <n> --stage replacement` (the command prints the pre-declared next step).
5. `subjects review` (contact sheet), then `subjects freeze --reviewed`, commit `subjects/`.
6. Smoke, then quick, then report, sync, publish.

## Calibration recipe (changed 2026-12-08: sheets -> IP-Adapter siblings)

tau comes from 32 calibration identities (C000..C031, + C032..C047 in the top-up) that are never
benchmarked. Each identity is now made **the same way as a bench subject** (`subjects pilot`/`build`):
one plain SDXL seed face at 768 px from the identity's descriptor, then **4 separate IP-Adapter
Plus-Face sibling photos** of that person (scale 0.6, 768 px, 16 steps, one diffusion pass each with
its own seed and prompt: frontal, three-quarter left, three-quarter right, looking up). The seed face
is never one of the 4 photos. That is 5 renders per identity, about 200 s on the RTX 4050, so about
1.8 h for 32 and about 0.9 h for the top-up.

**Why it changed.** The first recipe asked plain SDXL for a 2x2 "character reference sheet" (1024 px,
cut into 4 tiles). On the first real run (RTX 4050, 2026-12-08) SDXL drew grids of about 20 tiny
faces (`multiple_faces` on every tile) or grey 3D busts instead of 4 photos of one person: **1 of 11
sheets was usable**, at about 220-340 s per sheet. At that rate 32 usable identities were out of
reach. The sibling path is already proven in `subjects pilot`/`build`.

Everything after the 4 photos is unchanged: every photo needs a usable face and `decide` must accept
all 4 as one person; gallery = unit mean of 3 hash-chosen photos; impostor = every photo of i != j
against gallery_j (4 x 32 x 31 = 3 968 scores); genuine = the 4th photo (32 scores, still an
optimistic TAR ceiling: separate renders, but one shared seed face); tau = 0.99 impostor quantile
(FAR 1 %); CIs by identity bootstrap; gate >= 24 identities, >= 2 000 impostors, tau CI width
<= 0.08; one pre-declared top-up of 16; never refit on bench results.

- Calibration seeds have their own namespace (`8_500_000 + 1000 * i`, siblings `+ 10 + 10 * slot`),
  disjoint from bench subjects (`7_0xx_xxx`), the old sheets (`8_000_0xx`) and the dev subject
  (`9_000_0xx`); codes are `C###`, never `S##`.
- The pool is saved after every identity (`<bench home>/calibration/cal-v1-siblings-pool.npz`), so a
  crash loses at most one identity. A crash during the top-up finishes all 16 on resume.
- Every refused identity is logged with its reason (seed face has no single clear face, which photo
  has no usable face and why, or how many photos `decide` accepts and its reject reasons), both on
  stderr and in `cal-v1.json` under `pool.refused`.
- `calibrate --make-sheets` still works (old name of `--make`) and now makes sibling sets. The old
  recipe is `calibrate --make --recipe sheet` (own pool file `cal-v1-pool.npz`); a pool made with
  one recipe or IP-Adapter scale is never resumed with another.
- `calibrate` without `--make` recomputes `cal-v1.json` from the saved pool (workspace venv, no GPU).

## How the open review worries are handled

**(a) Identity drift in synthetic subjects.** Every photo is compared with the leave-one-out mean of
the other photos, under ArcFace AND SFace; below tau under either means it drifted. It is replaced
by a new render (new seed, same slot) up to 2 times, then dropped (`subjects.build_candidate`, logged
in the manifest under `gates.drift`). G1 (>= 12 accepted, <= 1 `different_person`) and G2 (>= 80 % of
train photos match the holdout centroid at tau) gate what is left. Using two different face nets
keeps the filter from selecting for one scorer's quirks.

**(b) Holdouts that share the reference's render.** Each photo is its own diffusion pass with its
own seed and prompt (`subject_maker`), and the seed face is never a photo. Gate H checks every
holdout against the reference: different sha256, different render id, pixel correlation < 0.95,
embedding cosine < 0.97. G3 (reference vs holdout centroid <= 0.85) and G4 (one holdout >= 12 deg
away in pose) exclude subjects where copying would pay. Scoring is always against the holdout
centroid, never the conditioning reference (which is kept only as `arcfaceRef`, the copy diagnostic
`refGap`). Pose copy is reported per method (`poseCopyRate`, on profile prompts too), a method whose
copy rate beats prompt_only's by > 0.30 is flagged `copiesReference`, and the pass rate over
non-copied images is shown next to the plain one, with a flag when the ranking flips.

**(c) Fewer than 4 subjects pass.** Pre-declared policy (`subjects.next_build_step`): pilot retry
once at scale 0.75, then one replacement round of new identities with the same recipe (2 per
missing subject, at most 12 built), then F2 (1-3 synthetic + consented, pools reported separately)
or F1 (consented only). Publishing needs >= 3 public subjects; fewer means the bench still runs
locally and the page keeps "No published run yet". CIs are never shown with < 3 subjects.

**(d) Small calibration set.** The calibration output states every count (identities, impostor and
genuine scores, tail points above tau) and three CIs from a bootstrap that resamples IDENTITIES
(not pairs): tau, the observed FAR at tau and the TAR ceiling (labelled optimistic, genuine photos
share the gallery's seed face). The gate needs >= 24 identities, >= 2 000 impostors and a tau CI no wider than 0.08.
Transfer to bench photos and generated outputs is measured (`subjectFar`, `floorFar`); above 3 %
the summary sets `threshold.warning`.

**(e) CIs that ignore between-subject variation.** `stats.crossed_bootstrap` resamples whole
subjects and whole prompts in every replicate and keeps all cells of their product; methods share
each draw, so the instantid - prompt_only difference is paired. A test runs 200 random-effects
datasets: this bootstrap covers the true mean about 93 % of the time, resampling single images about
48 %. Fewer than 8 subjects sets `ciWarning: few_subjects`; fewer than 3 gives no CIs.

## Consented people

`subjects add --code S101 --dir <photos> --consent <signed record.json>` reads the scope from the
signed record. The bench keeps the photos (outside the repo and OneDrive), the photo hashes, and a
consent stub `{subjectCode, scope, date, sha256}`; the signed statement itself is never stored.
Every sync and publish re-checks today's scope from the manifest and the stub and can only narrow
it: a withdrawn (`subjects withdraw`), missing or edited stub means `local`, and the next sync
deletes that person's rows and uploaded images. Every public number (including
`threshold.subjectFar` and `threshold.warning`) is computed from public subjects only.

## Tests

`uv run --frozen --offline pytest bench/tests` (fakes only, no weights, no network). Opt-in:
`-m neon` (sync twice into a throwaway schema of the dev DB, then drop it), `-m localmodels` (SFace
on the committed fixtures), `-m benchgpu` (the real smoke; GPU venv; stop the worker).
