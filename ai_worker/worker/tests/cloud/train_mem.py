"""In-memory twin of train_sql.TrainQueue for the M4 training tests (same rules: claim scoped by type, every
write after the claim scoped by locked_by, the lora row moves queued -> training -> ready/failed)."""

from __future__ import annotations

import uuid
from decimal import Decimal
from typing import Any

from clipcart_local.db import LostLock

from clipcart_worker.cloud.train_sql import LoraGone, WaitingTrain

USER = "user-1"
CHAR = "11111111-1111-4111-8111-111111111111"


class MemTrain:
    def __init__(self, worker_id: str = "modal-train:t:1") -> None:
        self.worker_id = worker_id
        self.jobs: dict[str, dict[str, Any]] = {}
        self.loras: dict[str, dict[str, Any]] = {}
        self.photos: dict[str, dict[str, Any]] = {}
        self.usage: list[dict[str, Any]] = []
        self.spent = Decimal(0)
        self.progress_calls: list[tuple[float, int]] = []
        self.heartbeats: list[float] = []
        self.closed = 0
        self.clock: Any = None
        self.fail: dict[str, BaseException] = {}  # method name -> exception (once)

    def _maybe(self, name: str) -> None:
        exc = self.fail.pop(name, None)
        if exc is not None:
            raise exc

    # ------------------------------------------------------------------ seeding
    def add(self, *, n_photos: int = 10, holdout: int = 2, preset: str = "quick", reserve: str = "0.508011",
            config: dict[str, Any] | None = None) -> tuple[str, str]:
        lid, jid = str(uuid.uuid4()), str(uuid.uuid4())
        ids = []
        for i in range(n_photos):
            pid = str(uuid.uuid4())
            self.photos[pid] = {"id": pid, "character_id": CHAR, "storage_key": f"u/{USER}/c/{CHAR}/photos/{pid}.png",
                                "face_bbox": {"x": 10, "y": 10, "w": 100, "h": 100}, "status": "accepted",
                                "role": "holdout" if i < holdout else "train"}
            ids.append(pid)
        cfg = {"preset": preset, "steps": 4, "resolution": 64, "rank": 4, "alpha": 4, "learningRate": 1e-4,
               "warmupSteps": 1, "seed": 7, "triggerWord": "ohwx", "softDeadlineS": 1200, "baseModel": "sdxl",
               "reserveUsd": reserve}
        cfg.update(config or {})
        self.loras[lid] = {"id": lid, "character_id": CHAR, "preset": preset, "config": cfg, "photo_ids": ids,
                           "trigger_word": "ohwx", "base_model": "sdxl", "total_steps": cfg["steps"], "step": None,
                           "status": "queued", "user_id": USER}
        self.jobs[jid] = {"id": jid, "type": "train_lora", "status": "waiting", "attempts": 0, "max_attempts": 1,
                          "payload": {"loraId": lid, "characterId": CHAR, "userId": USER}, "locked_by": None,
                          "result": None, "last_error": None}
        return jid, lid

    # ------------------------------------------------------------------ TrainQueue surface
    def waiting_train(self) -> WaitingTrain | None:
        self._maybe("waiting_train")
        for j in self.jobs.values():
            lora = self.loras.get(j["payload"]["loraId"])
            if j["type"] == "train_lora" and j["status"] == "waiting" and lora and lora["status"] == "queued":
                return WaitingTrain(j["id"], lora["id"], lora["preset"], Decimal(str(lora["config"]["reserveUsd"])))
        return None

    def running_train_count(self) -> int:
        return sum(1 for j in self.jobs.values() if j["type"] == "train_lora" and j["status"] == "running")

    def spent_today(self) -> Decimal:
        self._maybe("spent_today")
        return self.spent + sum((u["cost"] for u in self.usage), Decimal(0))

    def claim(self, job_id: str) -> dict[str, Any] | None:
        j = self.jobs.get(job_id)
        if not j or j["type"] != "train_lora" or j["status"] != "waiting":
            return None
        j.update(status="running", locked_by=self.worker_id, attempts=j["attempts"] + 1)
        return dict(j)

    def start(self, lora_id: str) -> dict[str, Any] | None:
        lora = self.loras.get(lora_id)
        if not lora or lora["status"] != "queued":
            return None
        lora.update(status="training", step=0)
        return dict(lora)

    def _own(self, job: dict[str, Any]) -> dict[str, Any]:
        j = self.jobs[job["id"]]
        if j["status"] != "running" or j["locked_by"] != self.worker_id:
            raise LostLock(job["id"])
        return j

    def _charge(self, job: dict[str, Any] | None, ledger: dict[str, Any]) -> None:
        self.usage.append({"job_id": job["id"] if job else None, "kind": "train_lora", "secs": ledger["secs"],
                           "cost": ledger["cost"], "gpu": ledger["gpu"]})

    def skip(self, job, why, ledger=None) -> None:
        self._own(job).update(status="done", result={"skipped": why})
        if ledger:
            self._charge(job, ledger)

    def train_photos(self, lora) -> list[dict[str, Any]]:
        return [dict(self.photos[i]) for i in lora["photo_ids"]
                if i in self.photos and self.photos[i]["status"] == "accepted" and self.photos[i]["role"] != "holdout"]

    def heartbeat(self, job) -> None:
        self._own(job)
        self.heartbeats.append(self.clock() if self.clock else 0.0)

    def progress(self, job, lora_id, step) -> None:
        self._maybe("progress")
        self._own(job)
        lora = self.loras.get(lora_id)
        if not lora or lora["status"] != "training":
            raise LostLock(job["id"])
        lora["step"] = step
        self.progress_calls.append((self.clock() if self.clock else 0.0, step))

    def finish_ok(self, job, lora_id, *, path, train_seconds, cost, result, ledger) -> None:
        self._maybe("finish_ok")
        j = self._own(job)
        lora = self.loras.get(lora_id)
        if not lora or lora["status"] != "training":
            raise LoraGone(lora_id)
        j.update(status="done", result=result)
        lora.update(status="ready", step=lora["total_steps"], volume_path=path, train_seconds=train_seconds,
                    cost_usd=Decimal(cost).quantize(Decimal("0.0001"), rounding="ROUND_CEILING"))
        self._charge(job, ledger)

    def finish_fail(self, job, lora_id, *, code, reason, message, train_seconds, cost, result, ledger) -> None:
        j = self._own(job)
        j.update(status="failed", last_error=f"{code}/{reason}: {message}", result={**result, "error": {"code": code, "reason": reason}})
        if lora_id and lora_id in self.loras and self.loras[lora_id]["status"] in ("queued", "training"):
            self.loras[lora_id].update(status="failed", error_code=code, error_message=message)
        self._charge(job, ledger)

    def charge_alone(self, job, ledger) -> None:
        self._charge(job, ledger)

    def charge_overhead(self, ledger) -> None:
        self._charge(None, ledger)

    def close(self) -> None:
        self.closed += 1
