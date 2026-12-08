"""Every name and number of the M3 cloud worker (Modal app `clipcart-worker`). Stdlib only.

This module is imported by the light Modal containers (wake, sweep), so it must not import
clipcart_core, clipcart_worker.config or anything outside the standard library. T1 checks that the
shared values equal clipcart_worker.config and the relations between the timings.
"""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Final

# ------------------------------------------------------------------ names
APP_NAME: Final[str] = "clipcart-worker"
VOLUME_NAME: Final[str] = "clipcart-weights"
WEIGHTS_MOUNT: Final[str] = "/weights"
SECRET_NAME: Final[str] = "clipcart-dev"
STATE_DICT: Final[str] = "clipcart-worker-state"
WAKE_LABEL: Final[str] = "clipcart-wake"
WORKER_PREFIX: Final[str] = "modal:"  # jobs.locked_by of every Modal attempt starts with this
LEDGER_KIND: Final[str] = "generate"  # usage_events.kind of every row the cloud worker writes
PIPELINE: Final[str] = "modal"  # jobs.result.pipeline on terminal states
GPU: Final[str] = "A10"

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
SCALEDOWN_WINDOW_S: Final[int] = 120
RETRIES: Final[int] = 0
STALE_AFTER_S: Final[int] = 900  # a `modal:` job with no heartbeat for this long is dead (> HEARTBEAT_GAP_MAX_S)
LINGER_S: Final[int] = 130  # wait for a retry due within this window (>= the 120 s max backoff)

# ------------------------------------------------------------------ sweep and wake
SWEEP_PERIOD_MIN: Final[int] = 30
QUEUE_TIMEOUT_MIN: Final[int] = 30  # a job still waiting this long past run_after is failed (TIMEOUT)
SWEEP_TIMEOUT_S: Final[int] = 120
WAKE_TIMEOUT_S: Final[int] = 30
WAKE_MAX_INPUTS: Final[int] = 8
WAKE_MAX_BODY_BYTES: Final[int] = 4096
DB_CONNECT_TIMEOUT_S: Final[int] = 5
LIGHT_CPU: Final[float] = 0.25
LIGHT_MEMORY_MIB: Final[int] = 256

# ------------------------------------------------------------------ breaker and cost
BREAKER_S: Final[int] = 900  # after a load failure
BREAKER_WEIGHTS_S: Final[int] = 21600  # after weights_missing (needs a human)
BOOT_OVERHEAD_S: Final[int] = 15  # charged once per container (image pull, Python start)
REFERENCE_CACHE: Final[int] = 8
DEFAULT_DAILY_BUDGET_USD: Final[Decimal] = Decimal("1.00")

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

# ------------------------------------------------------------------ pins (versions from python/local_gpu/uv.lock)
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
_WORKER_DIR = _parent(_HERE, 3)  # python/worker
_PYTHON_DIR = _parent(_HERE, 4)  # python
# Read only by image builds, which run on the laptop. In a container they fall back to harmless names.
REQUIREMENTS_PATH: Final[Path] = (
    _WORKER_DIR / "requirements.modal.txt" if _WORKER_DIR is not None else Path("requirements.modal.txt")
)
LOCAL_PKG_DIR: Final[Path] = (
    _PYTHON_DIR / "local_gpu" / "src" / "clipcart_local" if _PYTHON_DIR is not None else Path("/root/clipcart_local")
)
PYTHON_DIR: Final[Path] = _PYTHON_DIR if _PYTHON_DIR is not None else Path(".")
