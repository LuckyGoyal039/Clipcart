"""The body of the Modal function `run_worker`: drain the Postgres `jobs` queue on one A10.

It reuses the laptop worker as is: `clipcart_local.worker.run_loop` / `process_job` / `load_models` run every
job, so whatever the local worker learns reaches the cloud after a merge. Multi-image jobs (numImages 1-4): the
local worker saves each image as it is made (save_image, which also heartbeats jobs.locked_at), resumes after the
saved positions on a retry and may finish with a partial result; for the ledger a job attempt is one attempt
however many images it makes, and the Modal timeout is sized for a 4-image job (constants.JOB_MAX_S).
The only cloud parts are the repo (CloudRepo: `modal:` lock prefix + usage ledger), the lazy model load
with a breaker, the budget check before every claim and the stop rules below.

Flow of one call (one Modal input; inputs run one at a time on the single container):
1. settings (missing -> config_error); connect; reset stale `modal:` jobs (errors are logged only)
2. breaker open -> breaker_open; nothing runnable and nothing due within LINGER_S -> empty (no load);
   spent today >= budget -> over_budget
3. not warm -> safe_load(); a LoadError opens the breaker (6 h weights_missing, 15 min otherwise) and returns
   load_failed WITHOUT claiming: jobs stay waiting (only the sweep's 30-min rule fails them)
4. loop: stop after DRAIN_STOP_S or when over budget; run_loop(once=True); a retired worker (cuda_error)
   stops fetching inputs and drops the models; an empty claim lingers while a retry is due within LINGER_S
5. finally: charge the container overhead, close the connection

`except Exception` returns {"status": "error"}; `except BaseException` (InputCancellation, KeyboardInterrupt)
gives the current job back (attempt restored), charges it, charges overhead, and re-raises.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_RETIRED, Runtime, StopFlag, run_loop

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.caching_storage import CachingStorage
from clipcart_worker.cloud.constants import (
    BOOT_OVERHEAD_S,
    BREAKER_S,
    BREAKER_WEIGHTS_S,
    DRAIN_STOP_S,
    GPU,
    LINGER_S,
    REFERENCE_CACHE,
    SCALEDOWN_WINDOW_S,
    SOFT_DEADLINE_S,
)
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import DB_KEYS, S3_KEYS, CloudConfigError, CloudSettings


# ---------------------------------------------------------------------------- model load
@dataclass(frozen=True)
class Loaded:
    engine: Any
    faces: Any
    ms: int


@dataclass(frozen=True)
class LoadError:
    kind: str  # weights_missing | load_failed
    msg: str = ""


def safe_load(models_dir: Path | None = None, *, precheck: bool = True) -> Loaded | LoadError:
    """Load the models once per container. Never raises Exception or SystemExit.

    weights.check_ready first (deterministic weights_missing, no torch import), then the laptop worker's
    load_models("none") (A10 has 24 GB: no offload). load_models raises SystemExit when not ready."""
    if precheck:
        try:
            from clipcart_core import weights

            status = weights.check_ready(Path(models_dir) if models_dir else weights.default_models_dir())
            if not status.ok:
                return LoadError("weights_missing", "; ".join(status.problems[:3]))
        except Exception as exc:  # noqa: BLE001
            return LoadError("load_failed", type(exc).__name__)
    try:
        from clipcart_local.worker import load_models

        engine, faces, ms = load_models("none")
        return Loaded(engine, faces, int(ms))
    except SystemExit as exc:
        msg = str(exc)
        return LoadError("weights_missing" if "models not ready" in msg else "load_failed", msg[:300])
    except Exception as exc:  # noqa: BLE001
        return LoadError("load_failed", type(exc).__name__)


# ---------------------------------------------------------------------------- container state
@dataclass
class Warm:
    engine: Any
    faces: Any
    storage: Any


_WARM: Warm | None = None  # models + storage of THIS container (module state survives between inputs)
_CONTAINER: dict[str, float | None] = {"last_end": None}  # clock value when the previous input ended


def reset_container_state() -> None:
    """A fresh container (tests)."""
    global _WARM
    _WARM = None
    _CONTAINER["last_end"] = None


def overhead_seconds(*, start: float, end: float, last_end: float | None, charged: float) -> float:
    """Seconds of this call not charged to an attempt.

    First input of a container: boot + the call + the scaledown tail. Later inputs: only what this call
    adds to the container's life (end - previous end), because the previous input already paid a tail.
    Over a container's life the overhead rows plus the attempt rows add up to boot + lifetime + tail."""
    if last_end is None:
        return BOOT_OVERHEAD_S + max(0.0, end - start - charged) + SCALEDOWN_WINDOW_S
    return max(0.0, end - last_end - charged)


