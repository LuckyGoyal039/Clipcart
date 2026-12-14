"""`clipcart-m0`: the M0 laptop CLI (generate, fetch-local, setup-weights, smoke).

Stdout discipline: main() points sys.stdout at stderr for the whole run and, at the end, writes
exactly ONE ASCII JSON line to the real stdout on every path. Logs go to stderr.

Free checks run first (flags, contract ranges, reference file, optional local face check, --out),
then Gate G (CLIPCART_ALLOW_PAID=1 -> else exit 14), then --confirm-spend (else exit 15, a dry run
that prints the worst-case cost). `modal` is imported only after both pass. `modal run` is never
used: this module owns the launcher (argparse + app.run() + spawn/get).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal, Protocol

from pydantic import BaseModel, ConfigDict, ValidationError

from clipcart_core.errors import ErrorCode, JobError, reason_spec
from clipcart_core.images import MAX_REFERENCE_BYTES, load_reference
from clipcart_core.log import get_logger
from clipcart_core.request import GenerationRequest, resolve_seed, validate_request
from clipcart_worker import config as cfg
from clipcart_worker import gate
from clipcart_worker.exit_codes import EXIT_CANCELED, EXIT_SUCCEEDED, exit_for

PROG: Final[str] = "clipcart-m0"
DEFAULT_OUT_ROOT: Final[str] = "m0-output"
_HERE: Final[Path] = Path(__file__).resolve()
# ai_worker/core/tests/fixtures (committed synthetic faces, step A12). Used by `smoke` only.
FIXTURES_DIR: Path = _HERE.parents[3] / "core" / "tests" / "fixtures" if len(_HERE.parents) > 3 else Path("fixtures")
FIXTURE_A: Final[str] = "synthetic_face_a.webp"
FIXTURE_B: Final[str] = "synthetic_face_b.webp"

_WINDOWS_DEVICE_NAMES: Final[frozenset[str]] = frozenset(
    {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
    | {f"COM{i}" for i in range(10)}
    | {f"LPT{i}" for i in range(10)}
    | {f"COM{c}" for c in "¹²³"}
    | {f"LPT{c}" for c in "¹²³"}
)
_INT_RE: Final[re.Pattern[str]] = re.compile(r"[+-]?[0-9]{1,30}\Z", re.ASCII)
_FLOAT_RE: Final[re.Pattern[str]] = re.compile(r"[+-]?(?:[0-9]{1,30}(?:\.[0-9]{0,30})?|\.[0-9]{1,30})(?:[eE][+-]?[0-9]{1,4})?\Z", re.ASCII)


# =============================================================================== small helpers
class _UsageError(Exception):
    pass


class _HelpExit(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    """argparse that never exits with code 2: flag errors become exit 10 + JSON."""

    def error(self, message: str) -> None:  # type: ignore[override]
        raise _UsageError(message)

    def exit(self, status: int = 0, message: str | None = None) -> None:  # type: ignore[override]
        if message:
            sys.stderr.write(message)
        if status == 0:
            raise _HelpExit()
        raise _UsageError(message or "invalid arguments")


def new_request_id() -> str:
    return "req_" + uuid.uuid4().hex


def _invalid_request(errors: list[dict[str, str]], message: str | None = None) -> JobError:
    n = len(errors)
    return JobError(
        ErrorCode.VALIDATION_FAILED,
        "invalid_request",
        message or f"{n} field{'s are' if n != 1 else ' is'} invalid.",
        stage="validate",
        errors=errors,
    )


def _invalid_reference(message: str) -> JobError:
    return JobError(
        ErrorCode.VALIDATION_FAILED,
        "invalid_reference",
        message,
        stage="validate",
        errors=[{"path": "reference", "message": message}],
    )


def _out_unusable(message: str) -> JobError:
    return JobError(
        ErrorCode.VALIDATION_FAILED,
        "output_path_unusable",
        message,
        stage="validate",
        errors=[{"path": "out", "message": message}],
    )


def parse_int_strict(text: str) -> int:
    """'42' -> 42. Rejects '3.5', 'true', 'nan', 'inf', '1e3', '1_000', non-ASCII digits."""
    if not isinstance(text, str) or not _INT_RE.match(text):
        raise ValueError("Must be an integer")
    return int(text)


def parse_float_strict(text: str) -> float:
    """'5', '5.5', '1e-1' -> float. Rejects 'nan', 'inf', 'true', '0x10', non-ASCII digits."""
    if not isinstance(text, str) or not _FLOAT_RE.match(text):
        raise ValueError("Must be a number")
    value = float(text)
    if value != value or value in (float("inf"), float("-inf")):
        raise ValueError("Must be a finite number")
    return value


def is_windows_device_name(path: Path) -> bool:
    name = path.name
    stem = name.split(".")[0].rstrip(" .").upper()
    return stem in _WINDOWS_DEVICE_NAMES


def read_reference_file(path_text: str) -> bytes:
    """stat() BEFORE reading: regular file, 1..5,242,880 bytes. Raises JobError(invalid_reference)."""
    p = Path(path_text)
    if not path_text or is_windows_device_name(p):
        raise _invalid_reference("Reference path is not a regular file.")
    try:
        st = os.stat(p)
    except (OSError, ValueError):
        raise _invalid_reference("Reference file not found or not readable.") from None
    if stat.S_ISDIR(st.st_mode):
        raise _invalid_reference("Reference path is a directory.")
    if not stat.S_ISREG(st.st_mode):
        raise _invalid_reference("Reference path is not a regular file.")
    if st.st_size == 0:
        raise _invalid_reference("Reference file is empty.")
    if st.st_size > MAX_REFERENCE_BYTES:
        raise _invalid_reference(f"Reference file is larger than {MAX_REFERENCE_BYTES} bytes.")
    try:
        with open(p, "rb") as f:
            data = f.read(MAX_REFERENCE_BYTES + 1)
    except OSError:
        raise _invalid_reference("Reference file not found or not readable.") from None
    if len(data) == 0:
        raise _invalid_reference("Reference file is empty.")
    if len(data) > MAX_REFERENCE_BYTES:
        raise _invalid_reference(f"Reference file is larger than {MAX_REFERENCE_BYTES} bytes.")
    return data


def check_out_dir(out_arg: str | None, default_name: str) -> Path:
    """--out must not exist and its parent must be writable. Nothing is created here (dry runs stay clean)."""
    out = Path(out_arg) if out_arg else Path(DEFAULT_OUT_ROOT) / default_name
    if out_arg is not None and (not out_arg.strip() or is_windows_device_name(out)):
        raise _out_unusable("--out is not a usable directory path.")
    if out.exists() or out.is_symlink():
        raise _out_unusable(f"--out already exists: {out}")
    parent = out.parent if str(out.parent) else Path(".")
    if out_arg is None:
        # Default root is created at write time; probe the nearest existing ancestor now.
        probe = parent
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        parent_for_probe = probe
    else:
        if not parent.is_dir():
            raise _out_unusable(f"Parent directory of --out does not exist: {parent}")
        parent_for_probe = parent
    try:
        fd, tmp = tempfile.mkstemp(prefix=".clipcart-probe-", dir=str(parent_for_probe))
        os.close(fd)
        os.unlink(tmp)
    except OSError:
        raise _out_unusable(f"Parent directory of --out is not writable: {parent_for_probe}") from None
    return out


# =============================================================================== payload
def _payload(
    command: str,
    *,
    request_id: str | None,
    exit_code: int,
    status: str,
    error: JobError | None = None,
    **extra: Any,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "status": status,
        "command": command,
        "requestId": request_id,
        "exitCode": exit_code,
        "error": error.to_dict() if error is not None else None,
        "result": None,
    }
    body.update(extra)
    return body


def _failure(command: str, err: JobError, request_id: str | None, **extra: Any) -> dict[str, Any]:
    return _payload(command, request_id=request_id, exit_code=exit_for(err.code, err.reason), status="failed", error=err, **extra)


def _emit(stream: Any, payload: Mapping[str, Any]) -> None:
    try:
        line = json.dumps(payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False, default=_json_default)
    except (TypeError, ValueError):
        err = JobError(ErrorCode.INTERNAL, "unexpected_local", "Result could not be serialized.", stage="cli")
        line = json.dumps(_failure(str(payload.get("command", "?")), err, payload.get("requestId")), ensure_ascii=True)
    try:
        stream.write(line + "\n")
        stream.flush()
    except (OSError, ValueError):
        pass


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Path):
        return str(obj)
    raise TypeError(f"not JSON serializable: {type(obj).__name__}")


# =============================================================================== backends
class Session(Protocol):
    def generate(self, request: dict[str, Any], reference: bytes, request_id: str, timeout_s: float) -> dict[str, Any]:
        """The remote outcome dict. Raises JobError (classified client failure) or KeyboardInterrupt."""
        ...


class Backend(Protocol):
    pipeline: str  # "real" | "fake"
    paid: bool  # True: Gate G and --confirm-spend apply
    gpu_type: str | None

    def session(self) -> contextlib.AbstractContextManager[Session]: ...


class Canceled(Exception):
    """Marker returned by classify_client_exception for Ctrl-C."""


def classify_client_exception(exc: BaseException, submitted: bool) -> JobError | Canceled:
    """Classification order (plan 7.3). modal is imported lazily here, never on a free path."""
    if isinstance(exc, KeyboardInterrupt):
        return Canceled()
    if isinstance(exc, JobError):
        return exc
    if isinstance(exc, gate.PaidGateClosed):
        return JobError(ErrorCode.GENERATION_DISABLED, "paid_gate_closed", str(exc), stage="client")
    mx = _modal_exception_module()
    if mx is not None and isinstance(exc, mx.FunctionTimeoutError):
        return JobError(ErrorCode.TIMEOUT, "platform_timeout", "The GPU call hit the platform timeout.", stage="client")
    if mx is not None and isinstance(exc, mx.OutputExpiredError):
        return JobError(ErrorCode.WORKER_CRASHED, "container_lost", "The GPU call's output expired.", stage="client")
    if isinstance(exc, TimeoutError):  # builtin; modal's TimeoutError is NOT a subclass of it
        return JobError(
            ErrorCode.TIMEOUT, "client_deadline", "No result before the client deadline; the call was canceled.", stage="client"
        )
    if mx is not None and isinstance(exc, mx.AuthError):
        return JobError(ErrorCode.INTERNAL, "modal_auth", "Modal authentication failed; run `modal token new`.", stage="client")
    if not submitted and ((mx is not None and isinstance(exc, mx.ConnectionError)) or isinstance(exc, OSError)):
        return JobError(ErrorCode.INTERNAL, "modal_unreachable", "Could not reach Modal.", stage="client")
    if mx is not None and isinstance(exc, mx.DeserializationError):
        return JobError(ErrorCode.INTERNAL, "bad_remote_result", "The GPU result could not be read.", stage="client")
    if submitted and mx is not None and isinstance(exc, (mx.RemoteError, mx.FunctionCallError, mx.ExecutionError)):
        return JobError(ErrorCode.WORKER_CRASHED, "container_lost", "The GPU container was lost.", stage="client",
                        details={"exceptionType": type(exc).__name__})
    if mx is not None and isinstance(exc, mx.Error):
        return JobError(ErrorCode.INTERNAL, "modal_error", "Modal refused or failed the request.", stage="client",
                        details={"exceptionType": type(exc).__name__})
    return JobError(ErrorCode.INTERNAL, "unexpected_local", "An unexpected local error occurred.", stage="client",
                    details={"exceptionType": type(exc).__name__})


def _modal_exception_module() -> Any:
    """modal.exception if modal is importable; a failure here must not mask the original error."""
    try:
        import modal.exception as mx
    except Exception:  # noqa: BLE001
        return None
    return mx


def wait_for_result(call: Any, timeout_s: float) -> Any:
    """call.get(timeout) with cancellation: on the client deadline or Ctrl-C the call is canceled with
    terminate_containers=True before the exception propagates."""
    try:
        return call.get(timeout=timeout_s)
    except BaseException as exc:
        mx = _modal_exception_module()
        modal_timeout = mx is not None and isinstance(exc, mx.TimeoutError)
        if isinstance(exc, KeyboardInterrupt) or (isinstance(exc, TimeoutError) and not modal_timeout):
            try:
                call.cancel(terminate_containers=True)
            except Exception as cancel_exc:  # noqa: BLE001 - still report the original failure
                get_logger().warning("cancel_failed", error=type(cancel_exc).__name__)
        raise


class _ModalSession:
    def __init__(self, generator: Any) -> None:
        self._generator = generator

    def generate(self, request: dict[str, Any], reference: bytes, request_id: str, timeout_s: float) -> dict[str, Any]:
        submitted = False
        try:
            call = self._generator.generate.spawn(request, reference, request_id)
            submitted = True
            return wait_for_result(call, timeout_s)
        except KeyboardInterrupt:
            raise
        except Exception as exc:
            classified = classify_client_exception(exc, submitted)
            if isinstance(classified, Canceled):  # pragma: no cover - KeyboardInterrupt handled above
                raise KeyboardInterrupt from exc
            raise classified from None


def preflight_volume() -> None:
    """Free check before any container starts: the Volume's READY.json must match this MANIFEST."""
    import modal
    import modal.exception as mx

    from clipcart_core import weights as w

    missing = JobError(
        ErrorCode.INTERNAL, "weights_missing", "The weights Volume is not ready; run setup-weights.", stage="preflight"
    )
    try:
        vol = modal.Volume.from_name(cfg.VOLUME_NAME, create_if_missing=False)
        data = b"".join(vol.read_file(w.READY_FILE))
    except (mx.NotFoundError, FileNotFoundError):  # no Volume, or no READY.json in it
        raise missing from None
    try:
        ready = json.loads(data.decode("utf-8"))
    except ValueError:
        raise missing from None
    if not isinstance(ready, dict) or ready.get("manifestSha256") != w.MANIFEST.sha256() or not set(
        w.ALL_COMPONENTS
    ).issubset(set(ready.get("components") or [])):
        raise missing


