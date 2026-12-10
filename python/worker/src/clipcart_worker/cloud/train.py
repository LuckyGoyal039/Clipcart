"""The body of the Modal function `train_worker`: ONE LoRA training per call, on one A10. GPU module.

Dependencies are injected (TrainDeps) and nothing here imports modal, so every path runs on fakes in the tests.

Flow:
1. settings (+ the stage check); the owner's kill switch -> paused; connect; breaker open -> breaker_open
2. peek the oldest waiting training (lora still queued); none -> idle
3. today's or this month's spend + that training's reserve > the budget -> over_budget (NOT claimed; the sweep fails it
   after TRAIN_QUEUE_TIMEOUT_MIN when the day never gets cheaper)
4. load the training models (a LoadError opens the TRAINING breaker, returns load_failed, claims nothing)
5. claim exactly that job; START (lora queued -> training); 0 rows -> the job is done {skipped: lora_gone}
6. photos = the lora's photo_ids still accepted and not held out; < MIN_TRAIN_PHOTOS -> NOT_ENOUGH_PHOTOS
7. download (the storage has get only: a training never uploads anything to S3), crop, train with progress
   every TRAIN_PROGRESS_MIN_S, heartbeat every TRAIN_HEARTBEAT_S, the soft deadline of the preset, and
   should_stop = "the lock or the lora is gone"
8. commit the Volume, then ONE transaction: lora ready (+ path, seconds, cost), job done, one ledger row.
   That transaction finding 0 rows (lost lock, lora deleted) deletes the file again and commits.
Failures are final (max_attempts 1): JobError -> lora failed with its code; TrainCanceled / LostLock -> the
file is deleted and only the ledger row is written. Every claimed attempt writes exactly one usage_events row
(kind train_lora): call wall seconds + the container boot (first call only) + the scaledown tail.
"""

from __future__ import annotations

import contextlib
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import ROUND_CEILING, Decimal
from pathlib import Path
from typing import Any

from clipcart_local.db import LostLock

from clipcart_worker.cloud.breaker import Breaker
from clipcart_worker.cloud.constants import (
    BOOT_OVERHEAD_S,
    BREAKER_S,
    BREAKER_WEIGHTS_S,
    LORA_MOUNT,
    PIPELINE,
    TRAIN_CPU_REQUEST,
    TRAIN_GPU,
    TRAIN_HEARTBEAT_S,
    TRAIN_MEMORY_MIB,
    TRAIN_PROGRESS_MIN_S,
    TRAIN_SCALEDOWN_S,
)
from clipcart_worker.cloud.logs import emit
from clipcart_worker.cloud.settings import DB_KEYS, S3_KEYS, CloudConfigError, CloudSettings
from clipcart_worker.cloud.train_sql import LoraGone, over_train_budget

_SIX = Decimal("0.000001")
_THREE = Decimal("0.001")
_CONTAINER: dict[str, bool] = {"booted": False}  # the first call of a container pays BOOT_OVERHEAD_S


def reset_container_state() -> None:
    _CONTAINER["booted"] = False


def rate() -> Decimal:
    from clipcart_core import pricing

    return pricing.expected_rate(TRAIN_GPU, TRAIN_CPU_REQUEST, Decimal(TRAIN_MEMORY_MIB) / Decimal(1024))


def ledger_for(seconds: float) -> dict[str, Any]:
    secs = Decimal(str(max(0.0, float(seconds)))).quantize(_THREE, rounding=ROUND_CEILING)
    return {"gpu": TRAIN_GPU, "secs": secs, "cost": (rate() * secs).quantize(_SIX, rounding=ROUND_CEILING)}


class GetOnlyStorage:
    """The training only reads photos. No `put`/`delete`: a LoRA or anything face-derived never reaches S3."""

    def __init__(self, inner: Any) -> None:
        self._get = inner.get

    def get(self, key: str) -> bytes:
        return self._get(key)


@dataclass(frozen=True)
class LoadFailed:
    kind: str  # weights_missing | load_failed
    msg: str = ""


def safe_load_components(models_dir: Path | None = None) -> Any:
    """The training models (CPU first; train_lora moves parts to the GPU). Never raises Exception."""
    try:
        from clipcart_core import weights
        from clipcart_core.lora.train import load_train_components

        d = Path(models_dir) if models_dir else weights.default_models_dir()
        status = weights.check_ready(d)
        if not status.ok:
            return LoadFailed("weights_missing", "; ".join(status.problems[:3]))
        return load_train_components(d)
    except Exception as exc:  # noqa: BLE001
        return LoadFailed("load_failed", type(exc).__name__)


def _make_repo(settings: CloudSettings) -> Any:
    from clipcart_worker.cloud.train_sql import connect_train_queue

    return connect_train_queue(settings.database_url, "clipcart-modal-train", settings.claim_email_like or None)


