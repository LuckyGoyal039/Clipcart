"""Worker test fixtures. The socket guard and offline env come from ai_worker/conftest.py."""

from __future__ import annotations

import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

import imgutil


@pytest.fixture
def no_modal(monkeypatch: pytest.MonkeyPatch) -> Callable[[], None]:
    """Hide any already-imported `modal` (other tests may import it) and return a checker that
    asserts nothing imported it again. Originals are restored after the test."""
    for name in list(sys.modules):
        if name == "modal" or name.startswith("modal.") or name == "clipcart_worker.modal_app":
            monkeypatch.delitem(sys.modules, name)

    def check() -> None:
        leaked = sorted(n for n in sys.modules if n == "modal" or n.startswith("modal.") or n.endswith(".modal_app"))
        assert leaked == [], f"modal was imported on a free path: {leaked[:5]}"

    return check


@pytest.fixture
def ref_file(tmp_path: Path) -> Path:
    p = tmp_path / "my ref photo é.png"  # spaces + unicode in the path
    p.write_bytes(imgutil.face_png(512, 512, seed=5))
    return p


@pytest.fixture
def run_main(capsys: pytest.CaptureFixture[str]):
    from clipcart_worker import cli

    def _run(argv: list[str], backend: Any = None) -> tuple[int, dict[str, Any]]:
        code = cli.main(argv, backend=backend)
        out = capsys.readouterr().out
        lines = [ln for ln in out.splitlines() if ln.strip()]
        assert len(lines) == 1, f"exactly one stdout line expected, got {lines!r}"
        assert lines[0].isascii()
        payload = json.loads(lines[0])
        assert payload["exitCode"] == code
        return code, payload

    return _run
