"""Operator commands for the cloud worker (laptop side). Every command names its Modal environment:
`dev` (development, the dev database) or `main` (production; also needs --i-mean-prod).

    uv run python -m clipcart_worker.cloud.ops costs                               # free: worst-case numbers
    uv run python -m clipcart_worker.cloud.ops secret  --env dev                   # free: Secret `clipcart` from the repo env file
    uv run python -m clipcart_worker.cloud.ops weights --confirm                   # PAID (~$0.02): weights Volume (main)
    uv run python -m clipcart_worker.cloud.ops deploy  --env dev --confirm         # PAID: needs CLIPCART_ALLOW_PAID=1
    uv run python -m clipcart_worker.cloud.ops status  --env dev                   # free
    uv run python -m clipcart_worker.cloud.ops pause   --env main --i-mean-prod    # kill switch (not gated)
    uv run python -m clipcart_worker.cloud.ops resume  --env main --i-mean-prod
    uv run python -m clipcart_worker.cloud.ops stop    --env dev [--dry-run]       # not gated: stopping is free
    uv run python -m clipcart_worker.cloud.ops fail-train-queue --confirm          # LoRA rollback: SQL only, free

`deploy` also deploys the real-models app (ai_worker/real_models/rm_app.py) into the same environment, unless
--no-real-models; `stop` stops both.

`deploy` prints the cost lines first, then runs `python -m modal deploy --env <env> -m clipcart_worker.cloud_app`
from ai_worker/ with CLIPCART_MODAL_ENV set for that subprocess. With the paid gate closed it exits 14 and never runs
anything; without --confirm it exits 2. Nothing here prints a secret value: the `secret` command reads only the
key names it needs from the env file and prints key names only. It never reads DATABASE_URL_PROD.
The runner and the Modal client calls are injected so tests never start a subprocess or reach Modal.
`fail-train-queue` fails every waiting LoRA training and its lora (runbook section 10, rollback); it reads
DATABASE_URL from the environment of this shell only, and its connection is injected in tests.
"""

from __future__ import annotations

import argparse
import os
import secrets as pysecrets
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, TextIO

from clipcart_worker import gate
from clipcart_worker.cloud import constants as c

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_CONFIG = 3
EXIT_GATE_CLOSED = 14  # same as clipcart-m0 (GENERATION_DISABLED / paid_gate_closed)

Runner = Callable[..., Any]

SECRET_KEYS_FROM_FILE: tuple[str, ...] = (
    "DATABASE_URL", "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET",
)
# Budgets per stage (USD): prod fits inside the $29 workspace hard limit with room for dev.
DEFAULT_BUDGETS: dict[str, dict[str, str]] = {
    "dev": {"DAILY_BUDGET_USD": "1.50", "MONTHLY_BUDGET_USD": "10"},
    "main": {"DAILY_BUDGET_USD": "0.60", "MONTHLY_BUDGET_USD": "16"},
}
OPTIONAL_KEYS: tuple[str, ...] = ("DAILY_BUDGET_USD", "MONTHLY_BUDGET_USD")


def wake_file(env: str) -> Path:
    """Where `secret` keeps this stage's wake token (and `deploy` the wake URL) for the web app. Outside every repo."""
    local = os.environ.get("LOCALAPPDATA")
    base = Path(local) / "clipcart" if local else Path.home() / ".cache" / "clipcart"
    return base / f"modal-wake-{env}.env"


def deploy_argv(env: str) -> list[str]:
    return [sys.executable, "-m", "modal", "deploy", "--env", env, "-m", "clipcart_worker.cloud_app"]


def rm_deploy_argv(env: str) -> list[str]:
    """The real-models app (LTX / Kokoro / Ditto, no secrets) next to the worker in the same environment."""
    return [sys.executable, "-m", "modal", "deploy", "--env", env, str(c.PYTHON_DIR / "real_models" / "rm_app.py")]


def stop_argv(env: str, app: str = c.APP_NAME) -> list[str]:
    return [sys.executable, "-m", "modal", "app", "stop", "--yes", "--env", env, app]


def weights_argv(env: str) -> list[str]:
    return [sys.executable, "-m", "modal", "run", "--env", env, "-m", "clipcart_worker.cloud_app::fetch_weights"]


