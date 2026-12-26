"""Laptop sweeper: cleans up after crashed workers, old uploads and deleted users.

Steps (each in its own try, with its own short-lived DB connection, so one failure never skips the next):
- stuck            running `generate` jobs whose worker is gone (or hit the 90-minute ceiling) go back
                   to waiting, or to failed when out of attempts (the same writes as PgRepo.reset_stale)
- overdue          waiting `generate` jobs older than 30 minutes fail with TIMEOUT (Modal's rule, verbatim)
- stuck_videos     the `stuck` rule for running `generate_video` jobs (back to waiting / failed, video re-queued)
- pending_uploads  photo rows still `pending_upload` after a day: delete the object, then the row
- heartbeats       worker_heartbeats rows not seen for 7 days
- orphans          stored files under u/ whose row (or whole user) is gone (see `sweep_orphans`); knows the
                   photo, generation and video (vid/) key layouts. Face match photos (fm/) are temporary: any
                   older than 1 h is deleted in every mode (the worker deletes them after scoring; this is the backstop)

CLI: `clipcart-local-sweep [all|jobs|uploads|orphans]`. It is a DRY RUN unless `--apply` (DB steps run in a
transaction that is rolled back; nothing is deleted from storage). Orphan files are deleted only with
`--apply --delete`. Exit codes: 0 ok, 2 orphan breaker tripped, 3 config error, 6 a step errored.

The worker runs it too (IdleSweeper): stuck/overdue/uploads/heartbeats at startup and every 10 minutes while
idle, and at most once a day the orphan pass in "timer" mode, which deletes only files of users that no longer
exist (the automatic backstop for account deletion). Files of users who still exist are only ever deleted by a
person running the CLI with --delete.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Protocol

from clipcart_core.log import get_logger

from clipcart_local import sweeper_sql as Q

log = get_logger(component="clipcart-local-sweeper")

EXIT_OK = 0
EXIT_BREAKER = 2
EXIT_CONFIG = 3
EXIT_STEP_ERROR = 6

DB_STEPS = ("stuck", "overdue", "pending_uploads", "heartbeats", "stuck_videos")
GROUPS = {
    "all": DB_STEPS + ("orphans",),
    "jobs": ("stuck", "overdue", "stuck_videos"),
    "uploads": ("pending_uploads",),
    "orphans": ("orphans",),
}

# ------------------------------------------------------------------ storage keys
UID = r"[A-Za-z0-9_-]{8,64}"
ID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
# Every key the app and the workers write under u/. Anything else is "unknown" and is never deleted.
KEY_OWNERS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(rf"^u/(?P<user>{UID})/c/(?P<char>{ID})/photos/(?P<photo>{ID})(-thumb)?\.[a-z0-9]{{2,5}}$"), "photo"),
    (re.compile(rf"^u/(?P<user>{UID})/c/(?P<char>{ID})/gen/(?P<gen>{ID})/[0-3](-thumb)?\.webp$"), "generation"),
    # A generation with no character (plain text-to-image): no `char` part, its row has character_id NULL.
    (re.compile(rf"^u/(?P<user>{UID})/gen/(?P<gen>{ID})/[0-3](-thumb)?\.webp$"), "generation"),
    (re.compile(rf"^u/(?P<user>{UID})/c/(?P<char>{ID})/vid/(?P<video>{ID})/(video\.mp4|poster(-thumb)?\.webp)$"), "video"),
    # A video with no character (a story script): no `char` part, its row has character_id NULL. Its rendered
    # scenes (parts/, kept for a retry to resume from) are deleted by the job; a deleted row's leftovers go here.
    (re.compile(rf"^u/(?P<user>{UID})/vid/(?P<video>{ID})/"
                r"(video\.mp4|poster(-thumb)?\.webp|parts/[0-9]{3}-[0-9a-f]{16}-[owf][spn]\.mp4)$"), "video"),
    # The Face match game's two uploads (apps/web/src/server/storage.ts keys.faceMatch): temporary, never looked up.
    (re.compile(rf"^u/(?P<user>{UID})/fm/(?P<compare>{ID})/[ab]\.(jpg|png|webp)$"), "face_match"),
]
# Face match photos live at most this long: the worker deletes them after scoring, the orphan pass after this.
FACE_MATCH_TTL = timedelta(hours=1)

ORPHAN_GRACE = timedelta(hours=24)
ORPHAN_MAX_LIST = 20_000
ORPHAN_MAX_DELETE = 500
BREAKER_MIN = 20
BREAKER_RATIO = 0.5
LOOKUP_BATCH = 500
SAMPLE_KEYS = 10


def parse_key(key: str) -> tuple[str, dict[str, str]] | None:
    """(owner kind, named parts) for a known key layout, else None."""
    for rx, kind in KEY_OWNERS:
        m = rx.fullmatch(key)  # not match(): `$` would also accept a key ending in a newline
        if m:
            return kind, m.groupdict()
    return None


class ListableStorage(Protocol):
    def list_prefix(self, prefix: str, max_keys: int) -> Iterable[dict[str, Any]]: ...

    def delete(self, key: str) -> None: ...


# ------------------------------------------------------------------ DB access
class _Rollback(Exception):
    """Raised inside a dry-run transaction so psycopg rolls it back."""


class SweepRepo:
    """All SQL the sweeper runs, on one short-lived connection. `apply=False` rolls every write back."""

    def __init__(self, conn: Any, me: str) -> None:
        self.conn = conn
        self.me = me

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass

    def _tx(self, apply: bool, fn: Callable[[], Any]) -> Any:
        out: list[Any] = []
        try:
            with self.conn.transaction():
                out.append(fn())
                if not apply:
                    raise _Rollback
        except _Rollback:
            pass
        return out[0]

    def has_heartbeats(self) -> bool:
        return self.conn.execute(Q.HEARTBEATS_TABLE_SQL).fetchone()["r"] is not None

    def reset_stuck(self, apply: bool) -> list[dict[str, Any]]:
        sql = Q.STUCK_SQL if self.has_heartbeats() else Q.STUCK_SQL_NO_HB

        def run() -> list[dict[str, Any]]:
            rows = self.conn.execute(sql, {"me": self.me}).fetchall()
            for r in rows:
                # A malformed generationId (not a UUID) would abort the whole transaction on the uuid cast: the job
                # is still reset or failed, only its generation update is skipped (same rule as fail_overdue).
                gid = _generation_id(r["payload"])
                if not gid:
                    continue
                self.conn.execute(Q.REQUEUE_GENERATION_SQL if r["status"] == "waiting" else Q.FAIL_GENERATION_SQL, (gid,))
            return rows

        return self._tx(apply, run)

    def reset_stuck_videos(self, apply: bool) -> list[dict[str, Any]]:
        sql = Q.STUCK_VIDEO_SQL if self.has_heartbeats() else Q.STUCK_VIDEO_SQL_NO_HB

        def run() -> list[dict[str, Any]]:
            rows = self.conn.execute(sql, {"me": self.me}).fetchall()
            for r in rows:
                vid = _uuid_of(r["payload"], "videoId")  # a malformed id would abort the transaction on the cast
                if not vid:
                    continue
                self.conn.execute(Q.REQUEUE_VIDEO_SQL if r["status"] == "waiting" else Q.FAIL_VIDEO_SQL, (vid,))
            return rows

        return self._tx(apply, run)

    def fail_overdue(self, apply: bool) -> list[str]:
        err = f"{Q.QUEUE_TIMEOUT_CODE}/{Q.QUEUE_TIMEOUT_REASON}: {Q.QUEUE_TIMEOUT_MESSAGE}"
        result = json.dumps({"error": {"code": Q.QUEUE_TIMEOUT_CODE, "reason": Q.QUEUE_TIMEOUT_REASON}})

        def run() -> list[str]:
            rows = self.conn.execute(
                Q.FAIL_OVERDUE_JOBS_SQL, {"mins": Q.QUEUE_TIMEOUT_MIN, "err": err, "result": result}
            ).fetchall()
            gids = [g for g in (_generation_id(r.get("payload")) for r in rows) if g]
            if gids:
                self.conn.execute(
                    Q.FAIL_OVERDUE_GENERATIONS_SQL, {"code": Q.QUEUE_TIMEOUT_CODE, "msg": Q.QUEUE_TIMEOUT_MESSAGE, "ids": gids}
                )
            return [str(r["id"]) for r in rows]

        return self._tx(apply, run)

    def sweep_pending_uploads(self, storage: Any, apply: bool, sample: list[str]) -> dict[str, int]:
        """Delete the object first, then the row; a failed object delete keeps the row for the next run."""
        out = {"found": 0, "deleted": 0, "storageErrors": 0}
        with self.conn.transaction():
            rows = self.conn.execute(Q.PENDING_UPLOADS_SQL).fetchall()
            out["found"] = len(rows)
            for r in rows:
                if len(sample) < SAMPLE_KEYS:
                    sample.append(r["storage_key"])
                if not apply:
                    continue
                try:
                    storage.delete(r["storage_key"])
                except Exception as exc:  # noqa: BLE001 - keep the row; retried next run
                    out["storageErrors"] += 1
                    log.warning("pending_upload_object_delete_failed", photoId=str(r["id"]), error=type(exc).__name__)
                    continue
                out["deleted"] += self.conn.execute(Q.DELETE_PENDING_UPLOAD_SQL, (r["id"],)).rowcount
        return out

    def prune_heartbeats(self, apply: bool) -> int | None:
        if not self.has_heartbeats():
            return None
        return self._tx(apply, lambda: self.conn.execute(Q.PRUNE_HEARTBEATS_SQL).rowcount)

    # orphans (read-only lookups)
    def user_count(self) -> int:
        return int(self.conn.execute(Q.USER_COUNT_SQL).fetchone()["n"])

    def existing_users(self, ids: list[str]) -> set[str]:
        return {r["id"] for r in self.conn.execute(Q.USERS_EXIST_SQL, (ids,)).fetchall()}

    def existing_photos(self, ids: list[str]) -> set[tuple[str, str]]:
        return {(r["id"], r["char"]) for r in self.conn.execute(Q.PHOTOS_EXIST_SQL, (ids,)).fetchall()}

    def existing_generations(self, ids: list[str]) -> set[tuple[str, str | None]]:
        return {(r["id"], r["char"]) for r in self.conn.execute(Q.GENERATIONS_EXIST_SQL, (ids,)).fetchall()}

    def existing_videos(self, ids: list[str]) -> set[tuple[str, str]]:
        return {(r["id"], r["char"]) for r in self.conn.execute(Q.VIDEOS_EXIST_SQL, (ids,)).fetchall()}

    def active_videos(self, ids: list[str]) -> set[str]:
        return {r["id"] for r in self.conn.execute(Q.ACTIVE_VIDEOS_SQL, (ids,)).fetchall()}


def _uuid_of(payload: Any, field_name: str) -> str | None:
    import uuid

    value = payload.get(field_name) if isinstance(payload, dict) else None
    if not value:
        return None
    try:
        return str(uuid.UUID(str(value)))
    except ValueError:
        return None


def _generation_id(payload: Any) -> str | None:
    return _uuid_of(payload, "generationId")


# ------------------------------------------------------------------ orphans
@dataclass
class OrphanReport:
    listed: int = 0
    unknown: int = 0
    young: int = 0
    alive: int = 0
    user_gone: int = 0
    orphan: int = 0
    deleted: int = 0
    delete_errors: int = 0
    face_match_expired: int = 0  # fm/ files older than FACE_MATCH_TTL (deleted in every mode, outside the breaker)
    breaker: str | None = None
    truncated: bool = False
    samples: dict[str, list[str]] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {
            "listed": self.listed, "unknown": self.unknown, "young": self.young, "alive": self.alive,
            "userGone": self.user_gone, "orphan": self.orphan, "deleted": self.deleted,
            "deleteErrors": self.delete_errors, "faceMatchExpired": self.face_match_expired,
            "breaker": self.breaker, "truncated": self.truncated,
            "samples": self.samples,
        }


def _batches(items: list[str], n: int = LOOKUP_BATCH) -> Iterator[list[str]]:
    for i in range(0, len(items), n):
        yield items[i : i + n]


def _as_utc(ts: Any) -> datetime:
    if isinstance(ts, datetime):
        return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
    return datetime.fromtimestamp(float(ts), tz=timezone.utc)


def sweep_orphans(repo: Any, storage: Any, *, prefix: str = "u/", delete: bool = False, mode: str = "cli",
                  force: bool = False, max_list: int = ORPHAN_MAX_LIST, max_delete: int = ORPHAN_MAX_DELETE,
                  now: datetime | None = None) -> OrphanReport:
    """Classify every stored file under `prefix` and (only when `delete`) remove the dead ones.

    unknown    the key matches no known layout: never deleted
    young      under 24 h old: skipped (a worker may be about to insert its row)
    alive      its row exists (also when the user in the key is gone: a guest's rows moved to their new account)
    user_gone  older than 24 h, the row is gone and the user no longer exists
    orphan     older than 24 h, the user exists, the photo/generation/video row is gone

    mode "cli" deletes user_gone + orphan; mode "timer" (the worker's daily pass) deletes user_gone only.
    Breaker: nothing is deleted when (user_gone + orphan) > 20 and more than half of the known keys, or
    when the user table is empty (wrong database for this bucket). `force` overrides the ratio check only.
    """
    rep = OrphanReport()
    now = now or datetime.now(timezone.utc)
    parsed: list[tuple[str, str, dict[str, str]]] = []
    expired: list[str] = []  # face match uploads past FACE_MATCH_TTL
    for obj in storage.list_prefix(prefix, max_list):
        rep.listed += 1
        key = obj["key"]
        p = parse_key(key)
        if p is None:
            rep.unknown += 1
            unknown = rep.samples.setdefault("unknown", [])
            if len(unknown) < SAMPLE_KEYS:
                unknown.append(key)
            continue
        age = now - _as_utc(obj["last_modified"])
        if p[0] == "face_match":  # temporary uploads: kept for an hour, then deleted whatever the database says
            if age < FACE_MATCH_TTL:
                rep.young += 1
            else:
                rep.face_match_expired += 1
                expired.append(key)
            continue
        if age < ORPHAN_GRACE:
            rep.young += 1
            continue
        parsed.append((key, p[0], p[1]))
    rep.truncated = rep.listed >= max_list
    if delete:
        # Before the breaker: these never depend on a row lookup, so a wrong database cannot make them look dead.
        for key in expired[:max_delete]:
            try:
                storage.delete(key)
                rep.deleted += 1
            except Exception as exc:  # noqa: BLE001 - retried on the next pass
                rep.delete_errors += 1
                log.warning("orphan_delete_failed", error=type(exc).__name__)

    users = sorted({parts["user"] for _, _, parts in parsed})
    photo_ids = sorted({parts["photo"] for _, kind, parts in parsed if kind == "photo"})
    gen_ids = sorted({parts["gen"] for _, kind, parts in parsed if kind == "generation"})
    video_ids = sorted({parts["video"] for _, kind, parts in parsed if kind == "video"})
    live_users: set[str] = set()
    for b in _batches(users):
        live_users |= repo.existing_users(b)
    live_photos: set[tuple[str, str]] = set()
    for b in _batches(photo_ids):
        live_photos |= repo.existing_photos(b)
    live_gens: set[tuple[str, str | None]] = set()
    for b in _batches(gen_ids):
        live_gens |= repo.existing_generations(b)
    live_videos: set[tuple[str, str]] = set()
    for b in _batches(video_ids):
        live_videos |= repo.existing_videos(b)
    # Scene parts of a finished (succeeded, failed, canceled) video are leftovers: the job deletes them itself, but a
    # lost lock or an expiry can end the row without the job's cleanup. A repo without active_videos keeps them.
    part_video_ids = sorted({parts["video"] for key, kind, parts in parsed if kind == "video" and "/parts/" in key})
    active_videos: set[str] | None = None
    if part_video_ids and hasattr(repo, "active_videos"):
        active_videos = set()
        for b in _batches(part_video_ids):
            active_videos |= repo.active_videos(b)

    dead: list[tuple[str, str]] = []  # (key, category)
    for key, kind, parts in parsed:
        if kind == "photo":
            row_alive = (parts["photo"], parts["char"]) in live_photos
        elif kind == "video":  # explicit: a video key must never be looked up as a generation
            row_alive = (parts["video"], parts.get("char")) in live_videos  # no char part: character_id NULL
            if row_alive and active_videos is not None and "/parts/" in key:
                row_alive = parts["video"] in active_videos
        else:  # parts has no "char" for a no-character key; its row's char is None (character_id NULL)
            row_alive = (parts["gen"], parts.get("char")) in live_gens
        # A live row keeps its file even when the user in the key is gone: a guest who signed up had their rows
        # moved to the new account (apps/web src/server/guests.ts), and a file the worker wrote mid-move keeps
        # the guest's prefix.
        if row_alive:
            cat = "alive"
        elif parts["user"] not in live_users:
            cat = "user_gone"
        else:
            cat = "orphan"
        if cat == "alive":
            rep.alive += 1
            continue
        if cat == "user_gone":
            rep.user_gone += 1
        else:
            rep.orphan += 1
        bucket = rep.samples.setdefault(cat, [])
        if len(bucket) < SAMPLE_KEYS:
            bucket.append(key)
        dead.append((key, cat))

    n_dead = rep.user_gone + rep.orphan
    if parsed and repo.user_count() == 0:
        rep.breaker = "empty_user_table"
    elif n_dead > BREAKER_MIN and n_dead > BREAKER_RATIO * len(parsed) and not force:
        rep.breaker = "too_many_dead"
    if rep.breaker:
        log.error("orphan_breaker_tripped", reason=rep.breaker, dead=n_dead, known=len(parsed), prefix=prefix)
        return rep
    if not delete:
        return rep

    allowed = {"user_gone"} if mode == "timer" else {"user_gone", "orphan"}
    for key, cat in dead:
        if cat not in allowed:
            continue
        if rep.deleted + rep.delete_errors >= max_delete:
            break
        try:
            storage.delete(key)
            rep.deleted += 1
        except Exception as exc:  # noqa: BLE001 - retried on the next pass
            rep.delete_errors += 1
            log.warning("orphan_delete_failed", error=type(exc).__name__)
    return rep


# ------------------------------------------------------------------ one sweep
@dataclass
class SweepResult:
    counts: dict[str, Any] = field(default_factory=dict)
    errors: dict[str, str] = field(default_factory=dict)
    samples: list[str] = field(default_factory=list)
    breaker: bool = False
    duration_ms: int = 0

    @property
    def exit_code(self) -> int:
        if self.errors:
            return EXIT_STEP_ERROR
        if self.breaker:
            return EXIT_BREAKER
        return EXIT_OK


def sweep(connect: Callable[[], Any], storage: Any, *, me: str, steps: Iterable[str] = DB_STEPS, apply: bool = False,
          orphan_delete: bool = False, orphan_mode: str = "cli", orphan_prefix: str = "u/", force: bool = False,
          max_delete: int = ORPHAN_MAX_DELETE, repo_factory: Callable[[Any, str], Any] | None = None,
          clock: Callable[[], float] = time.monotonic, event: str = "sweep") -> SweepResult:
    """Run the given steps. Every step opens and closes its own connection; one failing never skips the next."""
    make_repo = repo_factory or (lambda conn, who: SweepRepo(conn, who))
    res = SweepResult()
    t0 = clock()
    for step in steps:
        repo = None
        try:
            repo = make_repo(connect(), me)
            if step == "stuck":
                rows = repo.reset_stuck(apply)
                res.counts["stuck"] = len(rows)
                if rows and apply:
                    log.warning("stuck_jobs_reset", count=len(rows), jobIds=[str(r["id"]) for r in rows][:SAMPLE_KEYS])
            elif step == "overdue":
                res.counts["overdue"] = len(repo.fail_overdue(apply))
            elif step == "stuck_videos":
                rows = repo.reset_stuck_videos(apply)
                res.counts["stuckVideos"] = len(rows)
                if rows and apply:
                    log.warning("stuck_video_jobs_reset", count=len(rows),
                                jobIds=[str(r["id"]) for r in rows][:SAMPLE_KEYS])
            elif step == "pending_uploads":
                res.counts["pendingUploads"] = repo.sweep_pending_uploads(storage, apply, res.samples)
            elif step == "heartbeats":
                res.counts["heartbeats"] = repo.prune_heartbeats(apply)
            elif step == "orphans":
                rep = sweep_orphans(repo, storage, prefix=orphan_prefix, delete=apply and orphan_delete,
                                    mode=orphan_mode, force=force, max_delete=max_delete)
                res.counts["orphans"] = rep.as_dict()
                res.breaker = rep.breaker is not None
                for keys in rep.samples.values():
                    res.samples.extend(keys[: max(0, SAMPLE_KEYS - len(res.samples))])
            else:
                raise ValueError(f"unknown step {step}")
        except Exception as exc:  # noqa: BLE001 - one step failing never skips the next
            res.errors[step] = type(exc).__name__
            log.warning("sweep_step_failed", step=step, error=type(exc).__name__)
        finally:
            if repo is not None:
                repo.close()
    res.duration_ms = int((clock() - t0) * 1000)
    level = log.warning if res.errors or res.breaker else log.info
    level(event, apply=apply, steps=list(steps), counts=res.counts, errors=res.errors, durationMs=res.duration_ms,
          sampleKeys=res.samples[:SAMPLE_KEYS])
    return res


# ------------------------------------------------------------------ inside the worker
def default_state_path() -> Path:
    local = os.environ.get("LOCALAPPDATA")
    base = Path(local) / "clipcart" if local else Path.home() / ".cache" / "clipcart"
    return base / "sweeper-state.json"


class IdleSweeper:
    """The worker's sweeper: `startup()` once, then `tick()` whenever the queue is empty.

    tick() runs the DB steps every `every_s` (10 min) and the orphan timer pass (user_gone only) at most once
    per `orphan_every_s` (24 h; the last run time is kept in a small state file so restarts do not repeat it).
    The 10-minute cadence uses `clock` (monotonic: a wall-clock jump never stops or floods it); only the persisted
    orphan stamp uses `wall` (time.time). A stamp in the future (clock set back, copied file) counts as due, so
    it can never block the deleted-users backstop. It never raises.
    """

    def __init__(self, connect: Callable[[], Any], storage: Any, *, me: str, every_s: float = 600.0,
                 orphan_every_s: float = 86_400.0, clock: Callable[[], float] = time.monotonic,
                 wall: Callable[[], float] = time.time, state_path: Path | None = None,
                 run: Callable[..., SweepResult] = sweep) -> None:
        self.connect = connect
        self.storage = storage
        self.me = me
        self.every_s = every_s
        self.orphan_every_s = orphan_every_s
        self.clock = clock
        self.wall = wall
        self.state_path = state_path
        self._run = run
        self._last = clock()
        self.runs = 0

    def _safe(self, **kw: Any) -> SweepResult | None:
        try:
            self.runs += 1
            return self._run(self.connect, self.storage, me=self.me, apply=True, **kw)
        except Exception as exc:  # noqa: BLE001 - the sweeper never takes the worker down
            log.warning("sweeper_failed", error=type(exc).__name__)
            return None

    def startup(self) -> SweepResult | None:
        self._last = self.clock()
        return self._safe(steps=DB_STEPS, event="sweep_startup")

    def _orphans_due(self, now: float) -> bool:
        last = self._read_state()
        # NaN/inf (a hand-edited or corrupt stamp; json reads NaN and Infinity) would compare False forever and
        # block the deleted-users backstop, like a stamp in the future: treat it as due.
        return last is None or not math.isfinite(last) or last > now or now - last >= self.orphan_every_s

    def _read_state(self) -> float | None:
        if self.state_path is None:
            return getattr(self, "_orphan_last", None)
        try:
            return float(json.loads(self.state_path.read_text(encoding="utf-8"))["lastOrphanSweep"])
        except Exception:  # noqa: BLE001 - missing or unreadable: treat as never run
            return None

    def _write_state(self, now: float) -> None:
        self._orphan_last = now
        if self.state_path is None:
            return
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            self.state_path.write_text(json.dumps({"lastOrphanSweep": now}), encoding="utf-8")
        except Exception as exc:  # noqa: BLE001
            log.warning("sweeper_state_write_failed", error=type(exc).__name__)

    def tick(self) -> SweepResult | None:
        try:
            now = self.clock()
            if now - self._last < self.every_s:
                return None
            self._last = now
            steps: tuple[str, ...] = DB_STEPS
            wall_now = self.wall()
            if self._orphans_due(wall_now):
                steps = steps + ("orphans",)
                self._write_state(wall_now)  # before running: a crash in it must not retry every 10 minutes
            return self._safe(steps=steps, orphan_delete=True, orphan_mode="timer", event="sweep_idle")
        except Exception as exc:  # noqa: BLE001
            log.warning("sweeper_failed", error=type(exc).__name__)
            return None


# ------------------------------------------------------------------ CLI
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="clipcart-local-sweep", description=__doc__.splitlines()[0])
    p.add_argument("what", nargs="?", default="all", choices=sorted(GROUPS), help="which steps (default all)")
    p.add_argument("--apply", action="store_true", help="really write (default: dry run, rolled back)")
    p.add_argument("--delete", action="store_true", help="with --apply: delete orphan files (users gone + rows gone)")
    p.add_argument("--force", action="store_true", help="orphans: ignore the 'too many dead files' ratio check")
    p.add_argument("--max-delete", type=int, default=ORPHAN_MAX_DELETE, help=f"orphans: at most this many deletes "
                   f"(default {ORPHAN_MAX_DELETE})")
    p.add_argument("--prefix", default="u/", help="orphans: only look under this key prefix (must start with u/)")
    p.add_argument("--env-file", default=None, help="env file (default CLIPCART_ENV_FILE or <repo>/.env.local)")
    p.add_argument("--schema", default="public", help=argparse.SUPPRESS)  # throwaway test schema only
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    from clipcart_local import db
    from clipcart_local.config import Settings
    from clipcart_local.storage import S3Storage

    if not args.prefix.startswith("u/"):
        log.error("config_error", detail="--prefix must start with u/")
        return EXIT_CONFIG
    try:
        settings = Settings.from_env(Path(args.env_file) if args.env_file else None)
    except SystemExit as exc:
        log.error("config_error", detail=str(exc))
        return EXIT_CONFIG
    url = settings.database_url
    schema = None if args.schema == "public" else args.schema
    if schema:
        url = url.replace("-pooler.", ".")  # a session search_path needs a direct connection

    def connect() -> Any:
        return db.connect(url, schema)

    storage = S3Storage.from_settings(settings)
    res = sweep(connect, storage, me=settings.worker_id, steps=GROUPS[args.what], apply=args.apply,
                orphan_delete=args.delete, orphan_mode="cli", orphan_prefix=args.prefix, force=args.force,
                max_delete=args.max_delete)
    if not args.apply:
        log.info("dry_run", hint="nothing was changed; add --apply (and --delete for orphan files) to act")
    return res.exit_code


def entrypoint() -> None:
    sys.exit(main())


if __name__ == "__main__":
    entrypoint()