class ModalBackend:
    pipeline = "real"
    paid = True
    gpu_type: str | None = cfg.GPU

    @contextlib.contextmanager
    def session(self) -> Iterator[Session]:
        submitted = False
        try:
            from clipcart_worker import modal_app  # Gate G layer (b) re-checks at import

            preflight_volume()
            ctx = modal_app.app.run()
            ctx.__enter__()
        except KeyboardInterrupt:
            raise
        except Exception as exc:
            classified = classify_client_exception(exc, submitted)
            raise (KeyboardInterrupt() if isinstance(classified, Canceled) else classified) from None
        try:
            yield _ModalSession(modal_app.Generator())
        except BaseException:
            with contextlib.suppress(Exception):
                ctx.__exit__(*sys.exc_info())
            raise
        else:
            with contextlib.suppress(Exception):
                ctx.__exit__(None, None, None)


# =============================================================================== remote result check
class _RemoteOutcome(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    status: Literal["succeeded", "failed"]
    requestId: str  # noqa: N815 - wire name
    result: dict[str, Any] | None
    error: dict[str, Any] | None
    imageWebp: bytes | None  # noqa: N815
    retire: bool
    timings: dict[str, Any]


class _RemoteError(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    code: str
    reason: str
    message: str
    retryable: bool
    stage: str
    errors: list[dict[str, str]]
    details: dict[str, Any]


class _Scores(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    arcface: float | None


class _ImageInfo(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    width: int
    height: int
    bytes: int
    sha256: str


class _ResultCore(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True)
    seed: int
    prompt: str
    faceDetected: bool  # noqa: N815
    scores: _Scores
    image: _ImageInfo
    timings: dict[str, Any]
    costUsd: str  # noqa: N815
    warnings: list[str]


def validate_remote_outcome(obj: Any, request_id: str) -> dict[str, Any]:
    """Schema + consistency checks on what came back. Raises JobError(INTERNAL, bad_remote_result)."""
    bad = JobError(ErrorCode.INTERNAL, "bad_remote_result", "The GPU result did not match the expected schema.", stage="client")
    try:
        outcome = _RemoteOutcome.model_validate(obj)
        if outcome.requestId != request_id:
            raise ValueError("requestId mismatch")
        if outcome.status == "succeeded":
            if outcome.error is not None or outcome.result is None or not outcome.imageWebp:
                raise ValueError("inconsistent success")
            core = _ResultCore.model_validate(outcome.result)
            if core.image.sha256 != hashlib.sha256(outcome.imageWebp).hexdigest() or core.image.bytes != len(outcome.imageWebp):
                raise ValueError("image digest mismatch")
            if core.faceDetected != (core.scores.arcface is not None):
                raise ValueError("faceDetected/arcface mismatch")
            if core.scores.arcface is not None and not (-1.0 <= core.scores.arcface <= 1.0):
                raise ValueError("arcface out of range")
            if not re.fullmatch(r"\d+\.\d{6}", core.costUsd):
                raise ValueError("costUsd is not a Money string")
        else:
            if outcome.error is None or outcome.result is not None or outcome.imageWebp is not None:
                raise ValueError("inconsistent failure")
            err = _RemoteError.model_validate(outcome.error)
            spec = reason_spec(err.code, err.reason)
            if spec.retryable != err.retryable or "remote" not in spec.origins:
                raise ValueError("error does not match the catalogue")
    except (ValidationError, ValueError, KeyError, TypeError):
        raise bad from None
    return dict(obj)


def _job_error_from_dict(d: Mapping[str, Any]) -> JobError:
    return JobError(
        d["code"], d["reason"], d["message"], stage=d["stage"], errors=d.get("errors") or [], details=d.get("details") or {}
    )


# =============================================================================== generate
@dataclass
class _GenerateInputs:
    request: GenerationRequest
    reference: bytes
    out: Path
    warnings: list[str] = field(default_factory=list)


def _build_raw_request(args: argparse.Namespace) -> dict[str, Any]:
    errors: list[dict[str, str]] = []
    raw: dict[str, Any] = {"prompt": args.prompt}
    if args.negative_prompt is not None:
        raw["negativePrompt"] = args.negative_prompt
    settings: dict[str, Any] = {}
    int_flags = (("seed", "seed", None), ("steps", "steps", "settings"), ("width", "width", "settings"), ("height", "height", "settings"))
    float_flags = (("guidance", "guidanceScale", "settings"), ("identity_strength", "identityStrength", "settings"))
    for attr, key, where in int_flags:
        text = getattr(args, attr)
        if text is None:
            continue
        try:
            value: Any = parse_int_strict(text)
        except ValueError as exc:
            errors.append({"path": f"{where}.{key}" if where else key, "message": str(exc)})
            continue
        (settings if where else raw)[key] = value
    for attr, key, where in float_flags:
        text = getattr(args, attr)
        if text is None:
            continue
        try:
            settings[key] = parse_float_strict(text)
        except ValueError as exc:
            errors.append({"path": f"{where}.{key}", "message": str(exc)})
    if errors:
        raise _invalid_request(errors)
    if settings:
        raw["settings"] = settings
    return raw


def _local_face_check(reference: bytes, warnings: list[str]) -> None:
    """Optional, free: NO_FACE_IN_REFERENCE before any spend, when local face models are present."""
    from clipcart_core import weights as w
    from clipcart_core.face import face_models_present

    models_dir = w.default_models_dir()
    if not face_models_present(models_dir):
        warnings.append("local_face_check_skipped")
        return
    from clipcart_core.face import InsightFaceAnalyzer
    from clipcart_core.job import prepare_reference

    try:
        analyzer = InsightFaceAnalyzer(models_dir)
    except Exception as exc:  # noqa: BLE001 - a broken local model must not block the paid path
        get_logger().warning("local_face_check_unavailable", error=type(exc).__name__)
        warnings.append("local_face_check_skipped")
        return
    try:
        prepare_reference(reference, analyzer)  # raises JobError(NO_FACE_IN_REFERENCE) -> exit 13
    except JobError:
        raise
    except Exception as exc:  # noqa: BLE001 - a local ONNX failure skips the optional check, never blocks
        get_logger().warning("local_face_check_failed", error=type(exc).__name__)
        warnings.append("local_face_check_skipped")


def _prepare_generate(args: argparse.Namespace, request_id: str) -> _GenerateInputs:
    raw = _build_raw_request(args)  # step 1: strict flag parsing -> exit 10
    reference = read_reference_file(args.ref)  # step 2: stat before read -> exit 11
    req = validate_request(raw)  # step 3: contract -> exit 10
    req = req.model_copy(update={"seed": resolve_seed(req.seed)})  # random seed < 2^53, echoed
    ref = load_reference(reference)  # step 4: C1, C2 -> exit 11
    warnings = list(ref.warnings)
    _local_face_check(reference, warnings)  # step 5: optional -> exit 13
    out = check_out_dir(args.out, request_id)  # step 6 -> exit 12
    return _GenerateInputs(request=req, reference=reference, out=out, warnings=warnings)


def _paid_checks(command: str, confirm: bool, worst: str, request_id: str | None, **extra: Any) -> dict[str, Any] | None:
    """Gate G (exit 14) then --confirm-spend (exit 15). Returns a payload to stop with, or None to go on."""
    if not gate.paid_gate_open():
        err = JobError(
            ErrorCode.GENERATION_DISABLED,
            "paid_gate_closed",
            "Paid phase is closed (Gate G). Set CLIPCART_ALLOW_PAID=1 only after Gate G is confirmed.",
            stage="gate",
        )
        return _failure(command, err, request_id, worstCaseCostUsd=worst, **extra)
    if not confirm:
        err = JobError(
            ErrorCode.GENERATION_DISABLED,
            "spend_not_confirmed",
            f"Dry run: input is valid. Worst case cost is ${worst}. Add --confirm-spend to run.",
            stage="gate",
        )
        return _failure(command, err, request_id, worstCaseCostUsd=worst, **extra)
    return None


def _write_outputs(out: Path, webp: bytes, payload_for_file: Callable[[str], dict[str, Any]]) -> dict[str, Any]:
    out.mkdir(parents=True, exist_ok=False)
    image_path = out / "image.webp"
    image_path.write_bytes(webp)
    payload = payload_for_file(str(image_path))
    (out / "result.json").write_text(
        json.dumps(payload, ensure_ascii=True, indent=2, allow_nan=False, default=_json_default) + "\n", encoding="ascii"
    )
    return payload


def _fallback_image(request_id: str, webp: bytes) -> str | None:
    try:
        d = Path(tempfile.gettempdir()) / "clipcart"
        d.mkdir(parents=True, exist_ok=True)
        p = d / f"{request_id}.webp"
        p.write_bytes(webp)
        return str(p)
    except OSError:
        return None


def finish_outcome(
    command: str,
    outcome: dict[str, Any],
    *,
    request_id: str,
    out: Path,
    pipeline: str,
    worst: str,
    started: float,
    local_warnings: list[str],
) -> dict[str, Any]:
    """Validate the remote dict, write image.webp + result.json, build the stdout payload."""
    outcome = validate_remote_outcome(outcome, request_id)
    total_ms = int(round((time.perf_counter() - started) * 1000))
    if outcome["status"] == "failed":
        err = _job_error_from_dict(outcome["error"])
        timings = dict(outcome["timings"])
        timings["totalMs"] = total_ms
        payload = _failure(command, err, request_id, pipeline=pipeline, worstCaseCostUsd=worst, result=None, timings=timings)
        with contextlib.suppress(OSError):
            out.mkdir(parents=True, exist_ok=False)
            (out / "result.json").write_text(json.dumps(payload, ensure_ascii=True, indent=2) + "\n", encoding="ascii")
        return payload

    result = dict(outcome["result"])
    result["timings"] = {**result["timings"], "totalMs": total_ms}
    for w in local_warnings:
        if w not in result["warnings"]:
            result["warnings"] = [*result["warnings"], w]
    webp: bytes = outcome["imageWebp"]

    def build(image_path: str) -> dict[str, Any]:
        res = dict(result)
        res["image"] = {"path": image_path, **result["image"]}
        return _payload(
            command,
            request_id=request_id,
            exit_code=EXIT_SUCCEEDED,
            status="succeeded",
            pipeline=pipeline,
            worstCaseCostUsd=worst,
            result=res,
            outDir=str(out),
        )

    try:
        return _write_outputs(out, webp, build)
    except OSError:
        fallback = _fallback_image(request_id, webp)
        err = JobError(
            ErrorCode.INTERNAL,
            "output_write_failed",
            "Could not write the output directory; the image was saved to the temp fallback.",
            stage="write",
            details={"fallbackImagePath": fallback},
        )
        res = dict(result)
        res["image"] = {"path": fallback, **result["image"]}
        return _failure(command, err, request_id, pipeline=pipeline, worstCaseCostUsd=worst, result=res,
                        fallbackImagePath=fallback)


def cmd_generate(args: argparse.Namespace, backend: Backend) -> dict[str, Any]:
    request_id = new_request_id()
    log = get_logger(requestId=request_id)
    worst = cfg.WORST_CASE_USD["generate"] if backend.paid else "0.000000"
    started = time.perf_counter()
    try:
        inputs = _prepare_generate(args, request_id)
    except JobError as err:
        return _failure("generate", err, request_id, pipeline=backend.pipeline, worstCaseCostUsd=worst)
    if backend.paid:
        stop = _paid_checks("generate", bool(args.confirm_spend), worst, request_id, pipeline=backend.pipeline,
                            warnings=inputs.warnings)
        if stop is not None:
            return stop
    log.info("generate_submit", stage="client", pipeline=backend.pipeline)
    request = inputs.request.to_camel()
    try:
        with backend.session() as session:
            outcome = session.generate(request, inputs.reference, request_id, float(cfg.CLIENT_DEADLINE_S))
    except JobError as err:
        return _failure("generate", err, request_id, pipeline=backend.pipeline, worstCaseCostUsd=worst)
    except KeyboardInterrupt:
        # The call was canceled (terminate_containers=True) and app.run() has been left.
        return _payload("generate", request_id=request_id, exit_code=EXIT_CANCELED, status="canceled",
                        pipeline=backend.pipeline, worstCaseCostUsd=worst)
    try:
        return finish_outcome(
            "generate",
            outcome,
            request_id=request_id,
            out=inputs.out,
            pipeline=backend.pipeline,
            worst=worst,
            started=started,
            local_warnings=inputs.warnings,
        )
    except JobError as err:
        return _failure("generate", err, request_id, pipeline=backend.pipeline, worstCaseCostUsd=worst)


# =============================================================================== fetch-local / setup-weights
def cmd_fetch_local(args: argparse.Namespace, backend: Backend) -> dict[str, Any]:
    """Free: downloads face models (and optionally the diffusion weights) to the local models dir."""
    from clipcart_core import weights as w

    models_dir = w.default_models_dir()
    try:
        summary = w.fetch(models_dir, include_diffusion=bool(args.with_diffusion))
    except w.WeightsError as exc:
        err = JobError(ErrorCode.INTERNAL, "weights_missing", f"fetch-local failed: {exc}", stage="fetch")
        return _failure("fetch-local", err, None, modelsDir=str(models_dir))
    return _payload("fetch-local", request_id=None, exit_code=EXIT_SUCCEEDED, status="succeeded",
                    modelsDir=str(models_dir), summary=summary)


def cmd_setup_weights(args: argparse.Namespace, backend: Backend) -> dict[str, Any]:
    worst = cfg.WORST_CASE_USD["setup-weights"]
    stop = _paid_checks("setup-weights", bool(args.confirm_spend), worst, None)
    if stop is not None:
        return stop
    submitted = False
    try:
        import modal

        from clipcart_worker import modal_app

        vol = modal.Volume.from_name(cfg.VOLUME_NAME, create_if_missing=True)  # the only place it is created
        vol.hydrate()
        with modal_app.app.run():
            call = modal_app.fetch_weights.spawn()
            submitted = True
            summary = wait_for_result(call, float(cfg.SETUP_CLIENT_DEADLINE_S))
    except KeyboardInterrupt:
        raise
    except Exception as exc:
        classified = classify_client_exception(exc, submitted)
        if isinstance(classified, Canceled):  # pragma: no cover
            raise KeyboardInterrupt from exc
        return _failure("setup-weights", classified, None, worstCaseCostUsd=worst)
    return _payload("setup-weights", request_id=None, exit_code=EXIT_SUCCEEDED, status="succeeded",
                    worstCaseCostUsd=worst, summary=summary)


# =============================================================================== smoke
SMOKE_PROMPT: Final[str] = "portrait photo in a park"
SMOKE_SEED: Final[int] = 1234
ABORT_REASONS: Final[frozenset[tuple[str, str]]] = frozenset(
    {("INTERNAL", "weights_missing"), ("INTERNAL", "modal_auth"), ("INTERNAL", "modal_error")}
)


def _grey_reference_png() -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (512, 512), (128, 128, 128)).save(buf, format="PNG")
    return buf.getvalue()


def smoke_cases(fixture_a: bytes) -> list[dict[str, Any]]:
    base = {"prompt": SMOKE_PROMPT, "seed": SMOKE_SEED, "settings": {"width": 1024, "height": 1024, "steps": 30}}

    def req(**settings: Any) -> dict[str, Any]:
        return {**base, "settings": {**base["settings"], **settings}}

    grey = _grey_reference_png()
    return [
        {"id": "G1", "request": req(), "reference": fixture_a, "saveImage": True},
        {"id": "G2", "request": req(), "reference": fixture_a, "saveImage": True},
        {"id": "G3", "request": req(identityStrength=0), "reference": fixture_a, "saveImage": True},
        {"id": "G4", "request": req(), "reference": fixture_a, "saveImage": True},
        {"id": "G5", "request": req(width=1216, height=1216, steps=50), "reference": fixture_a, "saveImage": True},
        {"id": "G6", "request": req(width=832, height=1216), "reference": fixture_a, "saveImage": True},
        {"id": "G7", "request": {**req(), "prompt": "empty beach at sunset, no people"}, "reference": fixture_a,
         "saveImage": True},
        {"id": "G8", "request": req(), "reference": grey, "saveImage": False},  # no local precheck
        {"id": "G10", "request": req(steps=51), "reference": fixture_a, "saveImage": False},  # raw, unvalidated
    ]


def _pixel_stats(a: bytes, b: bytes) -> dict[str, Any]:
    import numpy as np

    from clipcart_core.images import decode_rgb

    x, y = decode_rgb(a).astype(np.int16), decode_rgb(b).astype(np.int16)
    if x.shape != y.shape:
        return {"sameShape": False}
    return {"sameShape": True, "bitwiseEqual": bool(np.array_equal(x, y)), "meanAbsDiff255": float(np.abs(x - y).mean())}


def run_smoke(backend: Backend, fixture_a: bytes, fixture_b: bytes, out: Path,
              clock: Callable[[], float] = time.monotonic) -> dict[str, Any]:
    """G1-G10 in ONE session (one container), sequential, session cap SMOKE_SESSION_CAP_S."""
    out.mkdir(parents=True, exist_ok=False)
    started = clock()
    cases = smoke_cases(fixture_a)
    records: dict[str, dict[str, Any]] = {}
    images: dict[str, bytes] = {}
    aborted: str | None = None
    with backend.session() as session:
        for case in cases:
            remaining = cfg.SMOKE_SESSION_CAP_S - (clock() - started)
            if aborted is not None or remaining <= 0:
                records[case["id"]] = {"id": case["id"], "ran": False,
                                       "why": aborted or "session cap reached"}
                continue
            rid = new_request_id()
            t0 = clock()
            try:
                raw = session.generate(case["request"], case["reference"], rid, min(float(cfg.CLIENT_DEADLINE_S), remaining))
                outcome = validate_remote_outcome(raw, rid)
            except JobError as err:
                outcome = {"status": "failed", "error": err.to_dict(), "result": None, "imageWebp": None,
                           "timings": {}, "requestId": rid, "retire": False}
            rec: dict[str, Any] = {
                "id": case["id"],
                "ran": True,
                "requestId": rid,
                "status": outcome["status"],
                "error": outcome["error"],
                "exitCode": EXIT_SUCCEEDED if outcome["status"] == "succeeded"
                else exit_for(outcome["error"]["code"], outcome["error"]["reason"]),
                "result": outcome["result"],
                "timings": outcome.get("timings") or {},
                "clientMs": int(round((clock() - t0) * 1000)),
            }
            if outcome["status"] == "succeeded" and outcome.get("imageWebp"):
                images[case["id"]] = outcome["imageWebp"]
                if case["saveImage"]:
                    p = out / f"{case['id']}.webp"
                    p.write_bytes(outcome["imageWebp"])
                    rec["imagePath"] = str(p)
            records[case["id"]] = rec
            err = outcome["error"]
            if err is not None and (err["code"], err["reason"]) in ABORT_REASONS:
                aborted = f"aborted after {case['id']}: {err['code']}/{err['reason']}"

    comparisons: dict[str, Any] = {}
    for other in ("G2", "G4"):
        if "G1" in images and other in images:
            stats = _pixel_stats(images["G1"], images[other])
            a1 = records["G1"]["result"]["scores"]["arcface"]
            a2 = records[other]["result"]["scores"]["arcface"]
            stats["arcfaceDelta"] = None if a1 is None or a2 is None else abs(a1 - a2)
            comparisons[f"G1_vs_{other}"] = stats
    records["G9"] = _smoke_local_rescore(images.get("G1"), fixture_a, fixture_b, records.get("G1"))
    report = {
        "kind": "clipcart-m0-smoke",
        "pipeline": backend.pipeline,
        "gpuType": backend.gpu_type,
        "createdAt": datetime.now(UTC).isoformat(timespec="seconds"),
        "sessionMs": int(round((clock() - started) * 1000)),
        "sessionCapS": cfg.SMOKE_SESSION_CAP_S,
        "worstCaseCostUsd": cfg.WORST_CASE_USD["smoke"] if backend.paid else "0.000000",
        "aborted": aborted,
        "cases": [records[k] for k in ("G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10")],
        "comparisons": comparisons,
    }
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=True, indent=2, allow_nan=False) + "\n", encoding="ascii")
    return report


def _smoke_local_rescore(webp: bytes | None, fixture_a: bytes, fixture_b: bytes, g1: dict[str, Any] | None) -> dict[str, Any]:
    """G9: re-score the G1 WebP on the laptop CPU (no GPU call) vs fixture A and B."""
    from clipcart_core import weights as w
    from clipcart_core.face import face_models_present

    rec: dict[str, Any] = {"id": "G9", "ran": False}
    if webp is None or g1 is None or g1.get("result") is None:
        rec["why"] = "G1 has no image"
        return rec
    models_dir = w.default_models_dir()
    if not face_models_present(models_dir):
        rec["why"] = "skipped: local face models absent"
        return rec
    from clipcart_core.face import InsightFaceAnalyzer
    from clipcart_core.images import decode_rgb
    from clipcart_core.job import prepare_reference
    from clipcart_core.scoring import score_image

    analyzer = InsightFaceAnalyzer(models_dir)
    decoded = decode_rgb(webp)
    a = prepare_reference(fixture_a, analyzer)
    b = prepare_reference(fixture_b, analyzer)
    sa = score_image(decoded, [a.score_emb_norm], analyzer)
    sb = score_image(decoded, [b.score_emb_norm], analyzer)
    rec.update(ran=True, localArcfaceA=sa.arcface, localArcfaceB=sb.arcface,
               remoteArcface=g1["result"]["scores"]["arcface"])
    return rec


def cmd_smoke(args: argparse.Namespace, backend: Backend) -> dict[str, Any]:
    worst = cfg.WORST_CASE_USD["smoke"] if backend.paid else "0.000000"
    try:
        fa = read_reference_file(str(FIXTURES_DIR / FIXTURE_A))
        fb = read_reference_file(str(FIXTURES_DIR / FIXTURE_B))
        load_reference(fa)
        load_reference(fb)
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        out = check_out_dir(args.out, f"smoke-{stamp}")
    except JobError as err:
        return _failure("smoke", err, None, pipeline=backend.pipeline, worstCaseCostUsd=worst)
    if backend.paid:
        stop = _paid_checks("smoke", bool(args.confirm_spend), worst, None, pipeline=backend.pipeline)
        if stop is not None:
            return stop
    try:
        report = run_smoke(backend, fa, fb, out)
    except JobError as err:
        return _failure("smoke", err, None, pipeline=backend.pipeline, worstCaseCostUsd=worst)
    aborted = report["aborted"]
    if aborted:
        first_bad = next(c for c in report["cases"] if c.get("ran") and c.get("error")
                         and (c["error"]["code"], c["error"]["reason"]) in ABORT_REASONS)
        err = _job_error_from_dict(first_bad["error"])
        return _failure("smoke", err, None, pipeline=backend.pipeline, worstCaseCostUsd=worst,
                        reportPath=str(out / "report.json"))
    return _payload("smoke", request_id=None, exit_code=EXIT_SUCCEEDED, status="succeeded", pipeline=backend.pipeline,
                    worstCaseCostUsd=worst, reportPath=str(out / "report.json"))


# =============================================================================== parser + main
def build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog=PROG, description="ClipCart M0 trial run (see README, M0 section).", allow_abbrev=False)
    sub = p.add_subparsers(dest="command", parser_class=_Parser)
    g = sub.add_parser("generate", help="one InstantID image on a Modal A10 (paid; Gate G)", allow_abbrev=False)
    g.add_argument("--ref", required=True, help="reference photo (JPEG/PNG/WebP, <= 5 MB)")
    g.add_argument("--prompt", required=True)
    g.add_argument("--negative-prompt", dest="negative_prompt")
    g.add_argument("--seed")
    g.add_argument("--steps")
    g.add_argument("--guidance")
    g.add_argument("--width")
    g.add_argument("--height")
    g.add_argument("--identity-strength", dest="identity_strength")
    g.add_argument("--out")
    g.add_argument("--confirm-spend", dest="confirm_spend", action="store_true")
    f = sub.add_parser("fetch-local", help="free: download face models (and optionally SDXL weights) locally",
                       allow_abbrev=False)
    f.add_argument("--with-diffusion", dest="with_diffusion", action="store_true")
    s = sub.add_parser("setup-weights", help="paid: fill the Modal weights Volume (Gate G)", allow_abbrev=False)
    s.add_argument("--confirm-spend", dest="confirm_spend", action="store_true")
    m = sub.add_parser("smoke", help="paid: one GPU smoke round G1-G10 in one container (Gate G)", allow_abbrev=False)
    m.add_argument("--confirm-spend", dest="confirm_spend", action="store_true")
    m.add_argument("--out")
    return p


