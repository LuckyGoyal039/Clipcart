"""In-memory twin of the queue + ledger for the drain / sweep tests.

MemDB/MemConn   the tables the worker touches. MemConn executes the ledger statements of ledger_repo (matched
                by identity) on MemDB and snapshots/restores state per transaction (rollback).
MemPg           an in-memory PgRepo + QueueOps with the same rules as the SQL (scoping, locked_by guards).
FakeCloudRepo   class FakeCloudRepo(CloudRepo, MemPg): the REAL CloudRepo bookkeeping (attempt keys, load
                seconds, LostLock path) on top of MemPg.
SerialFakeFunction  a Modal Function with max_containers=1: inputs queue and run in order on one container.
"""

from __future__ import annotations

import copy
import fnmatch
import uuid
from contextlib import contextmanager
from datetime import timedelta
from decimal import Decimal
from typing import Any

from cloud_helpers import CHAR, PHOTO_KEY, USER, FakeClock, FakeCursor

from clipcart_local.db import LostLock
from clipcart_local.policy import Failure

from clipcart_worker.cloud import drain as drain_mod
from clipcart_worker.cloud import ledger_repo
from clipcart_worker.cloud.ledger_repo import CloudRepo
from clipcart_worker.cloud.constants import GPU_POOL, POOLS
from clipcart_worker.cloud.queue_sql import QueueOps


# ---------------------------------------------------------------------------- in-memory DB
class MemDB:
    def __init__(self, clock: FakeClock) -> None:
        self.clock = clock
        self.jobs: dict[str, dict[str, Any]] = {}
        self.generations: dict[str, dict[str, Any]] = {}
        self.photos: list[dict[str, Any]] = []
        self.images: dict[tuple[str, int], dict[str, Any]] = {}
        self.usage: list[dict[str, Any]] = []
        self.control: dict[str, Any] | None = None
        # "Try it free" guests: id -> {"is_anonymous": bool, "created_at": clock seconds, "email": str}
        self.users: dict[str, dict[str, Any]] = {}
        self.seq = 0

    def add_job(self, *, gen: dict[str, Any] | None = None, job: dict[str, Any] | None = None,
                due_in: float = -1.0, photo: bool = True, created_ago: float = 0.0) -> tuple[str, str]:
        self.seq += 1
        gid = str(uuid.uuid4())
        jid = str(uuid.uuid4())
        g = {
            "id": gid, "user_id": USER, "character_id": CHAR, "base_model": "sdxl", "face_method": "instantid",
            "prompt": "portrait photo of the person", "negative_prompt": None, "num_images": 1, "seed": 42,
            "settings": {"steps": 2, "width": 768, "height": 768, "guidanceScale": 5, "identityStrength": 0.8},
            "status": "queued", "stage": "queued", "progress": 0, "cost_usd": None, "gpu_type": None,
        }
        g.update(gen or {})
        self.generations[gid] = g
        j = {"id": jid, "type": "generate", "status": "waiting", "payload": {"generationId": gid}, "attempts": 0,
             "max_attempts": 3, "request_id": f"req-{self.seq}", "locked_by": None, "locked_at": None,
             "run_after": self.clock() + due_in, "created_at": self.clock() - created_ago + self.seq * 1e-3,
             "result": None, "last_error": None}
        j.update(job or {})
        self.jobs[jid] = j
        if photo and not any(p["character_id"] == CHAR for p in self.photos):
            self.photos.append({"id": "p1", "character_id": CHAR, "storage_key": PHOTO_KEY})
        return jid, gid

    def snapshot(self) -> tuple:
        return copy.deepcopy((self.jobs, self.generations, self.images, self.usage))

    def restore(self, snap: tuple) -> None:
        self.jobs, self.generations, self.images, self.usage = snap

    def job_rows(self, jid: str) -> list[dict[str, Any]]:
        return [u for u in self.usage if u["job_id"] == jid]

    def overhead_rows(self) -> list[dict[str, Any]]:
        return [u for u in self.usage if u["job_id"] is None]


