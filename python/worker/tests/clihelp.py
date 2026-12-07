"""Helpers for CLI tests: in-process runs with a JSON capture, and guarded subprocess runs."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

WORKER_TESTS = Path(__file__).resolve().parent
PYTHON_DIR = WORKER_TESTS.parents[1]
CORE_TESTS = PYTHON_DIR / "core" / "tests"
FAKE_CLI = WORKER_TESTS / "fake_cli.py"
NETGUARD_SITE = WORKER_TESTS / "_netguard"


@dataclass
class Run:
    code: int
    stdout: str
    stderr: str

    @property
    def lines(self) -> list[str]:
        return [ln for ln in self.stdout.splitlines() if ln.strip()]

    @property
    def json(self) -> dict[str, Any]:
        assert len(self.lines) == 1, f"expected exactly one stdout line, got {self.lines!r}\nstderr:\n{self.stderr[-2000:]}"
        line = self.lines[0]
        assert line.isascii(), "stdout JSON must be ASCII-only"
        return json.loads(line)


def guarded_env(models_dir: Path, extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in ("CLIPCART_ALLOW_PAID", "PYTHONPATH", "PYTHONSTARTUP")}
    env.update(
        {
            "CLIPCART_NETGUARD": "1",
            "CLIPCART_NETGUARD_DIR": str(CORE_TESTS),
            "PYTHONPATH": str(NETGUARD_SITE),
            "CLIPCART_MODELS_DIR": str(models_dir),
            "HF_HUB_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "PYTHONIOENCODING": "cp1252",  # what a Windows console gives; stdout must still be valid ASCII JSON
            "PYTHONUTF8": "0",
        }
    )
    env.update(extra or {})
    return env


def run_subprocess(args: list[str], *, cwd: Path, models_dir: Path, extra_env: dict[str, str] | None = None,
                   timeout: float = 120) -> Run:
    proc = subprocess.run(
        args,
        cwd=str(cwd),
        env=guarded_env(models_dir, extra_env),
        capture_output=True,
        timeout=timeout,
        stdin=subprocess.DEVNULL,
    )
    out = proc.stdout.decode("ascii", errors="strict")
    err = proc.stderr.decode("utf-8", errors="replace")
    assert "CLIPCART-NETGUARD-BLOCKED" not in err, err
    assert "Traceback" not in err, err[-3000:]
    return Run(proc.returncode, out, err)


def fake_cli_cmd(*argv: str) -> list[str]:
    return [sys.executable, str(FAKE_CLI), *argv]


def real_cli_cmd(*argv: str) -> list[str]:
    """The installed `clipcart-m0` console script from this venv."""
    scripts = Path(sys.executable).parent
    exe = shutil.which("clipcart-m0", path=str(scripts))
    assert exe, f"clipcart-m0 entry point not found next to {sys.executable}"
    return [exe, *argv]


def uv_exe() -> str:
    exe = os.environ.get("UV") or shutil.which("uv")
    assert exe, "uv is required for these tests (it is the documented runner)"
    return exe
