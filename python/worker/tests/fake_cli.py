"""Test-only CLI entry: the SAME `cli.main` with an in-process fake engine and fake face analyzer.

No GPU, no Modal, no network, no weights. Results are marked pipeline="fake", gpuType=null,
costUsd="0.000000", so they can never be mistaken for a real run.

    uv run --frozen --offline python worker/tests/fake_cli.py generate --ref PATH --prompt "portrait" --seed 42

Test-only fault injection (stripped before cli.main sees argv):  --fault NAME  (see FAULTS).
"""

from __future__ import annotations

import contextlib
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

_TESTS = Path(__file__).resolve().parent
_CORE_TESTS = _TESTS.parents[1] / "core" / "tests"
for _p in (str(_CORE_TESTS), str(_TESTS)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import fakes  # noqa: E402

from clipcart_core.errors import ErrorCode, JobError  # noqa: E402
from clipcart_core.job import load_error_outcome, run_job  # noqa: E402
from clipcart_core.timing import Deadline  # noqa: E402
from clipcart_worker import cli  # noqa: E402
from clipcart_worker import config as cfg  # noqa: E402

ENGINE_FAULTS = {"oom", "accel", "runtime", "memory", "nan", "soft_deadline"}
LOAD_FAULTS = {"weights_missing", "model_load_failed"}
CLIENT_FAULTS = {
    "client_deadline",
    "platform_timeout",
    "output_expired",
    "container_lost",
    "modal_auth",
    "modal_unreachable",
    "deserialization",
    "modal_error",
}
OTHER_FAULTS = {"bad_result", "ctrl_c", "local_crash", "write_fail"}
FAULTS = ENGINE_FAULTS | LOAD_FAULTS | CLIENT_FAULTS | OTHER_FAULTS


def _engine_fault(name: str) -> Any:
    if name in ("oom", "accel"):
        import torch

        return (lambda: torch.OutOfMemoryError("fake OOM")) if name == "oom" else (lambda: torch.AcceleratorError("fake"))
    return {"runtime": RuntimeError("fake crash"), "memory": MemoryError()}.get(name)


def _client_exception(name: str) -> tuple[BaseException, bool]:
    if name == "client_deadline":
        return TimeoutError("fake client deadline"), True
    if name == "modal_unreachable":
        return OSError("fake: connection refused"), False
    import modal.exception as mx  # only on these test-only fault paths

    return {
        "platform_timeout": (mx.FunctionTimeoutError("fake"), True),
        "output_expired": (mx.OutputExpiredError("fake"), True),
        "container_lost": (mx.RemoteError("fake"), True),
        "modal_auth": (mx.AuthError("fake"), False),
        "deserialization": (mx.DeserializationError("fake"), True),
        "modal_error": (mx.Error("fake: budget exceeded"), True),
    }[name]


class _LocalSession:
    def __init__(self, backend: LocalBackend) -> None:
        self.backend = backend
        self.world = fakes.FakeWorld()
        f = backend.fault
        self.engine = fakes.FakeEngine(self.world, fault=_engine_fault(f) if f else None, nan=(f == "nan"))
        self.faces = fakes.FakeFaceAnalyzer(self.world)
        self.calls = 0

    def generate(self, request: dict[str, Any], reference: bytes, request_id: str, timeout_s: float) -> dict[str, Any]:
        f = self.backend.fault
        self.calls += 1
        self.backend.requests.append(request)
        if f == "ctrl_c":
            raise KeyboardInterrupt
        if f == "local_crash":
            raise RuntimeError("fake local crash")
        if f in CLIENT_FAULTS:
            exc, submitted = _client_exception(f)
            classified = cli.classify_client_exception(exc, submitted)
            if isinstance(classified, cli.Canceled):
                raise KeyboardInterrupt
            raise classified
        if f in LOAD_FAULTS:
            err = JobError(ErrorCode.INTERNAL, f, "fake load failure", stage="load")
            return load_error_outcome(err, request_id, 0)
        if f == "bad_result":
            return {"status": "succeeded", "requestId": request_id, "result": {"faceDetected": "yes"}}
        if f == "soft_deadline":
            ticks = [0.0]

            def clock() -> float:
                ticks[0] += 200.0
                return ticks[0]

            deadline = Deadline(cfg.SOFT_DEADLINE_S, clock=clock)
        else:
            deadline = Deadline(cfg.SOFT_DEADLINE_S)
        return run_job(
            request,
            reference,
            engine=self.engine,
            faces=self.faces,
            request_id=request_id,
            cold_start_ms=0,
            gpu_type=None,
            deadline=deadline,
            pipeline="fake",
        )


class LocalBackend:
    """In-process backend: not paid, so Gate G and --confirm-spend do not apply."""

    pipeline = "fake"
    paid = False
    gpu_type = None

    def __init__(self, fault: str | None = None) -> None:
        if fault is not None and fault not in FAULTS:
            raise ValueError(f"unknown fault {fault!r}; choose from {sorted(FAULTS)}")
        self.fault = fault
        self.requests: list[dict[str, Any]] = []
        self.sessions = 0

    @contextlib.contextmanager
    def session(self) -> Iterator[_LocalSession]:
        self.sessions += 1
        yield _LocalSession(self)


def split_fault(argv: list[str]) -> tuple[str | None, list[str]]:
    rest, fault, i = [], None, 0
    while i < len(argv):
        if argv[i] == "--fault" and i + 1 < len(argv):
            fault, i = argv[i + 1], i + 2
            continue
        if argv[i].startswith("--fault="):
            fault, i = argv[i].split("=", 1)[1], i + 1
            continue
        rest.append(argv[i])
        i += 1
    return fault, rest


def main(argv: list[str] | None = None) -> int:
    fault, rest = split_fault(list(sys.argv[1:] if argv is None else argv))
    if fault is not None and fault not in FAULTS:
        err = JobError(ErrorCode.VALIDATION_FAILED, "invalid_request", f"unknown --fault; choose from {sorted(FAULTS)}",
                       stage="validate", errors=[{"path": "fault", "message": "unknown fault"}])
        payload = cli._failure("usage", err, None)
        cli._emit(sys.stdout, payload)
        return int(payload["exitCode"])
    if fault == "write_fail":

        def _fail(*_a: Any, **_k: Any) -> dict[str, Any]:
            raise OSError("fake: disk full")

        cli._write_outputs = _fail  # type: ignore[assignment]
        fault = None
    return cli.main(rest, backend=LocalBackend(fault))


if __name__ == "__main__":
    raise SystemExit(main())
