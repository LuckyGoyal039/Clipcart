"""Modal app `clipcart-worker` for M3: the cloud queue worker. BUILT BUT LOCKED.

Deploy only through `python -m clipcart_worker.cloud.ops deploy --confirm` with Gate G open, following
docs/runbooks/modal-cutover.md. Until then:
- importing this file on a laptop raises PaidGateClosed unless CLIPCART_ALLOW_PAID=1 (so `modal deploy|run|
  serve|shell` of it fails before any Modal call);
- the Volume is declared with create_if_missing=False (only `clipcart-m0 setup-weights` creates it).

Three functions:
- run_worker (A10, max_containers=1): drains the Postgres `jobs` queue with the laptop worker's code
- wake (CPU, web endpoint `clipcart-wake`): the web app POSTs here after queueing a generation
- sweep (CPU, every 30 min): resets stuck `modal:` jobs, fails jobs waiting > 30 min, spawns when needed

The module top imports only modal, the gate and the stdlib constants, so it imports in the light image.
Every function body imports only clipcart_worker.cloud.* (lazily, inside the container).
"""

from __future__ import annotations

import modal

from clipcart_worker import gate
from clipcart_worker.cloud import constants as c

if modal.is_local() and not gate.paid_gate_open():  # Gate G layer (b)
    raise gate.PaidGateClosed("Phase B not open: set CLIPCART_ALLOW_PAID=1 after Gate G")

app = modal.App(c.APP_NAME)
weights = modal.Volume.from_name(c.VOLUME_NAME, create_if_missing=False)
secret = modal.Secret.from_name(c.SECRET_NAME)
state = modal.Dict.from_name(c.STATE_DICT, create_if_missing=True)  # the breaker; a Dict is free

gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("libglib2.0-0")  # cheap insurance for cv2 headless
    .uv_pip_install(requirements=[str(c.REQUIREMENTS_PATH)])  # exported from python/uv.lock (unchanged)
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
    volumes={c.WEIGHTS_MOUNT: weights},
    secrets=[secret],
    env={**c.CONTAINER_ENV, "CLIPCART_MODELS_DIR": c.WEIGHTS_MOUNT},
)
def run_worker() -> dict:
    from clipcart_worker.cloud import drain

    return drain.drain(drain.default_deps(state, stop_fetching_inputs=_stop_fetching_inputs))


@app.function(
    image=light_image,
    secrets=[secret],
    cpu=c.LIGHT_CPU,
    memory=c.LIGHT_MEMORY_MIB,
    timeout=c.WAKE_TIMEOUT_S,
    max_containers=1,
    retries=c.RETRIES,
)
@modal.concurrent(max_inputs=c.WAKE_MAX_INPUTS)
@modal.asgi_app(label=c.WAKE_LABEL)
def wake():
    from clipcart_worker.cloud import wake as w

    return w.asgi_app(lambda: w.default_deps(state, spawn=run_worker.spawn))


@app.function(
    image=light_image,
    secrets=[secret],
    schedule=modal.Period(minutes=c.SWEEP_PERIOD_MIN),
    timeout=c.SWEEP_TIMEOUT_S,
    max_containers=1,
    retries=c.RETRIES,
    cpu=c.LIGHT_CPU,
    memory=c.LIGHT_MEMORY_MIB,
)
def sweep() -> dict:
    from clipcart_worker.cloud import sweep as s

    return s.sweep(s.default_deps(state, spawn=run_worker.spawn))