def _make_storage(settings: CloudSettings) -> Any:
    from clipcart_local.storage import S3Storage

    return GetOnlyStorage(S3Storage.from_settings(settings))


def _no_op() -> None:
    return None


@dataclass
class TrainDeps:
    breaker: Breaker
    settings: Callable[[], CloudSettings] = CloudSettings.from_environ
    make_repo: Callable[[CloudSettings], Any] = _make_repo
    make_storage: Callable[[CloudSettings], Any] = _make_storage
    load: Callable[[], Any] = safe_load_components
    train: Callable[..., Any] | None = None  # clipcart_core.lora.train.train_lora
    build_dataset: Callable[..., Any] | None = None  # clipcart_core.lora.dataset.build_dataset
    lora_root: Path = field(default_factory=lambda: Path(LORA_MOUNT))
    commit: Callable[[], Any] = _no_op  # modal Volume.commit
    clock: Callable[[], float] = time.monotonic
    device: str = "cuda"

    def __post_init__(self) -> None:
        if self.train is None:
            from clipcart_core.lora.train import train_lora

            self.train = train_lora
        if self.build_dataset is None:
            from clipcart_core.lora.dataset import build_dataset

            self.build_dataset = build_dataset


def default_deps(state: Any, commit: Callable[[], Any]) -> TrainDeps:
    return TrainDeps(breaker=Breaker(state), commit=commit)


class _Fail(Exception):
    def __init__(self, code: str, reason: str, message: str) -> None:
        super().__init__(f"{code}/{reason}")
        self.code, self.reason, self.message = code, reason, message


