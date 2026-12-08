"""Operator commands for the cloud worker (laptop side).

    uv run python -m clipcart_worker.cloud.ops costs              # free: worst-case numbers
    uv run python -m clipcart_worker.cloud.ops deploy --confirm   # PAID: needs Gate G (CLIPCART_ALLOW_PAID=1)
    uv run python -m clipcart_worker.cloud.ops stop [--dry-run]   # not gated: stopping never costs money
    uv run python -m clipcart_worker.cloud.ops fail-train-queue --confirm  # LoRA rollback: SQL only, free

`deploy` prints the cost lines first, then runs `python -m modal deploy -m clipcart_worker.cloud_app` from
python/. With the gate closed it exits 14 and never runs anything; without --confirm it exits 2.
The runner is injected so tests never start a subprocess. Nothing here prints a secret.
`fail-train-queue` fails every waiting LoRA training and its lora (runbook section 10, rollback); it reads
DATABASE_URL from the environment of this shell only, and its connection is injected in tests.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from collections.abc import Callable, Sequence
from typing import Any, TextIO

from clipcart_worker import gate
from clipcart_worker.cloud import constants as c

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_GATE_CLOSED = 14  # same as clipcart-m0 (GENERATION_DISABLED / paid_gate_closed)

Runner = Callable[..., Any]


def deploy_argv() -> list[str]:
    return [sys.executable, "-m", "modal", "deploy", "-m", "clipcart_worker.cloud_app"]


def stop_argv() -> list[str]:
    return [sys.executable, "-m", "modal", "app", "stop", "--yes", c.APP_NAME]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m clipcart_worker.cloud.ops", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("deploy", help="PAID: deploy the Modal app (needs Gate G and --confirm)")
    d.add_argument("--confirm", action="store_true", help="really deploy")
    s = sub.add_parser("stop", help="stop the Modal app (not gated)")
    s.add_argument("--dry-run", action="store_true", help="print the command only")
    sub.add_parser("costs", help="print the worst-case cost lines (free)")
    f = sub.add_parser("fail-train-queue", help="fail every waiting LoRA training (rollback; SQL only, free)")
    f.add_argument("--confirm", action="store_true", help="really fail them")
    return p


def _print_costs(out: TextIO) -> None:
    from clipcart_worker.cloud import costs

    for line in costs.lines():
        print(line, file=out)


def _run(runner: Runner, argv: list[str]) -> int:
    proc = runner(argv, cwd=str(c.PYTHON_DIR), check=False)
    rc = getattr(proc, "returncode", 1)
    return int(rc) if rc is not None else 1


def _train_queue_from_env() -> Any:
    from clipcart_worker.cloud.settings import CloudSettings
    from clipcart_worker.cloud.train_sql import connect_train_queue

    settings = CloudSettings.from_environ()
    settings.require("DATABASE_URL")
    return connect_train_queue(settings.database_url, "clipcart-ops")


def main(argv: Sequence[str] | None = None, *, runner: Runner = subprocess.run, out: TextIO | None = None,
         train_queue: Callable[[], Any] = _train_queue_from_env) -> int:
    out = out or sys.stdout
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    if args.cmd == "fail-train-queue":
        if not args.confirm:
            print("not failing anything: add --confirm (fails every WAITING LoRA training and its lora).", file=out)
            return EXIT_USAGE
        q = train_queue()
        try:
            ids = q.fail_queue()
        finally:
            q.close()
        print(f"failed {len(ids)} waiting LoRA training(s)", file=out)
        return EXIT_OK
    if args.cmd == "costs":
        _print_costs(out)
        return EXIT_OK
    if args.cmd == "stop":
        argv_ = stop_argv()
        if args.dry_run:
            print("dry run: " + " ".join(argv_), file=out)
            return EXIT_OK
        return _run(runner, argv_)
    # deploy
    _print_costs(out)
    if not gate.paid_gate_open():
        print(f"Gate G is closed: set {gate.ENV_VAR}=1 in this shell only (see docs/runbooks/modal-cutover.md).",
              file=out)
        return EXIT_GATE_CLOSED
    if not args.confirm:
        print("not deploying: add --confirm after reading the cost lines above.", file=out)
        return EXIT_USAGE
    print("deploying: " + " ".join(deploy_argv()), file=out)
    return _run(runner, deploy_argv())


if __name__ == "__main__":
    sys.exit(main())
