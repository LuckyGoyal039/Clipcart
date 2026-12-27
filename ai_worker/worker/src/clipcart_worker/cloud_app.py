"""Modal app `clipcart-worker`: the ONLY place ClipCart jobs run (development and production alike).

Deploy only through `python -m clipcart_worker.cloud.ops deploy --env dev|main --confirm`
(docs/runbooks/modal-environments.md). The Modal ENVIRONMENT is the stage: `dev` drains the dev database,
`main` the production one. Each environment has its own Secret `clipcart` (DB + storage + wake token +
budgets + CLIPCART_ENV) and its own state Dict; the weights Volume is stored once, in `main`.

Guards on the laptop (inside a container modal.is_local() is False, so they are skipped there):
- importing this file raises PaidGateClosed unless CLIPCART_ALLOW_PAID=1 (ops deploy sets it for its own
  subprocess only), so a stray `modal run|deploy|serve|shell` of it fails before any Modal call;
- CLIPCART_MODAL_ENV must name the target environment (dev | main); it is baked into every function's env, and
  the Secret's CLIPCART_ENV must match it in the container (settings.check_stage), so a dev deploy never
  touches the production database.

M4 LoRA (from the lora-training branch): `train_worker` (A10) trains ONE LoRA per call into the `clipcart-loras`
Volume of the environment (created by hand, free: `modal volume create clipcart-loras --env <env>`); run_gpu reads
it, the sweep garbage-collects it. Both are wired the same way in dev and main.

Functions (no keep-warm anywhere: idle costs $0):
- run_gpu      L4, max 1 container: drains `generate` jobs with the shared worker code (drain.py)
- run_analyze  CPU 2 cores, max 1 container: drains `analyze_photos` jobs (face models only)
- run_media    CPU 2 cores + ffmpeg, max 2 containers: drains `generate_video` (CLIPCART_VIDEO_ENGINE),
               `generate_talking` jobs (CLIPCART_TTS_ENGINE + CLIPCART_TALKING_ENGINE; never SAPI) and
               `generate_story` jobs (long story: the video engine per scene, checked against its keyframe with
               the face models of the weights Volume, Ken Burns fallbacks, the voice engine, an ffmpeg join)
- wake         CPU web endpoint `clipcart-wake`: the web POSTs here after every enqueue; spawns the pools with work
- sweep        CPU schedule (dev 120 min, main 30 min): stale resets, overdue rules, control row, spawns
- housekeep    CPU daily cron: stuck laptop jobs, old pending uploads, old heartbeats, orphan files
- fetch_weights CPU, run once by ops: pinned weights into the Volume (sha256-checked, READY.json last)

The module top imports only modal, os, the gate and the stdlib constants, so it imports in the light image.
Every function body imports clipcart_worker.cloud.* lazily, inside the container.
"""

from __future__ import annotations

import os

import modal

from clipcart_worker import gate
from clipcart_worker.cloud import constants as c

if modal.is_local() and not gate.paid_gate_open():  # Gate G layer (b)
    raise gate.PaidGateClosed("Paid Modal code: set CLIPCART_ALLOW_PAID=1 (ops deploy --env ... --confirm)")

MODAL_ENV = os.environ.get("CLIPCART_MODAL_ENV", "")
if modal.is_local() and MODAL_ENV not in c.ENVIRONMENTS:
    raise RuntimeError(f"set CLIPCART_MODAL_ENV to one of {c.ENVIRONMENTS} (ops deploy does this)")
WAKE_PROXY_AUTH = os.environ.get("CLIPCART_WAKE_PROXY_AUTH") == "1"
SWEEP_PERIOD_MIN = c.SWEEP_PERIOD_MIN_BY_ENV.get(MODAL_ENV, c.SWEEP_PERIOD_MIN)
BAKED_ENV = {"CLIPCART_MODAL_ENV": MODAL_ENV}

app = modal.App(c.APP_NAME)
# Stored once in `main`; created by `ops weights` only (never by a deploy).
weights = modal.Volume.from_name(c.VOLUME_NAME, environment_name=c.WEIGHTS_ENVIRONMENT, create_if_missing=False)
# User data, so one per environment (created by hand, free).
loras = modal.Volume.from_name(c.LORA_VOLUME_NAME, create_if_missing=False)
secret = modal.Secret.from_name(c.SECRET_NAME)
state = modal.Dict.from_name(c.STATE_DICT, create_if_missing=True)  # breakers + kill switch; a Dict is free

gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("libglib2.0-0", "libxcb1", "libgl1", "ffmpeg")  # cv2 needs libxcb; the media pool needs ffmpeg
    .uv_pip_install(requirements=[str(c.REQUIREMENTS_PATH)])  # exported from ai_worker/uv.lock (unchanged)
    .uv_pip_install(*c.GPU_EXTRA_PINS)  # psycopg + boto3 at the local_gpu/uv.lock versions
    .run_commands('python -c "import torch, diffusers, cv2, onnxruntime, insightface, psycopg, boto3"')
    .add_local_python_source("clipcart_core", "clipcart_worker")
    .add_local_dir(str(c.LOCAL_PKG_DIR), "/root/clipcart_local", ignore=["**/__pycache__/**"])
)

light_image = (
    modal.Image.debian_slim(python_version="3.11")
    .uv_pip_install(*c.LIGHT_PINS)
    .run_commands('python -c "import psycopg"')
    .add_local_python_source("clipcart_worker")
    .add_local_dir(str(c.LOCAL_PKG_DIR), "/root/clipcart_local", ignore=["**/__pycache__/**"])
)


def _stop_fetching_inputs() -> None:
    import modal.experimental

    fn = getattr(modal.experimental, "stop_fetching_inputs", None)
    if fn is not None:
        fn()


@app.function(
    image=gpu_image,
    gpu=c.GPU,
    cpu=(c.CPU_REQUEST, c.CPU_LIMIT),
    memory=c.MEMORY_MIB,
    timeout=c.RUN_WORKER_TIMEOUT_S,
    max_containers=c.RUN_WORKER_MAX_CONTAINERS,
    scaledown_window=c.SCALEDOWN_WINDOW_S,
    retries=c.RETRIES,
    volumes={c.WEIGHTS_MOUNT: weights, c.LORA_MOUNT: loras},
    secrets=[secret],
    env={**c.CONTAINER_ENV, **BAKED_ENV, "CLIPCART_MODELS_DIR": c.WEIGHTS_MOUNT},
)
def run_gpu() -> dict:
    from clipcart_worker.cloud import drain
    from clipcart_worker.cloud.constants import GPU_POOL

    return drain.drain(drain.default_deps(state, stop_fetching_inputs=_stop_fetching_inputs, pool=GPU_POOL,
                                          lora_reload=loras.reload))


@app.function(
    image=gpu_image,
    cpu=c.ANALYZE_CPU,
    memory=c.ANALYZE_MEMORY_MIB,
    timeout=c.ANALYZE_TIMEOUT_S,
    max_containers=c.RUN_WORKER_MAX_CONTAINERS,
    scaledown_window=c.ANALYZE_SCALEDOWN_S,
    retries=c.RETRIES,
    volumes={c.WEIGHTS_MOUNT: weights},
    secrets=[secret],
    env={**c.CONTAINER_ENV, **BAKED_ENV, "CLIPCART_MODELS_DIR": c.WEIGHTS_MOUNT},
)
def run_analyze() -> dict:
    from clipcart_worker.cloud import drain
    from clipcart_worker.cloud.constants import ANALYZE_POOL

    return drain.drain(drain.default_deps(state, stop_fetching_inputs=_stop_fetching_inputs, pool=ANALYZE_POOL))


@app.function(
    image=gpu_image,
    cpu=c.MEDIA_CPU,
    memory=c.MEDIA_MEMORY_MIB,
    timeout=c.MEDIA_TIMEOUT_S,
    max_containers=c.MEDIA_MAX_CONTAINERS,
    scaledown_window=c.MEDIA_SCALEDOWN_S,
    retries=c.RETRIES,
    # Read only: the story's face check loads InsightFace (CPU) from here on first need; without the files it is
    # skipped, never failed (clipcart_local.story_job.story_faces).
    volumes={c.WEIGHTS_MOUNT: weights},
    secrets=[secret],
    # CLIPCART_REAL_MODELS=1: inside Modal the real-model engines are allowed (the Secret's CLIPCART_VIDEO_ENGINE,
    # CLIPCART_TTS_ENGINE and CLIPCART_TALKING_ENGINE pick them; kenburns, tones and audiopulse need nothing
    # remote). ltx_modal, kokoro_modal and ditto_modal call the real-models app of THIS environment.
    env={**c.CONTAINER_ENV, **BAKED_ENV, "CLIPCART_REAL_MODELS": "1", "CLIPCART_MODELS_DIR": c.WEIGHTS_MOUNT},
)
def run_media() -> dict:
    from clipcart_worker.cloud import drain
    from clipcart_worker.cloud.constants import MEDIA_POOL

    return drain.drain(drain.default_deps(state, stop_fetching_inputs=_stop_fetching_inputs, pool=MEDIA_POOL))