def volume_create_argv() -> list[str]:
    return [sys.executable, "-m", "modal", "volume", "create", "--env", c.WEIGHTS_ENVIRONMENT, c.VOLUME_NAME]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m clipcart_worker.cloud.ops", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    def env_args(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--env", choices=c.ENVIRONMENTS, required=True, help="Modal environment (main = production)")
        sp.add_argument("--i-mean-prod", action="store_true", help="required with --env main")

    d = sub.add_parser("deploy", help="PAID: deploy the Modal app (needs the paid gate and --confirm)")
    env_args(d)
    d.add_argument("--confirm", action="store_true", help="really deploy")
    d.add_argument("--no-real-models", action="store_true",
                   help="deploy only the worker app (skip clipcart-real-models)")
    d.add_argument("--proxy-auth", choices=("on", "off"), default=None,
                   help="Modal proxy auth on the wake endpoint (default: on for main, off for dev)")
    s = sub.add_parser("stop", help="stop the Modal app (not gated)")
    env_args(s)
    s.add_argument("--dry-run", action="store_true", help="print the command only")
    for name, text in (("pause", "kill switch ON: nothing starts, waiting jobs fail with SERVICE_PAUSED"),
                       ("resume", "kill switch OFF"), ("status", "show the kill switch, breakers and the wake URL")):
        env_args(sub.add_parser(name, help=text))
    sec = sub.add_parser("secret", help="create/replace the Secret `clipcart` of an environment (prints key names only)")
    env_args(sec)
    sec.add_argument("--env-file", default=None,
                     help="env file with that stage's values (default for dev: the repo's local env file; required for main)")
    sec.add_argument("--new-token", action="store_true", help="make a new wake token even if one exists")
    sec.add_argument("--video-engine", default=None,
                     help="CLIPCART_VIDEO_ENGINE for the media pool (kenburns | ltx_modal); default kenburns")
    sec.add_argument("--tts-engine", default=None, choices=c.CLOUD_TTS_ENGINES,
                     help="CLIPCART_TTS_ENGINE for talking videos (tones | kokoro_modal); default tones. "
                          "sapi is never allowed on Modal")
    sec.add_argument("--talking-engine", default=None, choices=c.CLOUD_TALKING_ENGINES,
                     help="CLIPCART_TALKING_ENGINE for talking videos (audiopulse | ditto_modal); default audiopulse")
    sec.add_argument("--claim-email-like", default=None,
                     help="dev only: the worker serves only users whose email matches this SQL LIKE pattern "
                          "(keeps the dev deployment off other tools' test jobs); omit to serve everyone")
    w = sub.add_parser("weights", help="PAID (~$0.02 CPU): create the weights Volume in main and fetch the weights")
    w.add_argument("--confirm", action="store_true")
    w.add_argument("--env", choices=c.ENVIRONMENTS, default="dev", help="environment whose app runs the fetch")
    sub.add_parser("costs", help="print the worst-case cost lines (free)")
    f = sub.add_parser("fail-train-queue", help="fail every waiting LoRA training (rollback; SQL only, free)")
    f.add_argument("--confirm", action="store_true", help="really fail them")
    return p


def _print_costs(out: TextIO) -> None:
    from clipcart_worker.cloud import costs

    for line in costs.lines():
        print(line, file=out)


def _run(runner: Runner, argv: list[str], env: Mapping[str, str] | None = None) -> int:
    kwargs: dict[str, Any] = {"cwd": str(c.PYTHON_DIR), "check": False}
    if env is not None:
        kwargs["env"] = dict(env)
    proc = runner(argv, **kwargs)
    rc = getattr(proc, "returncode", 1)
    return int(rc) if rc is not None else 1


def _child_env(env: str, proxy_auth: bool) -> dict[str, str]:
    e = dict(os.environ)
    e.update({"CLIPCART_MODAL_ENV": env, "CLIPCART_WAKE_PROXY_AUTH": "1" if proxy_auth else "0",
              "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"})
    return e


# ---------------------------------------------------------------------------- Modal client calls (injectable)
class ModalApi:
    """The few Modal SDK calls ops makes. Tests pass a fake."""

    def dict_get(self, env: str, key: str) -> Any:
        import modal

        return modal.Dict.from_name(c.STATE_DICT, environment_name=env, create_if_missing=True).get(key)

    def dict_put(self, env: str, key: str, value: Any) -> None:
        import modal

        modal.Dict.from_name(c.STATE_DICT, environment_name=env, create_if_missing=True)[key] = value

    def spawn_sweep(self, env: str) -> None:
        import modal

        modal.Function.from_name(c.APP_NAME, "sweep", environment_name=env).spawn()

    def wake_url(self, env: str) -> str | None:
        import modal

        try:
            return modal.Function.from_name(c.APP_NAME, "wake", environment_name=env).get_web_url()
        except Exception:  # noqa: BLE001 - not deployed yet
            return None

    def replace_secret(self, env: str, values: dict[str, str]) -> None:
        """Overwrite in place (what `modal secret create --force` does). Deleting and re-creating would give the
        Secret a new id and break every function of an already deployed app until the next deploy."""
        import modal

        modal.Secret._create_deployed(c.SECRET_NAME, values, environment_name=env, overwrite=True)


