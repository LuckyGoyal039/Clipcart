"""The resumable run loop. It calls the SAME core run_job the workers call.

Per cell (subject, prompt, seed), every method runs, then the next cell starts. Before each cell
the guards are checked; a guard never stops in the middle of a cell, so the run always holds
complete cells (R5). Ctrl-C is the one exception: the image in flight is abandoned and the cell
stays incomplete; statistics skip incomplete cells and `resume` finishes them.

A stop leaves the run `paused` (exit code 3) and prints the resume command. The local ledger is
the source of truth; the database is written only by `sync`, after the run.
"""

from __future__ import annotations

import inspect
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any, Final, Protocol, TextIO

from clipcart_bench.config import RunConfig
from clipcart_bench.gpu import Watchdog
from clipcart_bench.ledger import Ledger, encode_vec, now_iso, read_state, write_state
from clipcart_bench.plan import Item, build_plan
from clipcart_bench.prompts import PromptSet, render
from clipcart_bench.scorers import OutputScorer
from clipcart_bench.store import BenchSubject
from clipcart_core import request as core_request
from clipcart_core.errors import ErrorCode
from clipcart_core.timing import Deadline

EXIT_DONE: Final[int] = 0
EXIT_PAUSED: Final[int] = 3
DEADLINE_S: Final[float] = 300.0
THUMB_SIDE: Final[int] = 256
THUMB_QUALITY: Final[int] = 70

RunJob = Callable[..., dict[str, Any]]


class ConfigMismatch(Exception):
    pass


def available_methods() -> tuple[str, ...]:
    """Face methods the installed core accepts (track B adds prompt_only)."""
    return tuple(getattr(core_request, "FACE_METHODS_AVAILABLE", ("instantid",)))


# --------------------------------------------------------------------------- executors
class Executor(Protocol):
    gpu_type: str
    cost_basis: str
    est_cost_per_image_usd: float

    def generate(self, raw: Mapping[str, Any], ref_bytes: bytes, request_id: str,
                 on_stage: Callable[[str, int], None] | None) -> dict[str, Any]: ...

    def empty_cache(self) -> None: ...


class LocalExecutor:
    """run_job in this process (laptop GPU, or CPU with fakes). `run_job_fn` defaults to core's."""

    def __init__(
        self,
        engine: Any,
        faces: Any,
        *,
        run_job_fn: RunJob | None = None,
        gpu_type: str = "cpu",
        deadline_s: float = DEADLINE_S,
        empty_cache_fn: Callable[[], None] | None = None,
        cost_basis: str = "local_gpu (RTX 4050 Laptop)",
    ) -> None:
        if run_job_fn is None:
            from clipcart_core.job import run_job

            run_job_fn = run_job
        self.engine = engine
        self.faces = faces
        self.run_job = run_job_fn
        self.gpu_type = gpu_type
        self.deadline_s = deadline_s
        self.empty_cache_fn = empty_cache_fn
        self.cost_basis = cost_basis
        self.est_cost_per_image_usd = 0.0
        try:
            self._has_index = "image_index" in inspect.signature(run_job_fn).parameters
        except (TypeError, ValueError):
            self._has_index = False

    def generate(self, raw, ref_bytes, request_id, on_stage):
        kw: dict[str, Any] = dict(
            engine=self.engine,
            faces=self.faces,
            request_id=request_id,
            cold_start_ms=0,
            gpu_type=self.gpu_type,
            deadline=Deadline(self.deadline_s),
            on_stage=on_stage,
            rate_usd_s=Decimal(0),
        )
        if self._has_index:
            kw["image_index"] = 0
        return self.run_job(dict(raw), ref_bytes, **kw)

    def empty_cache(self) -> None:
        if self.empty_cache_fn is not None:
            self.empty_cache_fn()


# --------------------------------------------------------------------------- guards
@dataclass(frozen=True)
class Guards:
    max_images: int | None = None
    max_cost_usd: float = 1.0
    max_minutes: float | None = None
    breaker: int = 3


@dataclass
class RunOutcome:
    status: str  # done | paused | failed
    exit_code: int
    stop_reason: str | None
    done: int
    new: int
    failed: int
    total: int
    resume_hint: str | None = None
    notes: list[str] = field(default_factory=list)

    def to_json(self) -> dict[str, Any]:
        return {
            "status": self.status, "exitCode": self.exit_code, "stopReason": self.stop_reason,
            "done": self.done, "new": self.new, "failed": self.failed, "total": self.total,
            "resume": self.resume_hint, "notes": self.notes,
        }


def worst_case_cost(n_images: int, per_image_usd: float) -> float:
    return round(n_images * per_image_usd, 6)