# ---------------------------------------------------------------------------- deps
def _no_op() -> None:
    return None


@dataclass
class DrainDeps:
    breaker: Breaker
    settings: Callable[[], CloudSettings] = CloudSettings.from_environ
    make_repo: Callable[[CloudSettings], Any] = field(default=None)  # type: ignore[assignment]
    make_storage: Callable[[CloudSettings], Any] = field(default=None)  # type: ignore[assignment]
    load: Callable[[], Loaded | LoadError] = safe_load
    stop_fetching_inputs: Callable[[], Any] = _no_op
    clock: Callable[[], float] = time.monotonic
    sleep: Callable[[float], None] = time.sleep
    # M4: LoRA files on the mounted Volume (None: no LoRA store, LoRA jobs fail final like on the laptop)
    lora_root: Path | None = None
    lora_reload: Callable[[], Any] | None = None

    def __post_init__(self) -> None:
        if self.make_repo is None:
            self.make_repo = _make_repo
        if self.make_storage is None:
            self.make_storage = _make_storage


def _make_repo(settings: CloudSettings) -> Any:
    from clipcart_local.db import connect

    from clipcart_worker.cloud.ledger_repo import CloudRepo

    conn = connect(settings.database_url)
    conn.execute("SET application_name = 'clipcart-modal-worker'")
    return CloudRepo(conn)


def _make_storage(settings: CloudSettings) -> Any:
    from clipcart_local.storage import S3Storage

    return S3Storage.from_settings(settings)


def default_deps(state: Any, stop_fetching_inputs: Callable[[], Any] | None = None,
                 lora_reload: Callable[[], Any] | None = None) -> DrainDeps:
    from clipcart_worker.cloud.constants import LORA_MOUNT

    return DrainDeps(breaker=Breaker(state), stop_fetching_inputs=stop_fetching_inputs or _no_op,
                     lora_root=Path(LORA_MOUNT), lora_reload=lora_reload)


def lora_store(deps: DrainDeps, repo: Any) -> Any:
    """DirLoraStore over the mounted Volume (rows read on the worker's own connection), or NoLoraStore."""
    from clipcart_local.loras import LORA_ROW_SQL, DirLoraStore, NoLoraStore

    if deps.lora_root is None:
        return NoLoraStore()

    def fetch(lora_id: str) -> Any:
        return repo.conn.execute(LORA_ROW_SQL, (lora_id,)).fetchone()

    return DirLoraStore(deps.lora_root, fetch, reload=deps.lora_reload)


# ---------------------------------------------------------------------------- drain
def _release_current(repo: Any) -> None:
    job = getattr(repo, "current_job", None) if repo is not None else None
    if not job:
        return
    payload = job.get("payload") or {}
    gid = payload.get("generationId") if isinstance(payload, dict) else None
    try:
        repo.release(job, gid)  # guarded by locked_by; charges the attempt
        emit("job_released", level="warning", jobId=str(job["id"]))
    except Exception as exc:  # noqa: BLE001
        emit("release_failed", level="error", jobId=str(job.get("id")), error=type(exc).__name__)


