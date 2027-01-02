"""The body of the Modal drain functions (`run_gpu` on an L4, `run_analyze` and `run_media` on CPU): drain one
pool of the Postgres `jobs` queue.

DrainDeps.pool picks the job types, lock prefix, ledger kind, price and model load (SDXL + InstantID + faces for
the GPU pool; the face models only for the analyze pool). It reuses the shared worker code as is: `clipcart_local.worker.run_loop` / `process_job` / `load_models` run every
job, so whatever the local worker learns reaches the cloud after a merge. Multi-image jobs (numImages 1-4): the
local worker saves each image as it is made (save_image, which also heartbeats jobs.locked_at), resumes after the
saved positions on a retry and may finish with a partial result; for the ledger a job attempt is one attempt
however many images it makes, and the Modal timeout is sized for a 4-image job (constants.JOB_MAX_S).
The only cloud parts are the repo (CloudRepo: `modal:` lock prefix + usage ledger), the lazy model load
with a breaker, the budget check before every claim and the stop rules below.

Flow of one call (one Modal input; inputs run one at a time on the single container):
1. settings (missing -> config_error); connect; reset stale `modal:` jobs (errors are logged only)
2. kill switch -> paused; breaker open -> breaker_open; nothing runnable and nothing due within the linger window
   -> empty (no load); today's or this month's budget used up -> over_budget
3. not warm -> safe_load(); a LoadError opens the breaker (6 h weights_missing, 15 min otherwise) and returns
   load_failed WITHOUT claiming: jobs stay waiting (only the sweep's 30-min rule fails them)
4. loop: stop after the pool's drain_stop_s, when over budget or paused; run_loop(once=True); a retired worker (cuda_error)
   stops fetching inputs and drops the models; an empty claim lingers while a retry is due within LINGER_S
5. finally: charge the container overhead, close the connection

`except Exception` returns {"status": "error"}; `except BaseException` (InputCancellation, KeyboardInterrupt)
gives the current job back (attempt restored), charges it, charges overhead, and re-raises.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

from clipcart_local.worker import EXIT_INTERRUPTED, EXIT_RETIRED, Runtime, StopFlag, run_loop

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.caching_storage import CachingStorage
from clipcart_worker.cloud.constants import (
    BOOT_OVERHEAD_S,
    BREAKER_S,
    BREAKER_WEIGHTS_S,
    GPU_POOL,
    REFERENCE_CACHE,
    SOFT_DEADLINE_S,
    Pool,
)
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import DB_KEYS, S3_KEYS, CloudConfigError, CloudSettings


# ---------------------------------------------------------------------------- model load
@dataclass(frozen=True)
class Loaded:
    engine: Any
    faces: Any
    ms: int
    tts: Any = None  # media pool: the TTS engine of generate_talking
    talker: Any = None  # media pool: the talking engine of generate_talking
    lipsync: Any = None  # media pool: the lip-sync engine of a story video (kind "script")
    # media pool: extra video engines a story video can pick by model (settings.script.model), by engine name
    video_engines: dict[str, Any] = field(default_factory=dict)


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


def safe_load_faces() -> Loaded | LoadError:
    """The analyze pool: the face models only (onnxruntime CPU), no torch CUDA, no SDXL. Never raises."""
    try:
        from clipcart_local.worker import load_face_models

        engine, faces, ms = load_face_models()
        return Loaded(engine, faces, int(ms))
    except SystemExit as exc:
        return LoadError("weights_missing", str(exc)[:300])
    except Exception as exc:  # noqa: BLE001
        return LoadError("load_failed", type(exc).__name__)


VIDEO_METHODS: tuple[str, ...] = ("make_video", "make_keyframe_video")
TTS_METHODS: tuple[str, ...] = ("speak",)
TALKING_METHODS: tuple[str, ...] = ("animate_talking",)
LIPSYNC_METHODS: tuple[str, ...] = ("sync",)


class MeteredEngine:
    """An engine whose remote calls (`methods`: make_video / make_keyframe_video for a video engine, speak for a
    TTS engine, animate_talking for a talking engine, sync for a lip-sync engine) report their wall time to
    `sink.add_remote(...)`: for a real-model engine that time is a container on Modal, charged to the job as its
    own ledger row.

    The remote container's scaledown tail is charged once per warm stretch, as Modal bills it: a call that starts
    more than tail_s after the previous call ended (or the first call) is charged its wall time + tail_s; a call
    that starts inside that tail found the container still warm and is charged its wall time + the idle gap since
    the previous call ended. The sum then equals the real container time plus one tail (a 36-clip story is no longer
    charged 36 tails). The end time is recorded even when the call raises.

    Calls from several threads at once (a story video renders SCENE_PARALLEL scenes) run in separate remote
    containers, each with its own tail: a call that overlapped another call in any way is charged its wall time +
    the full tail (an upper bound). The bookkeeping is under a lock."""

    def __init__(self, inner: Any, spec: dict[str, Any], methods: tuple[str, ...] = VIDEO_METHODS) -> None:
        self.inner = inner
        self.spec = dict(spec)
        self.methods = tuple(methods)
        self.sink: Any = None
        self._last_end: float | None = None  # monotonic end of the latest metered call
        self._lock = threading.Lock()
        self._active: dict[int, bool] = {}  # in-flight call id -> it overlapped another call
        self._next_id = 0

    def _timed(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        with self._lock:
            t0 = time.monotonic()
            call_id = self._next_id
            self._next_id += 1
            overlapped = bool(self._active)
            for other in self._active:
                self._active[other] = True
            self._active[call_id] = overlapped
        try:
            return fn(*args, **kwargs)
        finally:
            with self._lock:
                end = time.monotonic()
                overlapped = self._active.pop(call_id, True)
                tail = float(self.spec.get("tail_s") or 0)
                gap = None if self._last_end is None else t0 - self._last_end
                self._last_end = end if self._last_end is None else max(self._last_end, end)
                if overlapped:
                    idle = tail
                else:
                    idle = max(0.0, gap) if gap is not None and gap <= tail else tail
                secs = max(0.0, end - t0) + idle
                sink = self.sink
                if sink is not None:
                    try:
                        sink.add_remote(secs, self.spec)
                    except Exception as exc:  # noqa: BLE001 - metering never fails a job
                        emit("remote_meter_failed", level="warning", error=type(exc).__name__)

    def __getattr__(self, name: str) -> Any:  # the metered methods, then name, version, needs_gpu, plan, check, ...
        if name.startswith("_") or name in ("inner", "spec", "sink", "methods"):
            raise AttributeError(name)
        target = getattr(self.inner, name)
        if name in self.methods:
            return lambda *args, **kwargs: self._timed(target, *args, **kwargs)
        return target


def _metered(engine: Any, name: str, methods: tuple[str, ...]) -> Any:
    from clipcart_worker.cloud.constants import REMOTE_ENGINES

    return MeteredEngine(engine, REMOTE_ENGINES[name], methods) if name in REMOTE_ENGINES else engine


def safe_load_media(environ: Any = None) -> Loaded | LoadError:
    """The media pool's engines, from the Secret, each checked (ffmpeg present; a *_modal engine's real-models app
    reachable) and loaded. Never raises; a failure of the first three is one LoadError (the pool's breaker):
    - video   CLIPCART_VIDEO_ENGINE   kenburns (default) | ltx_modal
    - voice   CLIPCART_TTS_ENGINE     tones (default) | kokoro_modal   (never sapi: Windows-only, not on Modal)
    - talking CLIPCART_TALKING_ENGINE audiopulse (default) | ditto_modal
    - lip-sync: no setting of its own; it follows the video engine (ltx_modal -> latentsync_modal, else none).
      When it cannot be loaded the pool logs lipsync_unavailable and uses "none" (story videos come out without
      lip-sync); it never opens the breaker."""
    import os

    from clipcart_worker.cloud.constants import (
        CLOUD_TALKING_ENGINES,
        CLOUD_TTS_ENGINES,
        TALKING_ENGINE_DEFAULT,
        TTS_ENGINE_DEFAULT,
        VIDEO_ENGINE_DEFAULT,
    )

    env = os.environ if environ is None else environ
    name = (env.get("CLIPCART_VIDEO_ENGINE") or VIDEO_ENGINE_DEFAULT).strip()
    tts_name = (env.get("CLIPCART_TTS_ENGINE") or TTS_ENGINE_DEFAULT).strip()
    talk_name = (env.get("CLIPCART_TALKING_ENGINE") or TALKING_ENGINE_DEFAULT).strip()
    if tts_name not in CLOUD_TTS_ENGINES:  # sapi (or a typo) never loads on Modal
        return LoadError("load_failed", f"{tts_name}: not a cloud voice engine (allowed: {list(CLOUD_TTS_ENGINES)})")
    if talk_name not in CLOUD_TALKING_ENGINES:
        return LoadError("load_failed",
                         f"{talk_name}: not a cloud talking engine (allowed: {list(CLOUD_TALKING_ENGINES)})")
    t0 = time.perf_counter()
    current = name
    try:
        from clipcart_core.talking import animate_registry, tts_registry
        from clipcart_core.video import registry

        engine = registry.load_engine(name)
        engine.check()
        engine.load()
        current = tts_name
        tts = tts_registry.load_engine(tts_name)
        tts.check()
        current = talk_name
        talker = animate_registry.load_engine(talk_name)
        talker.check()
        talker.load()
    except Exception as exc:  # noqa: BLE001 - EngineUnavailable, ValueError (unknown name), missing ffmpeg, ...
        return LoadError("load_failed", f"{current}: {type(exc).__name__}: {getattr(exc, 'reason', '')}"[:300])
    lip_name, lipsync = safe_load_lipsync(name)
    return Loaded(_metered(engine, name, VIDEO_METHODS), None, int((time.perf_counter() - t0) * 1000),
                  tts=_metered(tts, tts_name, TTS_METHODS), talker=_metered(talker, talk_name, TALKING_METHODS),
                  lipsync=_metered(lipsync, lip_name, LIPSYNC_METHODS), video_engines=safe_load_extra_video(name))


# The video engines a story video may pick by model next to the configured one (clipcart_core.video.script
# MODEL_ENGINE): only where the configured engine is ltx_modal.
EXTRA_VIDEO_ENGINES: dict[str, tuple[str, ...]] = {"ltx_modal": ("ltx13_modal", "ltx25_modal")}


def safe_load_extra_video(video_engine_name: str) -> dict[str, Any]:
    """{name: engine} of the extra video engines that go with this one, each checked and metered. One that cannot
    be loaded is logged (video_model_unavailable) and left out: a story video that picked it fails retryable
    (ENGINE_UNAVAILABLE). Never raises, never opens the breaker."""
    from clipcart_core.video import registry

    out: dict[str, Any] = {}
    for extra in EXTRA_VIDEO_ENGINES.get(video_engine_name, ()):
        try:
            eng = registry.load_engine(extra)
            eng.check()
            eng.load()
            out[extra] = _metered(eng, extra, VIDEO_METHODS)
        except Exception as exc:  # noqa: BLE001 - EngineUnavailable (class not deployed), import errors, ...
            emit("video_model_unavailable", level="warning", engine=extra, error=type(exc).__name__,
                 code=str(getattr(exc, "reason", ""))[:40])
    return out


def safe_load_lipsync(video_engine_name: str) -> tuple[str, Any]:
    """(name, engine) of the lip-sync engine that goes with this video engine, checked. Any failure: log
    lipsync_unavailable and return the pass-through "none" engine. Never raises, never opens the breaker."""
    from clipcart_core.lipsync import registry as lipsync_registry

    name = lipsync_registry.engine_for_video_engine(video_engine_name)
    try:
        engine = lipsync_registry.load_engine(name)
        engine.check()
        return name, engine
    except Exception as exc:  # noqa: BLE001 - LipSyncError (engine_unavailable, modal_limit), import errors, ...
        emit("lipsync_unavailable", level="warning", engine=name, error=type(exc).__name__,
             code=str(getattr(exc, "code", ""))[:40])
        return "none", lipsync_registry.load_engine("none")


def engine_label(engine: Any, default: str) -> str:
    """videos.gpu_type for jobs run by `engine`: the remote container's label (L4 / cpu), else the pool's."""
    if isinstance(engine, MeteredEngine):
        from clipcart_worker.cloud import costs

        return costs.remote_label(engine.spec)
    return default


# ---------------------------------------------------------------------------- container state
@dataclass
class Warm:
    engine: Any
    faces: Any
    storage: Any
    tts: Any = None
    talker: Any = None
    lipsync: Any = None
    video_engines: dict[str, Any] = field(default_factory=dict)


_WARM: Warm | None = None  # models + storage of THIS container (module state survives between inputs)
_CONTAINER: dict[str, float | None] = {"last_end": None}  # clock value when the previous input ended


def reset_container_state() -> None:
    """A fresh container (tests)."""
    global _WARM
    _WARM = None
    _CONTAINER["last_end"] = None


def overhead_seconds(*, start: float, end: float, last_end: float | None, charged: float,
                     scaledown_s: float = GPU_POOL.scaledown_s) -> float:
    """Seconds of this call not charged to an attempt.

    First input of a container: boot + the call + the scaledown tail. Later inputs: only what this call
    adds to the container's life (end - previous end), because the previous input already paid a tail.
    Over a container's life the overhead rows plus the attempt rows add up to boot + lifetime + tail."""
    if last_end is None:
        return BOOT_OVERHEAD_S + max(0.0, end - start - charged) + scaledown_s
    return max(0.0, end - last_end - charged)


# ---------------------------------------------------------------------------- deps
def _no_op() -> None:
    return None


@dataclass
class DrainDeps:
    breaker: Breaker
    settings: Callable[[], CloudSettings] = CloudSettings.from_environ
    make_repo: Callable[..., Any] = field(default=None)  # type: ignore[assignment]  # (settings[, pool])
    make_storage: Callable[[CloudSettings], Any] = field(default=None)  # type: ignore[assignment]
    load: Callable[[], Loaded | LoadError] = field(default=None)  # type: ignore[assignment]
    stop_fetching_inputs: Callable[[], Any] = _no_op
    clock: Callable[[], float] = time.monotonic
    sleep: Callable[[float], None] = time.sleep
    pool: Pool = GPU_POOL
    make_heartbeat: Callable[[CloudSettings, Pool], Any] | None = None  # None: no badge row (tests)
    # M4: LoRA files on the mounted Volume (None: no LoRA store, LoRA jobs fail final like on the laptop)
    lora_root: Path | None = None
    lora_reload: Callable[[], Any] | None = None

    def __post_init__(self) -> None:
        if self.make_repo is None:
            self.make_repo = _make_repo
        if self.make_storage is None:
            self.make_storage = _make_storage
        if self.load is None:
            self.load = safe_load if self.pool.gpu else safe_load_media if self.pool.name == "media" else safe_load_faces


def _make_repo(settings: CloudSettings, pool: Pool = GPU_POOL) -> Any:
    from clipcart_local.db import connect

    from clipcart_worker.cloud.ledger_repo import CloudRepo

    conn = connect(settings.database_url)
    conn.execute(f"SET application_name = 'clipcart-modal-{pool.name}'")
    return CloudRepo(conn, pool=pool, email_like=settings.claim_email_like or None)


def _make_storage(settings: CloudSettings) -> Any:
    from clipcart_local.storage import S3Storage

    return S3Storage.from_settings(settings)


def _make_heartbeat(settings: CloudSettings, pool: Pool) -> Any:
    """The badge row of this container (worker_heartbeats kind 'modal'): starting -> idle/busy -> stopped."""
    from clipcart_local.db import connect
    from clipcart_local.heartbeat import Heartbeat

    from clipcart_worker.cloud.queue_sql import modal_worker_id

    return Heartbeat(lambda: connect(settings.database_url), modal_worker_id(prefix=pool.prefix),
                     f"modal:{settings.stage or 'unknown'}", pool.types, kind="modal")


def default_deps(state: Any, stop_fetching_inputs: Callable[[], Any] | None = None, pool: Pool = GPU_POOL,
                 lora_reload: Callable[[], Any] | None = None) -> DrainDeps:
    from clipcart_worker.cloud.constants import LORA_MOUNT

    # M4: only the GPU pool mounts the LoRA Volume (a LoRA generation is a generate job)
    lora_root = Path(LORA_MOUNT) if pool.name == "gpu" else None
    return DrainDeps(breaker=Breaker(state).for_pool(pool.name), stop_fetching_inputs=stop_fetching_inputs or _no_op,
                     pool=pool, make_repo=lambda s: _make_repo(s, pool), make_heartbeat=_make_heartbeat,
                     lora_root=lora_root, lora_reload=lora_reload)


def lora_store(deps: DrainDeps, repo: Any) -> Any:
    """DirLoraStore over the mounted Volume (rows read on the worker's own connection), or NoLoraStore."""
    from clipcart_local.loras import LORA_ROW_SQL, DirLoraStore, NoLoraStore

    if deps.lora_root is None:
        return NoLoraStore()

    def fetch(lora_id: str) -> Any:
        return repo.conn.execute(LORA_ROW_SQL, (lora_id,)).fetchone()

    return DirLoraStore(deps.lora_root, fetch, reload=deps.lora_reload)


class _Hooks:
    """run_loop hooks: the heartbeat follows the job (busy while a job runs, idle between jobs)."""

    def __init__(self, hb: Any) -> None:
        self.hb = hb

    def busy(self, job: dict[str, Any]) -> None:
        self.hb.set("busy", job.get("id"))

    def done(self, job: dict[str, Any], stop: Any = None) -> None:
        self.hb.set("idle")

    def idle(self, stop: Any) -> None:
        self.hb.touch()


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


def _reserve(pool: Pool, settings: CloudSettings) -> Decimal:
    """Media jobs keep a reserve (one worst-case clip of the configured engines) under the budget at claim time."""
    if pool.name != "media":
        return Decimal(0)
    from clipcart_worker.cloud import costs

    return costs.media_reserve_usd(settings.video_engine, settings.tts_engine, settings.talking_engine)


def _over_budget(repo: Any, settings: CloudSettings, reserve: Decimal = Decimal(0)) -> str | None:
    month = repo.spent_month() if hasattr(repo, "spent_month") else Decimal(0)
    return settings.over_budget(repo.spent_today(), month, reserve)


def drain(deps: DrainDeps) -> dict[str, Any]:
    global _WARM
    pool = deps.pool
    start = deps.clock()
    last_end = _CONTAINER["last_end"]
    out: dict[str, Any] = {"pool": pool.name, "status": None, "processed": 0, "loaded": False, "stop": None}
    repo: Any = None
    hb: Any = None
    try:
        try:
            settings = deps.settings()
            settings.require(*DB_KEYS, *S3_KEYS)
            settings.check_stage()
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

        if deps.breaker.is_paused():
            out["status"] = "paused"
            return out
        is_open, why = deps.breaker.is_open()
        if is_open:
            out.update(status="breaker_open", reason=why)
            return out
        if repo.runnable_count() == 0 and repo.next_due_within(pool.linger_s) is None:
            out["status"] = "empty"
            return out
        reserve = _reserve(pool, settings)
        if _over_budget(repo, settings, reserve) is not None:
            out["status"] = "over_budget"
            return out

        if deps.make_heartbeat is not None:
            try:
                hb = deps.make_heartbeat(settings, pool)
                hb.set("starting" if _WARM is None else "idle")
                hb.start()
            except Exception as exc:  # noqa: BLE001 - the badge never stops work
                emit("heartbeat_start_failed", level="warning", error=type(exc).__name__)
                hb = None

        cold_start_ms = 0
        if _WARM is None:
            t0 = deps.clock()
            res = deps.load()
            load_s = max(0.0, deps.clock() - t0)
            if isinstance(res, LoadError):
                deps.breaker.open(res.kind, BREAKER_WEIGHTS_S if res.kind == "weights_missing" else BREAKER_S)
                emit("model_load_failed", level="error", kind=res.kind, detail=res.msg[:300])
                if pool.gpu:
                    try:
                        repo.write_control("breaker_open", settings.stage)
                    except Exception:  # noqa: BLE001 - the sweep writes it again
                        pass
                out.update(status="load_failed", reason=res.kind)
                return out
            _WARM = Warm(res.engine, res.faces, CachingStorage(deps.make_storage(settings), REFERENCE_CACHE),
                         tts=res.tts, talker=res.talker, lipsync=res.lipsync, video_engines=dict(res.video_engines))
            repo.pending_load_s = load_s
            cold_start_ms = res.ms
            out["loaded"] = True
            out["loadMs"] = int(res.ms)
        if hb is not None:
            hb.set("idle")

        if pool.name == "media":
            engine, tts, talker, lipsync = _WARM.engine, _WARM.tts, _WARM.talker, _WARM.lipsync
            for eng in (engine, tts, talker, lipsync, *_WARM.video_engines.values()):
                if isinstance(eng, MeteredEngine):
                    eng.sink = repo  # this call's ledger gets the remote GPU / CPU rows
            rt = Runtime(repo=repo, storage=_WARM.storage, engine=None, faces=None, cold_start_ms=cold_start_ms,
                         gpu_type=engine_label(engine, pool.label), clock=deps.clock, alive=getattr(hb, "touch", None),
                         video_engine=engine, video_repo=lambda _rt: repo.video_repo(), tts_engine=tts,
                         talking_engine=talker, talking_gpu_type=engine_label(talker, pool.label),
                         lipsync_engine=lipsync, video_engines=_WARM.video_engines)
        else:
            rt = Runtime(repo=repo, storage=_WARM.storage, engine=_WARM.engine, faces=_WARM.faces,
                         cold_start_ms=cold_start_ms, deadline_s=SOFT_DEADLINE_S, gpu_type=pool.label, clock=deps.clock,
                         alive=getattr(hb, "touch", None), loras=lora_store(deps, repo))
        hooks = _Hooks(hb) if hb is not None else None
        while True:
            if deps.clock() - start > pool.drain_stop_s:
                out["stop"] = "drain_stop"
                break
            if deps.breaker.is_paused():
                out["stop"] = "paused"
                break
            if _over_budget(repo, settings, reserve) is not None:
                out["stop"] = "over_budget"
                break
            code = run_loop(rt, StopFlag(), once=True, sleep=deps.sleep, hooks=hooks)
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
                due = repo.next_due_within(pool.linger_s)
                remaining = pool.drain_stop_s - (deps.clock() - start)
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
        if hb is not None:
            try:  # warm until scaledown: the row stays `idle` and goes stale on its own (FRESH_S on the web)
                hb.detach()
            except Exception:  # noqa: BLE001
                pass
        if repo is not None:
            secs = overhead_seconds(start=start, end=end, last_end=last_end,
                                    charged=getattr(repo, "charged_seconds", 0.0), scaledown_s=pool.scaledown_s)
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