class MemConn:
    """Executes ledger_repo's statements on MemDB (matched by identity) and snapshots per transaction."""

    def __init__(self, db: MemDB) -> None:
        self.db = db
        self.depth = 0
        self.log: list[dict[str, Any]] = []
        self.closed = False
        self.fail_on: dict[str, BaseException] = {}  # statement name -> exception (once)

    def _maybe_fail(self, name: str) -> None:
        exc = self.fail_on.pop(name, None)
        if exc is not None:
            raise exc

    def execute(self, sql: str, params: Any = None) -> FakeCursor:
        self.log.append({"sql": sql, "params": params, "depth": self.depth})
        db = self.db
        if sql is ledger_repo.INSERT_USAGE_SQL:
            self._maybe_fail("insert_usage")
            g = db.generations.get(str(params["gid"])) if params["gid"] else None
            db.usage.append({"user_id": g["user_id"] if g else None, "job_id": str(params["job"]),
                             "kind": params["kind"], "gpu_type": params["gpu"],
                             "gpu_seconds": Decimal(params["secs"]), "cost_usd": Decimal(params["cost"]),
                             "at": db.clock()})
        elif sql is ledger_repo.INSERT_OVERHEAD_SQL:
            self._maybe_fail("insert_overhead")
            db.usage.append({"user_id": None, "job_id": None, "kind": params["kind"], "gpu_type": params["gpu"],
                             "gpu_seconds": Decimal(params["secs"]), "cost_usd": Decimal(params["cost"]),
                             "at": db.clock()})
        elif sql is ledger_repo.SET_GENERATION_COST_SQL:
            rows = db.job_rows(str(params["job"]))
            g = db.generations.get(str(params["gid"]))
            if g is not None:
                g["cost_usd"] = sum((r["cost_usd"] for r in rows), Decimal(0))
        elif sql is ledger_repo.SET_JOB_RESULT_COST_SQL:
            rows = db.job_rows(str(params["job"]))
            j = db.jobs[str(params["job"])]
            j["result"] = {**(j.get("result") or {}),
                           "costUsd": str(sum((r["cost_usd"] for r in rows), Decimal(0))),
                           "gpuSeconds": str(sum((r["gpu_seconds"] for r in rows), Decimal(0))),
                           "gpuType": params["gpu"], "pipeline": params["pipeline"]}
        elif sql.strip().startswith("SET application_name"):
            pass
        else:
            raise AssertionError(f"MemConn got unexpected SQL: {sql[:80]!r}")
        return FakeCursor()

    @contextmanager
    def transaction(self):
        snap = self.db.snapshot()
        self.depth += 1
        try:
            yield
        except BaseException:
            self.db.restore(snap)
            raise
        finally:
            self.depth -= 1

    def close(self) -> None:
        self.closed = True