# --------------------------------------------------------------------------- runner
class Runner:
    def __init__(
        self,
        config: RunConfig,
        run_dir: Path,
        *,
        subjects: Sequence[BenchSubject],
        prompts: PromptSet,
        executor: Executor,
        scorer: OutputScorer,
        guards: Guards = Guards(),
        clock: Callable[[], float] = time.monotonic,
        out: TextIO | None = None,
        watchdog: Watchdog | None = None,
        warm_up: bool = True,
        resume_hint: str | None = None,
    ) -> None:
        self.config = config
        self.dir = Path(run_dir)
        self.subjects = {s.code: s for s in subjects}
        missing = set(config.subject_codes) - set(self.subjects)
        if missing:
            raise ValueError(f"subjects not loaded: {sorted(missing)}")
        self.prompts = prompts
        self.executor = executor
        self.scorer = scorer
        self.guards = guards
        self.clock = clock
        self.out = out if out is not None else sys.stderr
        self.watchdog = watchdog
        self.warm_up = warm_up
        self.resume_hint = resume_hint or f"clipcart-bench resume {config.name}"
        self.ledger = Ledger(self.dir)
        self.config_sha = config.config_sha256()
        # The floor compares every output with the refs of ALL loaded subjects except its own.
        self.others = {c: s.target.arcface_ref for c, s in self.subjects.items()}

    # ------------------------------------------------------------ state
    def _open_state(self) -> dict[str, Any]:
        sha = self.config.config_sha256()
        state = read_state(self.dir)
        if state is None:
            state = {
                "name": self.config.name,
                "config": self.config.model_dump(mode="json"),
                "configSha256": sha,
                "status": "running",
                "createdAt": now_iso(),
                "sessions": [],
                "gpuType": self.executor.gpu_type,
                "costBasis": self.executor.cost_basis,
            }
        elif state.get("configSha256") != sha:
            raise ConfigMismatch(
                f"run {self.config.name} was started with another config ({state.get('configSha256')} != {sha}); "
                "the commit, prompt set, subjects, calibration, models or settings changed. Start a new run name."
            )
        elif state.get("status") == "done":
            return state
        return state

    def raw_request(self, item: Item) -> dict[str, Any]:
        subj = self.subjects[item.cell.subject]
        bp = self.prompts.by_id(item.cell.prompt_id)
        return {
            "baseModel": item.base_model,
            "faceMethod": item.method,
            "prompt": render(subj.descriptor, bp.scene),
            "negativePrompt": self.prompts.negative_prompt,
            "numImages": 1,
            "seed": int(item.cell.seed),
            "settings": self.config.settings.to_camel(),
        }

    def _heartbeat(self, stage: str, progress: int) -> None:
        if self.watchdog is not None:
            self.watchdog.beat()

    def _generate(self, item: Item) -> dict[str, Any]:
        subj = self.subjects[item.cell.subject]
        rid = f"bench-{self.config.name}-{item.key}"
        outcome = self.executor.generate(self.raw_request(item), subj.target.reference_bytes, rid, self._heartbeat)
        err = outcome.get("error") or {}
        if outcome.get("status") == "failed" and err.get("code") == ErrorCode.GPU_OUT_OF_MEMORY.value:
            self.executor.empty_cache()
            outcome = self.executor.generate(self.raw_request(item), subj.target.reference_bytes, rid + "-retry",
                                             self._heartbeat)
            outcome["oomRetried"] = True
        return outcome

    def _record(self, item: Item, outcome: dict[str, Any], session: int) -> dict[str, Any]:
        subj = self.subjects[item.cell.subject]
        bp = self.prompts.by_id(item.cell.prompt_id)
        timings = outcome.get("timings") or {}
        rec: dict[str, Any] = {
            "v": 1,
            "key": item.key,
            "configSha256": self.config_sha,
            "subject": subj.code,
            "pool": subj.kind,
            "scope": subj.scope,
            "promptId": bp.id,
            "category": bp.category,
            "baseModel": item.base_model,
            "faceMethod": item.method,
            "seed": int(item.cell.seed),
            "cell": item.cell.index,
            "session": session,
            "at": now_iso(),
            "runMs": int(timings.get("runMs") or 0),
            "costUsd": 0.0,
            "oomRetried": bool(outcome.get("oomRetried")),
            "status": "failed",
            "errorCode": None,
            "image": None,
            "thumb": None,
            "faceDetected": False,
            "identityPass": False,
            "sfacePass": False,
            "arcface": None,
            "arcfaceRef": None,
            "sface": None,
            "clip": None,
            "clipEmb": None,
            "facePose": None,
            "kpsDist": None,
            "poseCopy": None,
            "otherScores": {},
        }
        if outcome.get("status") != "succeeded" or not outcome.get("imageWebp"):
            err = outcome.get("error") or {}
            rec["errorCode"] = str(err.get("code") or "INTERNAL")
            rec["errorReason"] = err.get("reason")
            return rec
        result = outcome["result"] or {}
        webp: bytes = outcome["imageWebp"]
        scores = self.scorer.score(webp, subj.target, self.others, bp.scene)
        rec["image"] = self.ledger.write_image(item.key, webp)
        rec["thumb"] = self.ledger.write_image(item.key, make_thumb(webp), thumb=True)
        rec["status"] = "succeeded"
        rec["costUsd"] = float(result.get("costUsd") or 0.0)
        rec["arcfaceRef"] = (result.get("scores") or {}).get("arcface")
        rec["imageSha256"] = (result.get("image") or {}).get("sha256")
        rec["warnings"] = list(result.get("warnings") or [])
        clip_emb = scores.pop("clipEmb", None)
        scores.pop("outputFaceCount", None)
        rec.update(scores)
        rec["clipEmb"] = encode_vec(clip_emb)
        return rec

    def _progress(self, k: int, total: int, started: float, new: int, item: Item, rec: dict[str, Any]) -> None:
        el = self.clock() - started
        per = el / max(1, new)
        eta = per * (total - k)
        tag = rec["status"] if rec["status"] == "failed" else f"arcface={rec['arcface']}"
        self.out.write(f"[{k}/{total}] {item.key} {tag} {per:.1f} s/img ETA {eta / 60:.1f} min\n")
        self.out.flush()

    # ------------------------------------------------------------ main loop
    def run(self) -> RunOutcome:
        state = self._open_state()
        done = self.ledger.load()
        alien = [k for k, r in done.items() if r.get("configSha256") not in (None, self.config_sha)]
        if alien:
            raise ConfigMismatch(f"{len(alien)} ledger lines were made with another config (e.g. {alien[0]}); "
                                 "start a new run name")
        self.ledger.clean_orphans()
        plan = build_plan(self.config)
        total = len(plan)
        if state.get("status") == "done" and len(done) >= total:
            return RunOutcome("done", EXIT_DONE, None, len(done), 0, _failed(done), total)
        session = len(state["sessions"]) + 1
        sess = {"n": session, "startedAt": now_iso(), "endedAt": None, "stopReason": None, "new": 0}
        state["sessions"].append(sess)
        state["status"] = "running"
        write_state(self.dir, state)

        started = self.clock()
        new = 0
        consecutive = 0
        stop: str | None = None
        cells: dict[int, list[Item]] = {}
        for it in plan:
            cells.setdefault(it.cell.index, []).append(it)
        pending_cells = [c for c in sorted(cells) if any(it.key not in done for it in cells[c])]
        cost = sum(float(r.get("costUsd") or 0.0) for r in done.values())
        per_img = float(self.executor.est_cost_per_image_usd)
        try:
            if self.warm_up and pending_cells:
                first = cells[pending_cells[0]][0]
                self.out.write("warm-up image (not recorded)...\n")
                self._generate(first)
                self._heartbeat("warmup", 100)
            for c in pending_cells:
                todo = [it for it in cells[c] if it.key not in done]
                g = self.guards
                if g.max_images is not None and len(done) + len(todo) > g.max_images:
                    stop = "max_images"
                    break
                if cost + per_img * len(todo) > g.max_cost_usd + 1e-12:
                    stop = "max_cost"
                    break
                if g.max_minutes is not None and (self.clock() - started) / 60.0 >= g.max_minutes:
                    stop = "max_minutes"
                    break
                for it in todo:
                    outcome = self._generate(it)
                    rec = self._record(it, outcome, session)
                    self.ledger.append(rec)
                    done[it.key] = rec
                    new += 1
                    cost += float(rec["costUsd"])
                    self._progress(len(done), total, started, new, it, rec)
                    consecutive = consecutive + 1 if rec["status"] == "failed" else 0
                    if consecutive >= g.breaker:
                        stop = "breaker"
                        break
                if stop:
                    break
        except KeyboardInterrupt:
            stop = "interrupted"
        finally:
            sess["endedAt"] = now_iso()
            sess["new"] = new
            sess["stopReason"] = stop
            complete = len(done) >= total and stop is None
            state["status"] = "done" if complete else "paused"
            if complete:
                state["finishedAt"] = now_iso()
            write_state(self.dir, state)
        failed = _failed(done)
        if stop is None:
            return RunOutcome("done", EXIT_DONE, None, len(done), new, failed, total)
        self.out.write(f"stopped ({stop}); resume with: {self.resume_hint}\n")
        return RunOutcome("paused", EXIT_PAUSED, stop, len(done), new, failed, total, self.resume_hint)


def _failed(done: Mapping[str, Mapping[str, Any]]) -> int:
    return sum(1 for r in done.values() if r.get("status") == "failed")


def make_thumb(webp: bytes, side: int = THUMB_SIDE, quality: int = THUMB_QUALITY) -> bytes:
    import io

    from PIL import Image

    with Image.open(io.BytesIO(webp)) as im:
        im = im.convert("RGB")
        im.thumbnail((side, side), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="WEBP", quality=quality)
    return buf.getvalue()