_COMMANDS: Final[dict[str, Callable[[argparse.Namespace, Backend], dict[str, Any]]]] = {
    "generate": cmd_generate,
    "fetch-local": cmd_fetch_local,
    "setup-weights": cmd_setup_weights,
    "smoke": cmd_smoke,
}


def _dispatch(argv: list[str], backend: Backend | None) -> dict[str, Any]:
    try:
        args = build_parser().parse_args(argv)
    except _HelpExit:
        return _payload("help", request_id=None, exit_code=EXIT_SUCCEEDED, status="succeeded")
    except _UsageError as exc:
        err = _invalid_request([{"path": "argv", "message": str(exc)}], "Invalid command-line arguments.")
        return _failure("usage", err, None)
    if not args.command:
        err = _invalid_request([{"path": "command", "message": "Required: generate, fetch-local, setup-weights or smoke"}])
        return _failure("usage", err, None)
    return _COMMANDS[args.command](args, backend if backend is not None else ModalBackend())


def main(argv: list[str] | None = None, backend: Backend | None = None) -> int:
    """Run the CLI. Prints exactly one ASCII JSON line on the real stdout and returns the exit code."""
    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    command = "?"
    try:
        argv = list(sys.argv[1:] if argv is None else argv)
        command = argv[0] if argv and not argv[0].startswith("-") else command
        payload = _dispatch(argv, backend)
    except KeyboardInterrupt:
        payload = _payload(command, request_id=None, exit_code=EXIT_CANCELED, status="canceled")
    except Exception as exc:  # noqa: BLE001 - the CLI catch-all is exit 40, never a traceback exit 1
        get_logger().error("unexpected_local", error=type(exc).__name__)
        err = JobError(ErrorCode.INTERNAL, "unexpected_local", "An unexpected local error occurred.", stage="cli",
                       details={"exceptionType": type(exc).__name__})
        payload = _failure(command, err, None)
    finally:
        sys.stdout = real_stdout
    _emit(real_stdout, payload)
    return int(payload["exitCode"])


def entrypoint() -> None:
    raise SystemExit(main())


if __name__ == "__main__":  # pragma: no cover
    entrypoint()