def train_once(deps: TrainDeps) -> dict[str, Any]:
    """One call of train_worker. Never raises Exception (BaseException propagates after the ledger row)."""
    from clipcart_core.errors import JobError
    from clipcart_core.lora.presets import MIN_TRAIN_PHOTOS, TrainConfig
    from clipcart_core.lora.train import TrainCanceled, remove_partials
    from clipcart_core.timing import Deadline
    from clipcart_local.loras import volume_path

    start = deps.clock()
    boot = 0 if _CONTAINER["booted"] else BOOT_OVERHEAD_S
    _CONTAINER["booted"] = True
    out: dict[str, Any] = {"status": None}
    repo: Any = None
    job: dict[str, Any] | None = None
    lora_id: str | None = None
    out_file: Path | None = None
    charged = False

    def seconds() -> float:
        return max(0.0, deps.clock() - start) + boot + TRAIN_SCALEDOWN_S

    def cleanup_file() -> None:
        if out_file is not None:
            remove_partials(out_file, final_too=True)
            with contextlib.suppress(Exception):
                deps.commit()

    try:
        try:
            settings = deps.settings()
            settings.require(*DB_KEYS, *S3_KEYS)
            settings.check_stage()  # a Secret of the other stage never touches a database
        except CloudConfigError as exc:
            emit("train_config_error", level="error", missing=exc.missing, invalid=exc.invalid)
            out["status"] = "config_error"
            return out
        if deps.breaker.is_paused():  # the owner's kill switch: no GPU, no claim
            out["status"] = "paused"
            return out
        repo = deps.make_repo(settings)
        # Training has its own breaker (key breaker:train): a training load failure never stops image generation.
        breaker = deps.breaker.for_pool("train")
        is_open, why = breaker.is_open()
        if is_open:
            out.update(status="breaker_open", reason=why)
            return out
        nxt = repo.waiting_train()
        if nxt is None:
            out["status"] = "idle"
            return out
        over = over_train_budget(repo, settings, nxt.reserve_usd)
        if over is not None:
            out.update(status="over_budget", budget=over, loraId=nxt.lora_id)
            return out
        components = deps.load()
        if isinstance(components, LoadFailed):
            breaker.open(components.kind, BREAKER_WEIGHTS_S if components.kind == "weights_missing" else BREAKER_S)
            emit("train_model_load_failed", level="error", kind=components.kind, detail=components.msg[:300])
            out.update(status="load_failed", reason=components.kind)
            return out
        job = repo.claim(nxt.job_id)
        if job is None:
            out["status"] = "raced"
            return out
        lora_id = nxt.lora_id
        out["loraId"] = lora_id
        lora = repo.start(lora_id)
        if lora is None:
            repo.skip(job, "lora_gone", ledger_for(seconds()))
            charged = True
            out["status"] = "skipped"
            return out
        cfg = TrainConfig.from_json(dict(lora["config"]))
        photos = repo.train_photos(lora)
        if len(photos) < MIN_TRAIN_PHOTOS:
            raise _Fail("NOT_ENOUGH_PHOTOS", "photos_removed",
                        f"Only {len(photos)} of the training photos are left; at least {MIN_TRAIN_PHOTOS} are needed.")
        storage = deps.make_storage(settings)
        try:
            blobs = [storage.get(p["storage_key"]) for p in photos]
        except Exception as exc:  # noqa: BLE001 - StorageError or a transport error
            emit("train_photo_download_failed", level="warning", error=type(exc).__name__)
            raise _Fail("STORAGE_ERROR", "photo_download_failed", "Could not read the training photos.") from None
        images = deps.build_dataset(blobs, [p.get("face_bbox") for p in photos], cfg.resolution)

        rel = volume_path(str(lora["user_id"]), lora["character_id"], lora_id)
        out_file = Path(deps.lora_root) / rel
        out_file.parent.mkdir(parents=True, exist_ok=True)
        lost = {"v": False}
        last = {"progress": deps.clock(), "beat": deps.clock()}

        def on_step(step: int, total: int, _loss: float) -> None:
            now = deps.clock()
            try:
                if now - last["beat"] >= TRAIN_HEARTBEAT_S:
                    repo.heartbeat(job)
                    last["beat"] = now
                if now - last["progress"] >= TRAIN_PROGRESS_MIN_S or step == total:
                    repo.progress(job, lora_id, step)
                    last["progress"] = now
            except LostLock:
                lost["v"] = True
            except Exception as exc:  # noqa: BLE001 - a progress write never fails a training
                emit("train_progress_failed", level="warning", error=type(exc).__name__)

        res = deps.train(components, images, cfg, out_file, device=deps.device, on_step=on_step,
                         should_stop=lambda: lost["v"], deadline=Deadline(cfg.soft_deadline_s, clock=deps.clock))
        deps.commit()
        led = ledger_for(seconds())
        result = {"pipeline": PIPELINE, "costUsd": str(led["cost"]), "gpuSeconds": str(led["secs"]),
                  "gpuType": TRAIN_GPU, "steps": int(res.steps_done), "sPerStep": round(float(res.s_per_step), 3),
                  "peakVramMb": res.peak_vram_mb, "finalLoss": round(float(res.final_loss), 6),
                  "fileBytes": int(res.file_bytes), "photoCount": len(photos)}
        # 0 rows (LostLock / LoraGone) -> the except below deletes the file again and commits
        repo.finish_ok(job, lora_id, path=rel, train_seconds=int(round(seconds())), cost=led["cost"],
                       result=result, ledger=led)
        charged = True
        out.update(status="ready", steps=int(res.steps_done))
        emit("lora_trained", loraId=lora_id, steps=int(res.steps_done), sPerStep=result["sPerStep"],
             peakVramMb=res.peak_vram_mb, costUsd=result["costUsd"])
        return out
    except (TrainCanceled, LostLock, LoraGone):
        cleanup_file()
        out["status"] = "lost"
        emit("train_lock_lost", level="warning", loraId=lora_id)
        return out
    except (JobError, _Fail) as exc:
        cleanup_file()
        code = exc.code.value if isinstance(exc, JobError) else exc.code
        _fail(repo, job, lora_id, code, exc.reason, exc.message, seconds(), out)
        charged = job is not None and out.get("status") == "failed"
        return out
    except Exception as exc:  # noqa: BLE001
        cleanup_file()
        emit("train_error", level="error", error=type(exc).__name__)
        _fail(repo, job, lora_id, "INTERNAL", "unexpected_remote", "An unexpected error occurred.", seconds(), out)
        charged = job is not None and out.get("status") == "failed"
        if out["status"] is None:
            out["status"] = "error"
        return out
    except BaseException:
        cleanup_file()
        raise
    finally:
        if repo is not None:
            if job is not None and not charged:
                try:
                    repo.charge_alone(job, ledger_for(seconds()))
                except Exception as exc:  # noqa: BLE001
                    emit("train_ledger_write_failed", level="error", error=type(exc).__name__)
            elif job is None and out.get("status") not in ("config_error",):
                try:  # a call that claimed nothing still booted (or kept) a GPU container
                    repo.charge_overhead(ledger_for(seconds()))
                except Exception as exc:  # noqa: BLE001
                    emit("train_overhead_charge_failed", level="error", error=type(exc).__name__)
            with contextlib.suppress(Exception):
                repo.close()
        emit("train_done", **{k: v for k, v in out.items() if k != "reason"})


def _fail(repo: Any, job: dict[str, Any] | None, lora_id: str | None, code: str, reason: str, message: str,
          secs: float, out: dict[str, Any]) -> None:
    if repo is None or job is None:
        out.update(status="error", code=code, reason=reason)
        return
    led = ledger_for(secs)
    try:
        repo.finish_fail(job, lora_id, code=code, reason=reason, message=message, train_seconds=int(round(secs)),
                         cost=led["cost"], result={"pipeline": PIPELINE, "costUsd": str(led["cost"]),
                                                   "gpuSeconds": str(led["secs"]), "gpuType": TRAIN_GPU},
                         ledger=led)
        out.update(status="failed", code=code, reason=reason)
    except LostLock:
        out.update(status="lost", code=code, reason=reason)
    emit("lora_failed", level="warning", loraId=lora_id, code=code, reason=reason)