class MemPg(QueueOps):
    """In-memory PgRepo + QueueOps with the same rules as the SQL (scoping, locked_by guards, backoff)."""

    def __init__(self, conn: MemConn, worker_id: str | None = None, schema: str = "public", pool: Any = GPU_POOL,
                 email_like: str | None = None) -> None:
        super().__init__(conn, worker_id, schema, pool=pool, email_like=email_like)
        self.fail_claim: BaseException | None = None

    @property
    def db(self) -> MemDB:
        return self.conn.db

    def _now(self) -> float:
        return self.db.clock()

    # ---- PgRepo surface
    def missing_tables(self) -> list[str]:
        return []

    def claim(self) -> dict[str, Any] | None:
        if self.fail_claim is not None:
            exc, self.fail_claim = self.fail_claim, None
            raise exc
        now = self._now()
        ready = [j for j in self.db.jobs.values()
                 if j["type"] in self.pool.types and j["status"] == "waiting" and j["run_after"] <= now]
        if not ready:
            return None
        j = min(ready, key=lambda r: r["created_at"])
        j.update(status="running", locked_by=self.worker_id, locked_at=now, attempts=j["attempts"] + 1)
        return copy.deepcopy(j)

    def load_generation(self, gid: str) -> dict[str, Any] | None:
        g = self.db.generations.get(str(gid))
        return copy.deepcopy(g) if g else None

    def reference_photo(self, character_id: Any) -> dict[str, Any] | None:
        return next((dict(p) for p in self.db.photos if p["character_id"] == character_id), None)

    def mark_started(self, gid: Any, stage: str, progress: int) -> None:
        g = self.db.generations[str(gid)]
        if g["status"] in ("queued", "running"):
            g.update(status="running", stage=stage, progress=progress)

    def write_progress(self, gid: Any, stage: str, progress: int) -> None:
        g = self.db.generations[str(gid)]
        if g["status"] == "running":
            g.update(stage=stage, progress=progress)

    def _own(self, job: dict[str, Any]) -> dict[str, Any]:
        j = self.db.jobs.get(str(job["id"]))
        if j is None or j["status"] != "running" or j["locked_by"] != self.worker_id:
            raise LostLock(job["id"])
        return j

    def saved_images(self, gid: Any) -> dict[int, dict[str, Any]]:
        return {pos: dict(row) for (g, pos), row in sorted(self.db.images.items()) if g == str(gid)}

    def save_image(self, job, generation_id, image) -> None:
        """Same rules as PgRepo.save_image: lock check + heartbeat (locked_at) + upsert, in one transaction."""
        with self.conn.transaction():
            j = self._own(job)
            j["locked_at"] = self._now()
            j["heartbeats"] = j.get("heartbeats", 0) + 1
            if str(generation_id) not in self.db.generations:
                raise LostLock(job["id"])  # the generation was deleted while it ran (FK violation in SQL)
            self.db.images[(str(generation_id), image["position"])] = dict(image)

    def finish_success(self, job, gen, stats, partial: Failure | None = None) -> bool:
        with self.conn.transaction():
            j = self._own(job)
            j.update(status="done", result=copy.deepcopy(stats["jobResult"]),
                     last_error=partial.last_error if partial else None)
            self.db.generations[str(gen["id"])].update(
                status="succeeded", stage="done", progress=100, run_ms=stats["runMs"],
                cold_start_ms=stats["coldStartMs"], gpu_type=stats["gpuType"], cost_usd=Decimal(0),
                error_code=partial.code if partial else None, error_message=partial.message if partial else None)
        return True

    def finish_failure(self, job, generation_id, failure: Failure, retry_delay: timedelta | None) -> str:
        with self.conn.transaction():
            j = self._own(job)
            if retry_delay is not None:
                j.update(status="waiting", run_after=self._now() + retry_delay.total_seconds(), locked_by=None,
                         locked_at=None, last_error=failure.last_error)
                status = "waiting"
            else:
                j.update(status="failed", last_error=failure.last_error,
                         result={"error": {"code": failure.code, "reason": failure.reason}})
                status = "failed"
            if generation_id is not None:
                g = self.db.generations[str(generation_id)]
                if g["status"] in ("queued", "running"):
                    if status == "waiting":
                        g.update(status="queued", stage="queued", progress=0)
                    else:
                        g.update(status="failed", error_code=failure.code, error_message=failure.message)
        return status

    def finish_skipped(self, job, why: str) -> None:
        j = self.db.jobs.get(str(job["id"]))
        if j and j["status"] == "running" and j["locked_by"] == self.worker_id:
            j.update(status="done", result={"skipped": why})

    def release(self, job, generation_id=None) -> None:
        if generation_id is None and job.get("type", "generate") == "generate":
            generation_id = (job.get("payload") or {}).get("generationId")
        with self.conn.transaction():
            j = self.db.jobs.get(str(job["id"]))
            if j and j["status"] == "running" and j["locked_by"] == self.worker_id:
                j.update(status="waiting", run_after=self._now(), locked_by=None, locked_at=None,
                         attempts=max(0, j["attempts"] - 1))
            if generation_id is not None:
                g = self.db.generations[str(generation_id)]
                if g["status"] == "running":
                    g.update(status="queued", stage="queued", progress=0)

    def reset_stale(self, host_prefix: str, older_than: timedelta = timedelta(minutes=10)) -> list[dict[str, Any]]:
        now = self._now()
        out = []
        for j in self.db.jobs.values():
            if (j["status"] == "running" and j["type"] in self.pool.types and (j["locked_by"] or "").startswith(host_prefix)
                    and j["locked_at"] is not None and j["locked_at"] < now - older_than.total_seconds()):
                ok = j["attempts"] < j["max_attempts"]
                j.update(status="waiting" if ok else "failed", run_after=now, locked_by=None, locked_at=None,
                         last_error="WORKER_CRASHED/worker_lost: the worker stopped while running this job.")
                g = self.db.generations.get(j["payload"].get("generationId"))
                if g and g["status"] in ("queued", "running"):
                    if ok:
                        g.update(status="queued", stage="queued", progress=0)
                    else:
                        g.update(status="failed", error_code="WORKER_CRASHED")
                out.append({"id": j["id"], "status": j["status"], "payload": j["payload"]})
        return out

    # ---- QueueOps surface
    def runnable_count(self) -> int:
        now = self._now()
        return sum(1 for j in self.db.jobs.values()
                   if j["type"] in self.pool.types and j["status"] == "waiting" and j["run_after"] <= now)

    def next_due_within(self, seconds: float) -> float | None:
        now = self._now()
        due = [j["run_after"] for j in self.db.jobs.values()
               if j["type"] in self.pool.types and j["status"] == "waiting" and j["run_after"] <= now + seconds]
        return max(0.0, min(due) - now) if due else None

    def spent_today(self) -> Decimal:
        return sum((u["cost_usd"] for u in self.db.usage), Decimal(0)) + getattr(self, "extra_spent", Decimal(0))

    def spent_month(self) -> Decimal:
        return self.spent_today() + getattr(self, "extra_spent_month", Decimal(0))

    def runnable_by_pool(self) -> dict[str, int]:
        now = self._now()
        out = {}
        for p in POOLS:
            out[p.name] = sum(1 for j in self.db.jobs.values()
                              if j["type"] in p.types and j["status"] == "waiting" and j["run_after"] <= now)
        return out

    def for_pool(self, pool: Any) -> MemPg:
        other = MemPg(self.conn, pool=pool)
        return other

    def fail_overdue_analyze(self, minutes: int = 30) -> list[str]:
        now = self._now()
        out = []
        for j in self.db.jobs.values():
            if j["status"] == "waiting" and j["type"] == "analyze_photos" and j["run_after"] < now - minutes * 60:
                j.update(status="failed", result={"error": {"code": "TIMEOUT", "reason": "queue_timeout"}})
                out.append(j["id"])
        return out

    def fail_overdue_videos(self, minutes: int = 30) -> list[str]:
        now = self._now()
        out = []
        for j in self.db.jobs.values():
            if (j["status"] == "waiting" and j["type"] in ("generate_video", "generate_talking")
                    and j["run_after"] < now - minutes * 60):
                j.update(status="failed", result={"error": {"code": "TIMEOUT", "reason": "queue_timeout"}})
                out.append(j["id"])
        return out

    def fail_waiting(self, why: tuple[str, str, str], types: tuple[str, ...]) -> list[str]:
        code = why[0]
        out = []
        for j in self.db.jobs.values():
            if j["status"] == "waiting" and j["type"] in types:
                j.update(status="failed", result={"error": {"code": code, "reason": why[1]}})
                g = self.db.generations.get((j["payload"] or {}).get("generationId"))
                if g and g["status"] == "queued":
                    g.update(status="failed", error_code=code)
                out.append(j["id"])
        return out

    def delete_expired_guests(self, hours: int = 24, limit: int = 200) -> list[str]:
        now = self._now()
        old = sorted((u["created_at"], uid) for uid, u in self.db.users.items()
                     if u.get("is_anonymous") and u["created_at"] < now - hours * 3600
                     and (not self.email_like or fnmatch.fnmatchcase(u.get("email", ""), self.email_like.replace("%", "*"))))
        out = [uid for _, uid in old[:limit]]
        gone_gens = {gid for gid, g in self.db.generations.items() if g["user_id"] in out}
        for jid in [j for j, job in self.db.jobs.items() if (job["payload"] or {}).get("generationId") in gone_gens]:
            del self.db.jobs[jid]
        for gid in gone_gens:
            del self.db.generations[gid]
        for uid in out:
            del self.db.users[uid]
        return out

    def write_control(self, paused_reason: str | None, stage: str = "") -> None:
        self.db.control = {"state": "paused" if paused_reason else "idle", "pausedReason": paused_reason,
                           "stage": stage}

    def fail_overdue(self, minutes: int) -> list[str]:
        now = self._now()
        out = []
        for j in self.db.jobs.values():
            if j["status"] == "waiting" and j["type"] == "generate" and j["run_after"] < now - minutes * 60:
                j.update(status="failed", result={"error": {"code": "TIMEOUT", "reason": "queue_timeout"}},
                         last_error="TIMEOUT/queue_timeout: ...")
                g = self.db.generations.get(j["payload"].get("generationId"))
                if g and g["status"] == "queued":
                    g.update(status="failed", error_code="TIMEOUT")
                out.append(j["id"])
        return out