def _local_config() -> Any:
    """clipcart_local.config (the repo's env-file loader). The workspace venv does not install local_gpu, so its
    source folder is put on sys.path when needed (stdlib-only module)."""
    try:
        from clipcart_local import config
    except ImportError:
        sys.path.insert(0, str(c.PYTHON_DIR / "local_gpu" / "src"))
        from clipcart_local import config
    return config


def _read_env_file(path: Path) -> dict[str, str]:
    """Only the keys the Secret needs; every other line (DATABASE_URL_PROD included) is ignored unread-by-key."""
    parse_env_text = _local_config().parse_env_text
    allowed = set(SECRET_KEYS_FROM_FILE) | set(OPTIONAL_KEYS)
    raw = parse_env_text(path.read_text(encoding="utf-8-sig"))
    return {k: v for k, v in raw.items() if k in allowed}


def _read_wake_file(env: str) -> dict[str, str]:
    parse_env_text = _local_config().parse_env_text
    f = wake_file(env)
    return parse_env_text(f.read_text(encoding="utf-8")) if f.is_file() else {}


def _write_wake_file(env: str, values: dict[str, str]) -> Path:
    f = wake_file(env)
    f.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"# ClipCart web -> Modal wake settings for environment {env!r}. Private: never commit or paste.",
             *(f"{k}={v}" for k, v in values.items() if v)]
    f.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return f


def cmd_secret(args: Any, api: ModalApi, out: TextIO) -> int:
    if args.env_file:
        path = Path(args.env_file)
    elif args.env == "dev":
        path = _local_config().default_env_file()
    else:
        print("--env main needs --env-file <a file with the PRODUCTION values> (never the dev env file).", file=out)
        return EXIT_USAGE
    if not path.is_file():
        print(f"env file not found: {path}", file=out)
        return EXIT_CONFIG
    values = _read_env_file(path)
    missing = [k for k in SECRET_KEYS_FROM_FILE if not values.get(k)]
    if missing:
        print(f"missing in the env file: {missing}", file=out)
        return EXIT_CONFIG
    for k, v in DEFAULT_BUDGETS[args.env].items():
        values.setdefault(k, v)
    wake = _read_wake_file(args.env)
    token = wake.get("MODAL_WAKE_TOKEN") if not args.new_token else None
    if not token or len(token) < 32:
        token = pysecrets.token_urlsafe(48)
    values["MODAL_WAKE_TOKEN"] = token
    values["CLIPCART_ENV"] = c.STAGE_OF_ENV[args.env]
    if args.video_engine:
        values["CLIPCART_VIDEO_ENGINE"] = args.video_engine
    if args.tts_engine:
        values["CLIPCART_TTS_ENGINE"] = args.tts_engine
    if args.talking_engine:
        values["CLIPCART_TALKING_ENGINE"] = args.talking_engine
    if args.claim_email_like:
        if args.env == c.PROD_ENVIRONMENT:
            print("--claim-email-like is for dev only: production serves every user.", file=out)
            return EXIT_USAGE
        values["CLAIM_EMAIL_LIKE"] = args.claim_email_like
    api.replace_secret(args.env, values)
    f = _write_wake_file(args.env, {"MODAL_WAKE_TOKEN": token, "MODAL_WAKE_URL": wake.get("MODAL_WAKE_URL", "")})
    print(f"Secret {c.SECRET_NAME!r} written in environment {args.env!r} with keys: {sorted(values)}", file=out)
    print(f"wake token kept in {f} (give the web app MODAL_WAKE_TOKEN from there; never paste it in chat)", file=out)
    print("running containers keep the old values until they scale down; new containers read the new ones", file=out)
    return EXIT_OK


