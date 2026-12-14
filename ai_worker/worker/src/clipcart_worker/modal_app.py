"""Modal app `clipcart-worker` (ephemeral only; never `modal deploy`).

Gate G layer (b): importing this file on a laptop raises PaidGateClosed unless CLIPCART_ALLOW_PAID=1.
That makes `modal run|deploy|serve|shell` of this file fail before any Modal call in Phase A.
Inside a container `modal.is_local()` is False, so the check is skipped there.

Layer (c): the Volume is declared with create_if_missing=False. Only `clipcart-m0 setup-weights`
creates it.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import modal

from clipcart_worker import config as cfg
from clipcart_worker import gate

if modal.is_local() and not gate.paid_gate_open():  # Gate G layer (b)
    raise gate.PaidGateClosed("Phase B not open: set CLIPCART_ALLOW_PAID=1 after Gate G")

app = modal.App(cfg.APP_NAME)
weights = modal.Volume.from_name(cfg.VOLUME_NAME, create_if_missing=False)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("libglib2.0-0")  # cheap insurance for cv2 headless
    .uv_pip_install(requirements=[str(cfg.REQUIREMENTS_PATH)])  # exported from uv.lock
    .run_commands('python -c "import torch, diffusers, transformers, cv2, onnxruntime, insightface"')
    .add_local_python_source("clipcart_core", "clipcart_worker")  # .py only
)


@app.cls(
    image=image,
    gpu=cfg.GPU,
    cpu=(cfg.CPU_REQUEST, cfg.CPU_LIMIT),
    memory=cfg.MEMORY_MIB,  # request only, no hard limit
    timeout=cfg.TIMEOUT_S,
    startup_timeout=cfg.STARTUP_TIMEOUT_S,
    max_containers=cfg.MAX_CONTAINERS,
    scaledown_window=cfg.SCALEDOWN_WINDOW_S,
    retries=cfg.RETRIES,
    volumes={cfg.WEIGHTS_MOUNT: weights},
    block_network=True,
    env=dict(cfg.CONTAINER_ENV),
)
class Generator:
    @modal.enter()
    def load(self) -> None:
        """Never raises: a failure is stored and returned by every call (and the container retires)."""
        from clipcart_core.errors import ErrorCode, JobError
        from clipcart_core.log import get_logger

        log = get_logger(stage="load")
        t0 = time.perf_counter()
        self.load_error: JobError | None = None
        self.engine: Any = None
        self.faces: Any = None
        self._cold_start_ms = 0
        try:
            from clipcart_core import weights as w

            status = w.check_ready(Path(cfg.WEIGHTS_MOUNT))
            if not status.ok:
                self.load_error = JobError(
                    ErrorCode.INTERNAL,
                    "weights_missing",
                    "Model weights are missing or incomplete; run setup-weights.",
                    stage="load",
                    details={"problems": list(status.problems)[:10]},
                )
                return
            from clipcart_core.engine import SdxlInstantIdEngine
            from clipcart_core.face import InsightFaceAnalyzer

            self.engine = SdxlInstantIdEngine.load(Path(cfg.WEIGHTS_MOUNT), "cuda", "float16")
            self.faces = InsightFaceAnalyzer(Path(cfg.WEIGHTS_MOUNT), threads=cfg.FACE_THREADS)
        except Exception as exc:  # noqa: BLE001 - @enter must never raise
            self.load_error = JobError(
                ErrorCode.INTERNAL,
                "model_load_failed",
                "Models failed to load.",
                stage="load",
                details={"exceptionType": type(exc).__name__},
            )
        finally:
            self._cold_start_ms = int(round((time.perf_counter() - t0) * 1000))
            log.info("enter_done", durationMs=self._cold_start_ms, ok=self.load_error is None)

    @modal.method()
    def generate(self, request: dict, reference: bytes, request_id: str) -> dict:
        """Returns a plain dict (never raises Exception; BaseException such as InputCancellation propagates)."""
        from clipcart_core.job import load_error_outcome, run_job
        from clipcart_core.timing import Deadline

        cold, self._cold_start_ms = self._cold_start_ms, 0  # cold start is reported once
        try:
            if self.load_error is not None:
                outcome = load_error_outcome(self.load_error, request_id, cold)
            else:
                outcome = run_job(
                    request,
                    reference,
                    engine=self.engine,
                    faces=self.faces,
                    request_id=request_id,
                    cold_start_ms=cold,
                    gpu_type=cfg.GPU,
                    deadline=Deadline(cfg.SOFT_DEADLINE_S),
                    rate_usd_s=cfg.generator_expected_rate(),
                    pipeline="real",
                )
                result = outcome.get("result")
                if isinstance(result, dict):
                    import onnxruntime

                    from clipcart_core.weights import model_revisions

                    result["models"] = model_revisions()
                    result.setdefault("diagnostics", {})["onnxruntime"] = onnxruntime.__version__
        except Exception as exc:  # noqa: BLE001 - belt and braces; run_job already never raises
            from clipcart_core.errors import ErrorCode, JobError

            err = JobError(ErrorCode.INTERNAL, "unexpected_remote", "An unexpected error occurred.", stage="worker",
                           details={"exceptionType": type(exc).__name__})
            outcome = load_error_outcome(err, request_id, cold)
        if outcome.get("retire"):
            import modal.experimental

            modal.experimental.stop_fetching_inputs()  # finish this input, then a fresh container
        return outcome


@app.function(
    image=image,
    cpu=(cfg.FETCH_CPU_REQUEST, cfg.FETCH_CPU_LIMIT),
    memory=cfg.FETCH_MEMORY_MIB,
    timeout=cfg.FETCH_TIMEOUT_S,
    startup_timeout=cfg.FETCH_STARTUP_TIMEOUT_S,
    max_containers=1,
    retries=0,
    volumes={cfg.WEIGHTS_MOUNT: weights},
)
def fetch_weights() -> dict:
    """Idempotent: verifies sha256, writes READY.json last, then commits the Volume.

    The only function that downloads (it has network; the GPU class has block_network=True).
    """
    from clipcart_core import weights as w

    summary = w.fetch(Path(cfg.WEIGHTS_MOUNT), include_diffusion=True)
    weights.commit()
    return summary