class FakeCloudRepo(CloudRepo, MemPg):
    """The real CloudRepo ledger bookkeeping over MemPg (MRO: FakeCloudRepo, CloudRepo, MemPg, QueueOps, PgRepo)."""

    def __init__(self, db: MemDB, worker_id: str = "modal:ta-test:1", pool: Any = GPU_POOL) -> None:
        CloudRepo.__init__(self, MemConn(db), worker_id, clock=db.clock, pool=pool)
        self.fail_claim = None
        self.extra_spent = Decimal(0)


class SerialFakeFunction:
    """A Modal Function with max_containers=1: spawn() queues an input; run_all() runs the inputs one at a time
    on ONE container (module state survives between inputs, like a warm Modal container)."""

    def __init__(self, deps_factory: Any) -> None:
        self.deps_factory = deps_factory
        self.queue: list[int] = []
        self.results: list[dict[str, Any]] = []
        self.containers = 0
        self.max_concurrent = 0
        self._running = 0

    def spawn(self) -> None:
        self.queue.append(len(self.queue) + len(self.results) + 1)

    def run_all(self) -> list[dict[str, Any]]:
        if self.containers == 0:
            drain_mod.reset_container_state()
            self.containers = 1
        while self.queue:
            self.queue.pop(0)
            self._running += 1
            self.max_concurrent = max(self.max_concurrent, self._running)
            try:
                self.results.append(drain_mod.drain(self.deps_factory()))
            finally:
                self._running -= 1
        return self.results
