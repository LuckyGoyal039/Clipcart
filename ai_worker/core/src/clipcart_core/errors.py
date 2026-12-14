"""Error codes and the one error type the core raises.

Codes are the contract names only (docs/api/openapi.yaml: JobError.code and Problem codes).
Every failure is a (code, reason) pair. Whether it is retryable, and whether a GPU container
must retire after it, is decided here from that pair, never by the caller and never by
parsing exception messages.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Any


class ErrorCode(StrEnum):
    VALIDATION_FAILED = "VALIDATION_FAILED"
    NO_FACE_IN_REFERENCE = "NO_FACE_IN_REFERENCE"
    GPU_OUT_OF_MEMORY = "GPU_OUT_OF_MEMORY"
    TIMEOUT = "TIMEOUT"
    WORKER_CRASHED = "WORKER_CRASHED"
    INTERNAL = "INTERNAL"
    GENERATION_DISABLED = "GENERATION_DISABLED"
    # M4 LoRA: the trained file is gone or not on this worker; a training lost its photos.
    LORA_FILE_MISSING = "LORA_FILE_MISSING"
    NOT_ENOUGH_PHOTOS = "NOT_ENOUGH_PHOTOS"
    # Reserved: a contract name the core never raises (the worker raises it around uploads).
    STORAGE_ERROR = "STORAGE_ERROR"


RESERVED_CODES: frozenset[ErrorCode] = frozenset({ErrorCode.STORAGE_ERROR})


@dataclass(frozen=True)
class ReasonSpec:
    code: ErrorCode
    reason: str
    retryable: bool
    # True: a GPU container must stop taking inputs after this error (remote errors only).
    retire: bool
    # Where the error can originate: "remote" (inside run_job / the container) and/or "client".
    origins: frozenset[str]


def _spec(code: ErrorCode, reason: str, retryable: bool, retire: bool, *origins: str) -> ReasonSpec:
    return ReasonSpec(code, reason, retryable, retire, frozenset(origins))


_C = ErrorCode
# The single (code, reason) catalogue. The worker's exit-code table is a bijection over it.
REASONS: tuple[ReasonSpec, ...] = (
    _spec(_C.VALIDATION_FAILED, "invalid_request", False, False, "client", "remote"),
    _spec(_C.VALIDATION_FAILED, "invalid_reference", False, False, "client", "remote"),
    _spec(_C.VALIDATION_FAILED, "output_path_unusable", False, False, "client"),
    _spec(_C.NO_FACE_IN_REFERENCE, "no_usable_face", False, False, "client", "remote"),
    _spec(_C.GENERATION_DISABLED, "paid_gate_closed", False, False, "client"),
    _spec(_C.GENERATION_DISABLED, "spend_not_confirmed", False, False, "client"),
    _spec(_C.GPU_OUT_OF_MEMORY, "cuda_oom", True, True, "remote"),
    _spec(_C.TIMEOUT, "soft_deadline", True, False, "remote"),
    _spec(_C.TIMEOUT, "platform_timeout", True, False, "client"),
    _spec(_C.TIMEOUT, "client_deadline", True, False, "client"),
    _spec(_C.WORKER_CRASHED, "container_lost", False, False, "client"),
    _spec(_C.INTERNAL, "weights_missing", False, True, "client", "remote"),
    _spec(_C.INTERNAL, "model_load_failed", False, True, "remote"),
    _spec(_C.INTERNAL, "cuda_error", False, True, "remote"),
    _spec(_C.INTERNAL, "non_finite_output", False, True, "remote"),
    _spec(_C.INTERNAL, "unexpected_remote", False, True, "remote"),
    _spec(_C.INTERNAL, "bad_remote_result", False, False, "client"),
    _spec(_C.INTERNAL, "modal_auth", False, False, "client"),
    _spec(_C.INTERNAL, "modal_unreachable", False, False, "client"),
    _spec(_C.INTERNAL, "modal_error", False, False, "client"),
    _spec(_C.INTERNAL, "output_write_failed", False, False, "client"),
    _spec(_C.INTERNAL, "unexpected_local", False, False, "client"),
    # M4 LoRA (all final: a training runs once, a LoRA generation fails the same way on a retry).
    _spec(_C.LORA_FILE_MISSING, "lora_file_missing", False, False, "remote"),
    _spec(_C.LORA_FILE_MISSING, "lora_not_on_this_worker", False, False, "client"),
    _spec(_C.VALIDATION_FAILED, "lora_file_invalid", False, False, "remote"),
    _spec(_C.VALIDATION_FAILED, "lora_needs_full_gpu", False, False, "remote"),
    _spec(_C.NOT_ENOUGH_PHOTOS, "photos_removed", False, False, "remote"),
    _spec(_C.INTERNAL, "non_finite_loss", False, False, "remote"),
    # The adapter could not be taken out of the shared UNet: the container must not serve another request.
    _spec(_C.INTERNAL, "lora_unload_failed", False, True, "remote"),
)

_BY_KEY: dict[tuple[ErrorCode, str], ReasonSpec] = {(s.code, s.reason): s for s in REASONS}
if len(_BY_KEY) != len(REASONS):  # pragma: no cover - guarded by tests too
    raise RuntimeError("duplicate (code, reason) in REASONS")


def reason_spec(code: ErrorCode | str, reason: str) -> ReasonSpec:
    """Look up a (code, reason) pair. Raises KeyError for pairs that are not in the catalogue."""
    return _BY_KEY[(ErrorCode(code), reason)]


class JobError(Exception):
    """A classified failure. `message` is safe to show to a user: no stack traces, no paths of the server.

    `retryable` is derived from the (code, reason) catalogue, so it can never disagree with the
    exit-code table.
    """

    def __init__(
        self,
        code: ErrorCode | str,
        reason: str,
        message: str,
        *,
        stage: str,
        errors: Sequence[Mapping[str, str]] | None = None,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        spec = reason_spec(code, reason)
        super().__init__(f"{spec.code.value}/{reason}: {message}")
        self.code: ErrorCode = spec.code
        self.reason: str = reason
        self.message: str = message
        self.retryable: bool = spec.retryable
        self.stage: str = stage
        self.errors: list[dict[str, str]] = [
            {"path": str(e.get("path", "")), "message": str(e.get("message", ""))} for e in (errors or [])
        ]
        self.details: dict[str, Any] = dict(details or {})

    @property
    def retire(self) -> bool:
        return reason_spec(self.code, self.reason).retire

    def to_dict(self) -> dict[str, Any]:
        """Plain JSON-safe dict (the `error` object of a result)."""
        return {
            "code": self.code.value,
            "reason": self.reason,
            "message": self.message,
            "retryable": self.retryable,
            "stage": self.stage,
            "errors": [dict(e) for e in self.errors],
            "details": dict(self.details),
        }

    def __reduce__(self):  # keeps JobError picklable with its keyword-only fields
        return (_rebuild_job_error, (self.code.value, self.reason, self.message, self.stage, self.errors, self.details))


def _rebuild_job_error(code: str, reason: str, message: str, stage: str, errors: list, details: dict) -> JobError:
    return JobError(code, reason, message, stage=stage, errors=errors, details=details)
