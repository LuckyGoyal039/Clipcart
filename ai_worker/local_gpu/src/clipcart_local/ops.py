"""Queue operator commands for the laptop (no GPU, no Modal):

    python -m clipcart_local.ops status
    python -m clipcart_local.ops requeue-modal [--dry-run | --confirm-app-stopped]

status         counts of generate jobs: waiting, waiting in retry backoff, running on the laptop, running on
               Modal, overdue (waiting > 30 min) and the GPU spend since 00:00 UTC.
requeue-modal  rollback helper (docs/runbooks/modal-cutover.md). Without a flag, or with --dry-run, it only
               lists the generate jobs still `running` under a `modal:` lock. With --confirm-app-stopped
               (run `cloud.ops stop` first) it gives every one of them back, in one transaction, with the
               same SQL as PgRepo.release: waiting, run_after=now(), the attempt restored, the generation
               back to queued. It never fails a job: an operator stop is not the job's fault.

Settings come from the env file (CLIPCART_ENV_FILE or <repo>/.env.local); values are never printed.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any, TextIO

MODAL_PREFIX = "modal:"
EXIT_OK = 0
EXIT_CONFIG = 3


def modal_like() -> str:
    """LIKE pattern for `modal:%` (% and _ escaped like PgRepo.reset_stale)."""
    return MODAL_PREFIX.replace("%", r"\%").replace("_", r"\_") + "%"


STATUS_SQL = """
SELECT
  count(*) FILTER (WHERE status = 'waiting' AND run_after <= now())::int AS waiting,
  count(*) FILTER (WHERE status = 'waiting' AND run_after > now())::int AS waiting_backoff,
  count(*) FILTER (WHERE status = 'running' AND (locked_by IS NULL OR locked_by NOT LIKE %(modal)s))::int AS running_laptop,
  count(*) FILTER (WHERE status = 'running' AND locked_by LIKE %(modal)s)::int AS running_modal,
  count(*) FILTER (WHERE status = 'waiting' AND run_after < now() - interval '30 minutes')::int AS overdue
FROM jobs WHERE type = 'generate'
"""

SPENT_TODAY_SQL = """
SELECT coalesce(sum(cost_usd), 0)::text AS usd FROM usage_events
 WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
"""

LIST_MODAL_RUNNING_SQL = """
SELECT id AS job_id, payload->>'generationId' AS generation_id, locked_by, locked_at, attempts
  FROM jobs
 WHERE status = 'running' AND type = 'generate' AND locked_by LIKE %(modal)s
 ORDER BY locked_at, id
"""

# PgRepo.release semantics for every running `modal:` generate job.
REQUEUE_JOBS_SQL = """
WITH t AS (
    SELECT id, locked_by, locked_at FROM jobs
     WHERE status = 'running' AND type = 'generate' AND locked_by LIKE %(modal)s
     FOR UPDATE
)
UPDATE jobs j SET status = 'waiting', run_after = now(), locked_at = NULL, locked_by = NULL,
       attempts = GREATEST(0, j.attempts - 1), updated_at = now()
  FROM t
 WHERE j.id = t.id
RETURNING j.id AS job_id, j.payload->>'generationId' AS generation_id, t.locked_by, t.locked_at, j.attempts
"""

REQUEUE_GENERATION_SQL = """
UPDATE generations SET status = 'queued', stage = 'queued', progress = 0, updated_at = now()
 WHERE id::text = %(gid)s AND status = 'running'
"""

COLUMNS = ("job_id", "generation_id", "locked_by", "locked_at", "attempts")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m clipcart_local.ops", description=__doc__.splitlines()[0])
    p.add_argument("--env-file", default=None, help="env file (default CLIPCART_ENV_FILE or <repo>/.env.local)")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="queue counts and today's spend")
    r = sub.add_parser("requeue-modal", help="give back generate jobs still running under a modal: lock")
    g = r.add_mutually_exclusive_group()
    g.add_argument("--dry-run", action="store_true", help="list the rows only (the default)")
    g.add_argument("--confirm-app-stopped", action="store_true",
                   help="apply: only after `python -m clipcart_worker.cloud.ops stop`")
    return p


def _fmt(row: dict[str, Any]) -> str:
    return "  ".join(f"{k}={row.get(k)}" for k in COLUMNS)


def cmd_status(conn: Any, out: TextIO) -> int:
    row = conn.execute(STATUS_SQL, {"modal": modal_like()}).fetchone() or {}
    spent = conn.execute(SPENT_TODAY_SQL).fetchone() or {}
    for k in ("waiting", "waiting_backoff", "running_laptop", "running_modal", "overdue"):
        print(f"{k.replace('_', '-')}: {int(row.get(k) or 0)}", file=out)
    print(f"spent-today-usd: {spent.get('usd', '0')}", file=out)
    return EXIT_OK


def cmd_requeue(conn: Any, out: TextIO, apply: bool) -> int:
    if not apply:
        rows = conn.execute(LIST_MODAL_RUNNING_SQL, {"modal": modal_like()}).fetchall()
        print(f"dry run: {len(rows)} generate job(s) running under a modal: lock", file=out)
        for r in rows:
            print(_fmt(r), file=out)
        if rows:
            print("after `python -m clipcart_worker.cloud.ops stop`, re-run with --confirm-app-stopped", file=out)
        return EXIT_OK
    with conn.transaction():
        rows = conn.execute(REQUEUE_JOBS_SQL, {"modal": modal_like()}).fetchall()
        for r in rows:
            if r.get("generation_id"):
                conn.execute(REQUEUE_GENERATION_SQL, {"gid": r["generation_id"]})
    print(f"requeued {len(rows)} job(s) (waiting, attempt restored, never failed)", file=out)
    for r in rows:
        print(_fmt(r), file=out)
    return EXIT_OK


def _default_connect(env_file: str | None) -> Any:
    from clipcart_local import db
    from clipcart_local.config import Settings

    settings = Settings.from_env(Path(env_file) if env_file else None)
    return db.connect(settings.database_url)


def main(argv: Sequence[str] | None = None, *, connect: Callable[[str | None], Any] | None = None,
         out: TextIO | None = None) -> int:
    out = out or sys.stdout
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    try:
        conn = (connect or _default_connect)(args.env_file)
    except SystemExit as exc:
        print(f"config error: {exc}", file=sys.stderr)
        return EXIT_CONFIG
    try:
        if args.cmd == "status":
            return cmd_status(conn, out)
        return cmd_requeue(conn, out, apply=bool(args.confirm_app_stopped))
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


if __name__ == "__main__":
    sys.exit(main())
