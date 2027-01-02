"""Every name and number of the cloud worker (Modal app `clipcart-worker`). Stdlib only.

This module is imported by the light Modal containers (wake, sweep), so it must not import
clipcart_core, clipcart_worker.config or anything outside the standard library. T1 checks the relations
between the timings.

Stages are Modal ENVIRONMENTS: `dev` (development, the dev database) and `main` (production). The app, the
Secret and the state Dict have the same names in both; only the Secret's values differ. The weights Volume
lives once, in `main`, and both environments mount it read-only from there.

Pools: one Modal function per kind of work, each with its own lock prefix (jobs.locked_by) and ledger kind:
- gpu      `run_gpu`      L4  -> generate
- analyze  `run_analyze`  CPU -> analyze_photos and face_compare (the Face match game: two photos, one ArcFace score,
                                    with the same face models; its ledger rows are analyze_photos rows)
- media    `run_media`    CPU + ffmpeg -> generate_video (Ken Burns locally; ltx_modal calls the real-models app)
                                      and generate_talking (tones/audiopulse locally; kokoro_modal and
                                      ditto_modal call the real-models app). SAPI never runs on Modal.
                                      Also generate_story (long story: up to 36 checked 5 s clips, Ken Burns
                                      fallbacks, an optional voiceover, one ffmpeg join; its rows are
                                      generate_video), and the same job type for a story video (videos.kind
                                      "script": up to 160 scenes / 12 minutes, SCENE_PARALLEL scenes at once,
                                      each LTX + LatentSync lip-sync on the real-models app). Up to
                                      MEDIA_MAX_CONTAINERS containers, so one long story never holds every other
                                      video back.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Final

# ------------------------------------------------------------------ names
APP_NAME: Final[str] = "clipcart-worker"
VOLUME_NAME: Final[str] = "clipcart-weights"
WEIGHTS_MOUNT: Final[str] = "/weights"
SECRET_NAME: Final[str] = "clipcart"  # one per Modal environment (dev / main), same keys, different values
ENVIRONMENTS: Final[tuple[str, ...]] = ("dev", "main")  # main = production
PROD_ENVIRONMENT: Final[str] = "main"
WEIGHTS_ENVIRONMENT: Final[str] = "main"  # the Volume is stored once and mounted from here by both stages
STAGE_OF_ENV: Final[dict[str, str]] = {"dev": "dev", "main": "prod"}  # Secret key CLIPCART_ENV
STATE_DICT: Final[str] = "clipcart-worker-state"
WAKE_LABEL: Final[str] = "clipcart-wake"
WORKER_PREFIX: Final[str] = "modal:"  # jobs.locked_by of every Modal attempt starts with this
LEDGER_KIND: Final[str] = "generate"  # usage_events.kind of every row the cloud worker writes
PIPELINE: Final[str] = "modal"  # jobs.result.pipeline on terminal states
GPU: Final[str] = "L4"  # the bench ran SDXL + InstantID + ControlNet in fp16 on it without offload

# ------------------------------------------------------------------ GPU container (run_worker)
CPU_REQUEST: Final[float] = 2.0
CPU_LIMIT: Final[float] = 4.0
MEMORY_MIB: Final[int] = 16384
CONTAINER_ENV: Final[dict[str, str]] = {
    "HF_HUB_OFFLINE": "1",
    "TRANSFORMERS_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
}

# ------------------------------------------------------------------ worker timing (seconds)
# One job makes up to MAX_IMAGES images (numImages 1-4), one run_job call each, with the soft deadline per image.
# PgRepo.save_image refreshes jobs.locked_at after every image, so a healthy job never goes longer than
# HEARTBEAT_GAP_MAX_S without a heartbeat, while the whole job may take JOB_MAX_S.
MAX_IMAGES: Final[int] = 4  # = generations.num_images CHECK upper bound (T1 parses it from the schema)
SOFT_DEADLINE_S: Final[int] = 270  # per image, inside run_job
IMAGE_MAX_S: Final[int] = 300  # one image: soft deadline + upload + thumbnail + save_image
JOB_SETUP_S: Final[int] = 60  # claim, generation + reference photo download, finish transaction
JOB_MAX_S: Final[int] = JOB_SETUP_S + MAX_IMAGES * IMAGE_MAX_S  # 1260: a 4-image job end to end
HEARTBEAT_GAP_MAX_S: Final[int] = JOB_SETUP_S + IMAGE_MAX_S  # 360: claim -> first save, or save -> next save
DRAIN_STOP_S: Final[int] = 1200  # no new claim after this many seconds of one call
RUN_WORKER_TIMEOUT_S: Final[int] = DRAIN_STOP_S + JOB_MAX_S + 60  # 2520: a 4-image job claimed at DRAIN_STOP_S ends
RUN_WORKER_MAX_CONTAINERS: Final[int] = 1  # never two GPU containers; extra wakes queue as inputs
SCALEDOWN_WINDOW_S: Final[int] = 60
RETRIES: Final[int] = 0
STALE_AFTER_S: Final[int] = 900  # a `modal:` job with no heartbeat for this long is dead (> HEARTBEAT_GAP_MAX_S)
LINGER_S: Final[int] = 130  # wait for a retry due within this window (>= the 120 s max backoff)

# ------------------------------------------------------------------ analyze pool (run_analyze, CPU only)
ANALYZE_PREFIX: Final[str] = "modal-cpu:"  # never matched by LIKE 'modal:%' (the 6th character differs)
ANALYZE_LEDGER_KIND: Final[str] = "analyze_photos"
CPU_LABEL: Final[str] = "cpu"  # usage_events.gpu_type of a CPU-only container (the column is NOT NULL)
ANALYZE_CPU: Final[float] = 2.0
ANALYZE_MEMORY_MIB: Final[int] = 4096
ANALYZE_JOB_MAX_S: Final[int] = 300  # clipcart_local.analyze: 240 s soft deadline, then a follow-up job
ANALYZE_DRAIN_STOP_S: Final[int] = 600
ANALYZE_TIMEOUT_S: Final[int] = ANALYZE_DRAIN_STOP_S + ANALYZE_JOB_MAX_S + 60  # 960
ANALYZE_SCALEDOWN_S: Final[int] = 30
ANALYZE_LINGER_S: Final[int] = LINGER_S


# ------------------------------------------------------------------ media pool (run_media, CPU + ffmpeg)
MEDIA_PREFIX: Final[str] = "modal-media:"
MEDIA_LEDGER_KIND: Final[str] = "generate_video"  # needs migration 0010 (usage_events.kind widened)
TALKING_LEDGER_KIND: Final[str] = "generate_talking"  # a talking job's own rows (0010 allows it too)
MEDIA_CPU: Final[float] = 2.0
MEDIA_MEMORY_MIB: Final[int] = 8192  # a story video holds 3 scenes' frames + the 720 s timeline wav at once
# One video or talking job: the worker's 1080 s talking deadline (600 s for a video) + source, probe, poster,
# upload. The drain's claim reserve (costs.media_reserve_usd) is sized on this.
MEDIA_CLIP_JOB_S: Final[int] = 1200
# A 36-scene story with a voiceover (clipcart_local.story_policy: 36 x 150 s scenes + 450 s voice + 660 s join
# = 6510 s, then 120 s of poster and upload).
STORY_JOB_MAX_S: Final[int] = 6630
# A 160-scene story video (videos.kind "script", 12 minutes): clipcart_local.script_policy.max_script_job_s()
# (2400 s keyframe wait + 1020 s voices + 54 rounds of SCENE_PARALLEL scenes x 240 s + 1720 s join = 18100 s, then
# 120 s of poster and upload). T1 checks it is equal.
SCRIPT_JOB_MAX_S: Final[int] = 18220
# The longest media job sizes the Modal timeout. T1 checks the relation.
MEDIA_JOB_MAX_S: Final[int] = max(STORY_JOB_MAX_S, SCRIPT_JOB_MAX_S)
MEDIA_DRAIN_STOP_S: Final[int] = 900
MEDIA_TIMEOUT_S: Final[int] = MEDIA_DRAIN_STOP_S + MEDIA_JOB_MAX_S + 60  # 19180 (Modal allows 24 h)
MEDIA_SCALEDOWN_S: Final[int] = 30
# Three media containers (each runs one job at a time): two story videos can render at full width (3 scenes each
# on LtxVideo / LipSync, which run up to 6 containers on the real-models app) while a third container still takes
# animate, talking and old stories. A third story video's calls may hit modal_limit and back off.
MEDIA_MAX_CONTAINERS: Final[int] = 3
# A real-model engine (ltx_modal, kokoro_modal, ditto_modal) runs on the `clipcart-real-models` app of the same
# environment. Its container time is charged to the job as its own ledger row at that container's price (the
# shapes in ai_worker/real_models/rm_app.py), plus the scaledown tail once per warm stretch (drain.MeteredEngine:
# a call that starts inside the previous call's tail is charged the idle gap instead, as Modal bills it; calls
# that overlap (a story video's parallel scenes run in separate containers) each pay the full tail).
# latentsync_modal is the story video's lip-sync; it is never set on its own: it follows CLIPCART_VIDEO_ENGINE
# (clipcart_core.lipsync.registry.engine_for_video_engine: ltx_modal -> latentsync_modal, else none).
# "gpu" is the priced GPU (None = CPU only); "label" is usage_events.gpu_type;
# cap_s = the engine module's REMOTE_CAP_S: the longest one remote call can take (startup + timeout + slack).
REMOTE_ENGINES: Final[dict[str, dict[str, float | str | None]]] = {
    "ltx_modal": {"gpu": "L4", "label": "L4", "cpu": 4.0, "memory_mib": 32768, "tail_s": 60, "cap_s": 780},
    # LTX 13B (a story video's model ltx_13b; loaded next to ltx_modal, never configured on its own)
    "ltx13_modal": {"gpu": "L40S", "label": "L40S", "cpu": 4.0, "memory_mib": 65536, "tail_s": 60, "cap_s": 1080},
    "ltx25_modal": {"gpu": "H100", "label": "H100", "cpu": 4.0, "memory_mib": 131072, "tail_s": 60, "cap_s": 1680},
    "kokoro_modal": {"gpu": None, "label": "cpu", "cpu": 2.0, "memory_mib": 2048, "tail_s": 30, "cap_s": 450},
    "ditto_modal": {"gpu": "L4", "label": "L4", "cpu": 4.0, "memory_mib": 16384, "tail_s": 60, "cap_s": 1260},
    "latentsync_modal": {"gpu": "L4", "label": "L4", "cpu": 4.0, "memory_mib": 16384, "tail_s": 60, "cap_s": 960},
}
VIDEO_ENGINE_DEFAULT: Final[str] = "kenburns"
# Talking (V4): the Secret's CLIPCART_TTS_ENGINE / CLIPCART_TALKING_ENGINE pick one of these. Only engines that run
# inside a Linux container are allowed: SAPI (Windows desktop voices) is never used on Modal.
TTS_ENGINE_DEFAULT: Final[str] = "tones"
TALKING_ENGINE_DEFAULT: Final[str] = "audiopulse"
CLOUD_TTS_ENGINES: Final[tuple[str, ...]] = ("tones", "kokoro_modal")
CLOUD_TALKING_ENGINES: Final[tuple[str, ...]] = ("audiopulse", "ditto_modal")
REAL_MODELS_APP: Final[str] = "clipcart-real-models"


@dataclass(frozen=True)
class Pool:
    """One kind of cloud work: which job types it claims, its lock prefix, ledger kind and price inputs."""

    name: str
    function: str  # the Modal function that drains it
    types: tuple[str, ...]
    prefix: str  # jobs.locked_by starts with this (stale reset, requeue)
    ledger_kind: str  # usage_events.kind
    gpu: str | None  # Modal GPU type (pricing), None = CPU only
    label: str  # usage_events.gpu_type, jobs.result.gpuType
    cpu_request: float
    cpu_limit: float
    memory_mib: int
    scaledown_s: int
    drain_stop_s: int
    timeout_s: int
    job_max_s: int
    linger_s: int
    # (job type, usage_events.kind) pairs whose rows differ from ledger_kind (the media pool's talking jobs)
    type_ledger_kinds: tuple[tuple[str, str], ...] = ()
    max_containers: int = RUN_WORKER_MAX_CONTAINERS  # the Modal function's max_containers (budget overshoot math)

    def ledger_kind_of(self, job_type: str | None) -> str:
        """usage_events.kind of an attempt row for a job of this type (overhead rows use ledger_kind)."""
        return dict(self.type_ledger_kinds).get(str(job_type or ""), self.ledger_kind)


GPU_POOL: Final[Pool] = Pool(
    name="gpu", function="run_gpu", types=("generate",), prefix=WORKER_PREFIX, ledger_kind=LEDGER_KIND, gpu=GPU,
    label=GPU, cpu_request=CPU_REQUEST, cpu_limit=CPU_LIMIT, memory_mib=MEMORY_MIB, scaledown_s=SCALEDOWN_WINDOW_S,
    drain_stop_s=DRAIN_STOP_S, timeout_s=RUN_WORKER_TIMEOUT_S, job_max_s=JOB_MAX_S, linger_s=LINGER_S,
)
ANALYZE_POOL: Final[Pool] = Pool(
    name="analyze", function="run_analyze", types=("analyze_photos", "face_compare"), prefix=ANALYZE_PREFIX,
    ledger_kind=ANALYZE_LEDGER_KIND, gpu=None, label=CPU_LABEL, cpu_request=ANALYZE_CPU, cpu_limit=ANALYZE_CPU,
    memory_mib=ANALYZE_MEMORY_MIB, scaledown_s=ANALYZE_SCALEDOWN_S, drain_stop_s=ANALYZE_DRAIN_STOP_S,
    timeout_s=ANALYZE_TIMEOUT_S, job_max_s=ANALYZE_JOB_MAX_S, linger_s=ANALYZE_LINGER_S,
)
MEDIA_POOL: Final[Pool] = Pool(
    name="media", function="run_media", types=("generate_video", "generate_talking", "generate_story"),
    prefix=MEDIA_PREFIX,
    ledger_kind=MEDIA_LEDGER_KIND, gpu=None, label=CPU_LABEL, cpu_request=MEDIA_CPU, cpu_limit=MEDIA_CPU,
    memory_mib=MEDIA_MEMORY_MIB, scaledown_s=MEDIA_SCALEDOWN_S, drain_stop_s=MEDIA_DRAIN_STOP_S,
    timeout_s=MEDIA_TIMEOUT_S, job_max_s=MEDIA_JOB_MAX_S, linger_s=LINGER_S,
    type_ledger_kinds=(("generate_talking", TALKING_LEDGER_KIND),), max_containers=MEDIA_MAX_CONTAINERS,
)
POOLS: Final[tuple[Pool, ...]] = (GPU_POOL, ANALYZE_POOL, MEDIA_POOL)

# ------------------------------------------------------------------ sweep and wake
SWEEP_PERIOD_MIN: Final[int] = 30  # the safety net; the web wakes the pools after every enqueue
SWEEP_PERIOD_MIN_BY_ENV: Final[dict[str, int]] = {"main": 30, "dev": 120}  # dev: fewer Neon wake-ups
FETCH_CPU: Final[float] = 2.0
FETCH_MEMORY_MIB: Final[int] = 4096
FETCH_TIMEOUT_S: Final[int] = 1800
QUEUE_TIMEOUT_MIN: Final[int] = 30  # a job still waiting this long past run_after is failed (TIMEOUT)
# "Try it free" guests (apps/web src/server/guests.ts) not linked to an account this long are deleted by the sweep.
GUEST_TTL_HOURS: Final[int] = 24
GUEST_DELETE_BATCH: Final[int] = 200  # per sweep run; the rest go on the next run
SWEEP_TIMEOUT_S: Final[int] = 120
WAKE_TIMEOUT_S: Final[int] = 30
WAKE_MAX_INPUTS: Final[int] = 8
WAKE_MAX_BODY_BYTES: Final[int] = 4096
FAIL_OPEN_EVERY_S: Final[int] = 300  # a DB error spawns each pool at most once per this many seconds
DB_CONNECT_TIMEOUT_S: Final[int] = 5
LIGHT_CPU: Final[float] = 0.25
LIGHT_MEMORY_MIB: Final[int] = 256

# ------------------------------------------------------------------ breaker and cost
BREAKER_S: Final[int] = 900  # after a load failure
BREAKER_WEIGHTS_S: Final[int] = 21600  # after weights_missing (needs a human)
BOOT_OVERHEAD_S: Final[int] = 15  # charged once per container (image pull, Python start)
REFERENCE_CACHE: Final[int] = 8
DEFAULT_DAILY_BUDGET_USD: Final[Decimal] = Decimal("1.00")
DEFAULT_MONTHLY_BUDGET_USD: Final[Decimal] = Decimal("10.00")  # prod sets 16 in its Secret (workspace hard limit $29)
HOUSEKEEP_CRON: Final[str] = "17 3 * * *"  # daily, 03:17 UTC: old pending uploads + orphan files of deleted users
HOUSEKEEP_TIMEOUT_S: Final[int] = 900
CONTROL_WORKER_ID: Final[str] = "modal:control"  # worker_heartbeats row: paused reason for the web badge

# ------------------------------------------------------------------ M4 LoRA training (train_worker)
LORA_VOLUME_NAME: Final[str] = "clipcart-loras"  # created by hand (free): `modal volume create clipcart-loras`
LORA_MOUNT: Final[str] = "/loras"  # mounted on run_worker (read), train_worker (write) and sweep (GC)
TRAIN_GPU: Final[str] = "A10"
TRAIN_CPU_REQUEST: Final[float] = 2.0
TRAIN_CPU_LIMIT: Final[float] = 4.0
TRAIN_MEMORY_MIB: Final[int] = 16384
TRAIN_MAX_SOFT_DEADLINE_S: Final[int] = 2000  # the largest preset soft deadline (clipcart_core.lora.presets)
TRAIN_TIMEOUT_S: Final[int] = 2700  # >= max soft deadline + 300 (load, save, commit, finish); a hung run <= ~$1.08
TRAIN_MAX_CONTAINERS: Final[int] = 1
TRAIN_SCALEDOWN_S: Final[int] = 60  # one training per call: no reason to stay warm
TRAIN_PREFIX: Final[str] = "modal-train:"  # jobs.locked_by of a training (NOT "modal:": the generate sweep skips it)
TRAIN_HEARTBEAT_S: Final[int] = 60  # jobs.locked_at refresh while training
TRAIN_STALE_AFTER_S: Final[int] = 900  # a training with no heartbeat for this long is dead
TRAIN_QUEUE_TIMEOUT_MIN: Final[int] = 90  # a training still waiting this long is failed (TIMEOUT)
TRAIN_PROGRESS_MIN_S: Final[int] = 5  # loras.step writes at most every 5 s
TRAIN_LEDGER_KIND: Final[str] = "train_lora"  # usage_events.kind of a training row
TRAIN_CLEANUP_S: Final[int] = 60  # = clipcart_core.lora.presets.TRAIN_CLEANUP_S
# Reserve used when a loras row has no config.reserveUsd: the largest preset reserve (standard, worst rate).
TRAIN_RESERVE_FALLBACK_USD: Final[Decimal] = Decimal("0.826763")

# ------------------------------------------------------------------ pins (versions from ai_worker/local_gpu/uv.lock)
LIGHT_PINS: Final[tuple[str, ...]] = ("psycopg==3.3.9", "psycopg-binary==3.3.9")
GPU_EXTRA_PINS: Final[tuple[str, ...]] = LIGHT_PINS + (
    "boto3==1.44.19",
    "botocore==1.44.19",
    "s3transfer==0.19.3",
    "jmespath==1.1.0",
    "python-dateutil==2.9.0.post0",
    "six==1.17.0",
)


# ------------------------------------------------------------------ paths (laptop only)
def _parent(path: Path, n: int) -> Path | None:
    """path.parents[n], or None when the path is too shallow (the flat /root/... container layout).

    The only place in the cloud import closures that may index `.parents` (T6e)."""
    parents = path.parents
    if len(parents) <= n:
        return None
    return parents[n]


_HERE = Path(__file__).resolve()
_WORKER_DIR = _parent(_HERE, 3)  # ai_worker/worker
_PYTHON_DIR = _parent(_HERE, 4)  # python
# Read only by image builds, which run on the laptop. In a container they fall back to harmless names.
REQUIREMENTS_PATH: Final[Path] = (
    _WORKER_DIR / "requirements.modal.txt" if _WORKER_DIR is not None else Path("requirements.modal.txt")
)
LOCAL_PKG_DIR: Final[Path] = (
    _PYTHON_DIR / "local_gpu" / "src" / "clipcart_local" if _PYTHON_DIR is not None else Path("/root/clipcart_local")
)
PYTHON_DIR: Final[Path] = _PYTHON_DIR if _PYTHON_DIR is not None else Path(".")