def drain(deps: DrainDeps) -> dict[str, Any]:
    global _WARM
    start = deps.clock()
    last_end = _CONTAINER["last_end"]
    out: dict[str, Any] = {"status": None, "processed": 0, "loaded": False, "stop": None}
    repo: Any = None
    try:
        try:
            settings = deps.settings()
            settings.require(*DB_KEYS, *S3_KEYS)
        except CloudConfigError as exc:
            emit("drain_config_error", level="error", missing=exc.missing, invalid=exc.invalid)
            out["status"] = "config_error"
            return out

        repo = deps.make_repo(settings)
        try:
            reset = repo.reset_modal_stale()
            if reset:
                emit("stale_jobs_reset", level="warning", count=len(reset))
        except Exception as exc:  # noqa: BLE001 - the sweep retries this
            emit("stale_reset_failed", level="warning", error=type(exc).__name__)

        is_open, why = deps.breaker.is_open()
        if is_open:
            out.update(status="breaker_open", reason=why)
            return out
        if repo.runnable_count() == 0 and repo.next_due_within(LINGER_S) is None:
            out["status"] = "empty"
            return out
        budget = settings.daily_budget_usd
        if repo.spent_today() >= budget:
            out["status"] = "over_budget"
            return out

        cold_start_ms = 0
        if _WARM is None:
            t0 = deps.clock()
            res = deps.load()
            load_s = max(0.0, deps.clock() - t0)
            if isinstance(res, LoadError):
                deps.breaker.open(res.kind, BREAKER_WEIGHTS_S if res.kind == "weights_missing" else BREAKER_S)
                emit("model_load_failed", level="error", kind=res.kind, detail=res.msg[:300])
                out.update(status="load_failed", reason=res.kind)
                return out
            _WARM = Warm(res.engine, res.faces, CachingStorage(deps.make_storage(settings), REFERENCE_CACHE))
            repo.pending_load_s = load_s
            cold_start_ms = res.ms
            out["loaded"] = True

        rt = Runtime(repo=repo, storage=_WARM.storage, engine=_WARM.engine, faces=_WARM.faces,
                     cold_start_ms=cold_start_ms, deadline_s=SOFT_DEADLINE_S, gpu_type=GPU, clock=deps.clock,
                     loras=lora_store(deps, repo))
        while True:
            if deps.clock() - start > DRAIN_STOP_S:
                out["stop"] = "drain_stop"
                break
            if repo.spent_today() >= budget:
                out["stop"] = "over_budget"
                break
            code = run_loop(rt, StopFlag(), once=True, sleep=deps.sleep)
            if code == EXIT_RETIRED:
                out["processed"] += 1
                out["stop"] = "retired"
                deps.stop_fetching_inputs()  # finish this input, then a fresh container
                _WARM = None
                break
            if code == EXIT_INTERRUPTED:
                out["stop"] = "interrupted"
                break
            if repo.last_claim_empty:
                due = repo.next_due_within(LINGER_S)
                remaining = DRAIN_STOP_S - (deps.clock() - start)
                if due is not None and remaining > 0:
                    deps.sleep(min(due + 1.0, remaining))
                    continue
                out["stop"] = "queue_empty"
                break
            out["processed"] += 1
        out["status"] = "drained"
        return out
    except Exception as exc:  # noqa: BLE001
        emit("drain_error", level="error", error=type(exc).__name__)
        _release_current(repo)
        out["status"] = "error"
        return out
    except BaseException:
        _release_current(repo)
        raise
    finally:
        end = deps.clock()
        if repo is not None:
            secs = overhead_seconds(start=start, end=end, last_end=last_end, charged=getattr(repo, "charged_seconds", 0.0))
            try:
                repo.charge_overhead(secs)
            except Exception as exc:  # noqa: BLE001
                emit("overhead_charge_failed", level="error", error=type(exc).__name__)
            try:
                repo.close()
            except Exception:  # noqa: BLE001
                pass
            _CONTAINER["last_end"] = end
        emit("drain_done", **out)