@app.function(
    image=gpu_image,
    gpu=c.TRAIN_GPU,
    cpu=(c.TRAIN_CPU_REQUEST, c.TRAIN_CPU_LIMIT),
    memory=c.TRAIN_MEMORY_MIB,
    timeout=c.TRAIN_TIMEOUT_S,
    max_containers=c.TRAIN_MAX_CONTAINERS,
    scaledown_window=c.TRAIN_SCALEDOWN_S,
    retries=c.RETRIES,
    volumes={c.WEIGHTS_MOUNT: weights, c.LORA_MOUNT: loras},
    secrets=[secret],
    env={**c.CONTAINER_ENV, **BAKED_ENV, "CLIPCART_MODELS_DIR": c.WEIGHTS_MOUNT},
)
def train_worker() -> dict:
    from clipcart_worker.cloud import train

    return train.train_once(train.default_deps(state, commit=loras.commit))


def _pool_spawns() -> dict:
    return {"gpu": run_gpu.spawn, "analyze": run_analyze.spawn, "media": run_media.spawn}


@app.function(
    image=light_image,
    secrets=[secret],
    cpu=c.LIGHT_CPU,
    memory=c.LIGHT_MEMORY_MIB,
    timeout=c.WAKE_TIMEOUT_S,
    max_containers=1,  # no retries: Modal web functions do not take them
    env=BAKED_ENV,
)
@modal.concurrent(max_inputs=c.WAKE_MAX_INPUTS)
@modal.asgi_app(label=c.WAKE_LABEL, requires_proxy_auth=WAKE_PROXY_AUTH)
def wake():
    from clipcart_worker.cloud import wake as w

    return w.asgi_app(lambda: w.default_deps(state, spawn=_pool_spawns(), spawn_train=train_worker.spawn))


@app.function(
    image=light_image,
    secrets=[secret],
    schedule=modal.Period(minutes=SWEEP_PERIOD_MIN),
    timeout=c.SWEEP_TIMEOUT_S,
    max_containers=1,
    retries=c.RETRIES,
    cpu=c.LIGHT_CPU,
    memory=c.LIGHT_MEMORY_MIB,
    env=BAKED_ENV,
    volumes={c.LORA_MOUNT: loras},
)
def sweep() -> dict:
    from clipcart_worker.cloud import sweep as s

    return s.sweep(s.default_deps(state, spawn=_pool_spawns(), spawn_train=train_worker.spawn,
                                  lora_reload=loras.reload, lora_commit=loras.commit))


@app.function(
    image=gpu_image,
    secrets=[secret],
    schedule=modal.Cron(c.HOUSEKEEP_CRON),
    timeout=c.HOUSEKEEP_TIMEOUT_S,
    max_containers=1,
    retries=c.RETRIES,
    cpu=c.LIGHT_CPU,
    memory=1024,
    env={**BAKED_ENV, "HF_HUB_OFFLINE": "1"},
)
def housekeep() -> dict:
    from clipcart_worker.cloud import housekeep as h

    return h.housekeep()


@app.function(
    image=gpu_image,
    cpu=(c.FETCH_CPU, c.FETCH_CPU),
    memory=c.FETCH_MEMORY_MIB,
    timeout=c.FETCH_TIMEOUT_S,
    max_containers=1,
    retries=0,
    volumes={c.WEIGHTS_MOUNT: weights},
)
def fetch_weights() -> dict:
    """Idempotent: verifies sha256, writes READY.json last, then commits the Volume. The only downloader."""
    from pathlib import Path

    from clipcart_core import weights as w

    summary = w.fetch(Path(c.WEIGHTS_MOUNT), include_diffusion=True)
    weights.commit()
    return {k: v for k, v in summary.items() if k != "memberSha256"}