def cmd_pause(args: Any, api: ModalApi, out: TextIO, paused: bool) -> int:
    import time

    api.dict_put(args.env, "paused", {"paused": paused, "at": time.time(), "by": "ops"})
    print(f"kill switch {'ON (paused)' if paused else 'OFF (running)'} in {args.env}", file=out)
    try:
        api.spawn_sweep(args.env)  # writes the control row (badge) and fails waiting jobs when paused
        print("sweep started: the badge updates in about a minute", file=out)
    except Exception as exc:  # noqa: BLE001
        print(f"could not start the sweep ({type(exc).__name__}); the next scheduled sweep updates the badge", file=out)
    return EXIT_OK


def cmd_status(args: Any, api: ModalApi, out: TextIO) -> int:
    paused = api.dict_get(args.env, "paused")
    print(f"environment: {args.env} ({c.STAGE_OF_ENV[args.env]})", file=out)
    print(f"kill switch: {'ON' if isinstance(paused, dict) and paused.get('paused') is True else 'off'}", file=out)
    import time

    for pool in [*(p.name for p in c.POOLS), "train"]:
        key = "breaker" if pool == "gpu" else f"breaker:{pool}"
        b = api.dict_get(args.env, key)
        until = float(b.get("until") or 0) if isinstance(b, dict) else 0.0
        state = f"OPEN ({b.get('reason')}, {int(until - time.time())} s left)" if until > time.time() else "closed"
        print(f"breaker {pool}: {state}", file=out)
    print(f"wake URL: {api.wake_url(args.env) or '(not deployed)'}", file=out)
    return EXIT_OK


def _train_queue_from_env() -> Any:
    from clipcart_worker.cloud.settings import CloudSettings
    from clipcart_worker.cloud.train_sql import connect_train_queue

    settings = CloudSettings.from_environ()
    settings.require("DATABASE_URL")
    return connect_train_queue(settings.database_url, "clipcart-ops")


def main(argv: Sequence[str] | None = None, *, runner: Runner = subprocess.run, out: TextIO | None = None,
         api: ModalApi | None = None, train_queue: Callable[[], Any] = _train_queue_from_env) -> int:
    out = out or sys.stdout
    api = api or ModalApi()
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
    env = getattr(args, "env", None)
    if env == c.PROD_ENVIRONMENT and args.cmd != "weights" and not getattr(args, "i_mean_prod", False):
        print("--env main is PRODUCTION: add --i-mean-prod.", file=out)
        return EXIT_USAGE
    if args.cmd == "stop":
        argvs = [stop_argv(env), stop_argv(env, c.REAL_MODELS_APP)]
        if args.dry_run:
            for a in argvs:
                print("dry run: " + " ".join(a), file=out)
            return EXIT_OK
        rc = _run(runner, argvs[0])
        _run(runner, argvs[1])  # may not be deployed in this environment: its exit code does not matter
        return rc
    if args.cmd in ("pause", "resume"):
        return cmd_pause(args, api, out, args.cmd == "pause")
    if args.cmd == "status":
        return cmd_status(args, api, out)
    if args.cmd == "secret":
        return cmd_secret(args, api, out)
    # deploy / weights (paid)
    _print_costs(out)
    if not gate.paid_gate_open():
        print(f"Gate G is closed: set {gate.ENV_VAR}=1 in this shell only (see docs/runbooks/modal-environments.md).",
              file=out)
        return EXIT_GATE_CLOSED
    if not args.confirm:
        print(f"not running {args.cmd}: add --confirm after reading the cost lines above.", file=out)
        return EXIT_USAGE
    if args.cmd == "weights":
        _run(runner, volume_create_argv(), _child_env(env, False))  # fails harmlessly when it exists
        print("fetching weights: " + " ".join(weights_argv(env)), file=out)
        return _run(runner, weights_argv(env), _child_env(env, False))
    proxy = (args.proxy_auth or ("on" if env == c.PROD_ENVIRONMENT else "off")) == "on"
    print("deploying: " + " ".join(deploy_argv(env)) + f"  (wake proxy auth {'on' if proxy else 'off'})", file=out)
    rc = _run(runner, deploy_argv(env), _child_env(env, proxy))
    if rc == EXIT_OK and not args.no_real_models:
        print("deploying: " + " ".join(rm_deploy_argv(env)), file=out)
        rc = _run(runner, rm_deploy_argv(env), {**_child_env(env, proxy), "CLIPCART_REAL_MODELS": "1"})
    if rc == EXIT_OK:
        url = api.wake_url(env)
        if url:
            wake = _read_wake_file(env)
            wake["MODAL_WAKE_URL"] = url
            _write_wake_file(env, wake)
            print(f"wake URL: {url} (also saved next to the token in {wake_file(env)})", file=out)
    return rc


if __name__ == "__main__":
    sys.exit(main())
