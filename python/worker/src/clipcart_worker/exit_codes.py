"""The single (code, reason) -> exit code table (plan section 7.4). Tests and docs quote this.

Rules: every (code, reason) has its own exit code; no exit code mixes retryable and final; codes
already used by tools are never used (1 uncaught Python, 2 uv/argparse, 120, 126, 127, >= 128).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from clipcart_core.errors import ErrorCode, reason_spec

EXIT_SUCCEEDED: Final[int] = 0
EXIT_CANCELED: Final[int] = 41
RESERVED_EXITS: Final[frozenset[int]] = frozenset({1, 2, 120, 126, 127})


@dataclass(frozen=True)
class ExitRow:
    exit: int
    code: ErrorCode
    reason: str
    retryable: bool
    fix: str


_C = ErrorCode
_ROWS: Final[tuple[tuple[int, ErrorCode, str, str], ...]] = (
    (10, _C.VALIDATION_FAILED, "invalid_request", "fix flags/fields (errors[] lists paths)"),
    (11, _C.VALIDATION_FAILED, "invalid_reference", "use a JPEG/PNG/WebP photo <= 5 MB, 256..8192 px, not animated"),
    (12, _C.VALIDATION_FAILED, "output_path_unusable", "pick another --out (must not exist; parent writable)"),
    (13, _C.NO_FACE_IN_REFERENCE, "no_usable_face", "use a different photo (details.cause: none/too_small/low_confidence)"),
    (14, _C.GENERATION_DISABLED, "paid_gate_closed", "Gate G, then set CLIPCART_ALLOW_PAID=1 in your own shell"),
    (15, _C.GENERATION_DISABLED, "spend_not_confirmed", "add --confirm-spend (input already valid; this was a dry run)"),
    (20, _C.GPU_OUT_OF_MEMORY, "cuda_oom", "smaller size/steps; report"),
    (21, _C.TIMEOUT, "soft_deadline", "report; params may be too heavy"),
    (22, _C.TIMEOUT, "platform_timeout", "report"),
    (23, _C.TIMEOUT, "client_deadline", "GPU capacity; try later"),
    (24, _C.WORKER_CRASHED, "container_lost", "check Modal logs"),
    (30, _C.INTERNAL, "weights_missing", "run setup-weights (or fetch-local for local models)"),
    (31, _C.INTERNAL, "model_load_failed", "check logs"),
    (32, _C.INTERNAL, "cuda_error", "report"),
    (33, _C.INTERNAL, "non_finite_output", "report"),
    (34, _C.INTERNAL, "unexpected_remote", "bug; logs by requestId"),
    (35, _C.INTERNAL, "bad_remote_result", "bug"),
    (36, _C.INTERNAL, "modal_auth", "modal token new"),
    (37, _C.INTERNAL, "modal_unreachable", "network"),
    (38, _C.INTERNAL, "modal_error", "check dashboard/budget"),
    (39, _C.INTERNAL, "output_write_failed", "free disk/permissions; the image was saved to the temp fallback"),
    (40, _C.INTERNAL, "unexpected_local", "bug"),
    # M4 LoRA (50-56; 16-19 and 25-29 stay free for other tracks)
    (50, _C.LORA_FILE_MISSING, "lora_file_missing", "the LoRA file is not on the Volume: retrain (runbook section 10)"),
    (51, _C.LORA_FILE_MISSING, "lora_not_on_this_worker", "LoRA methods run on the cloud worker only"),
    (52, _C.VALIDATION_FAILED, "lora_file_invalid", "the LoRA file does not load: retrain"),
    (53, _C.VALIDATION_FAILED, "lora_needs_full_gpu", "LoRA needs offload=none (the A10), not a low-VRAM mode"),
    (54, _C.NOT_ENOUGH_PHOTOS, "photos_removed", "photos were deleted before training: add photos, train again"),
    (55, _C.INTERNAL, "non_finite_loss", "report; lower the learning rate in both preset files"),
    (56, _C.INTERNAL, "lora_unload_failed", "report; the container retires"),
)

EXIT_TABLE: Final[tuple[ExitRow, ...]] = tuple(
    ExitRow(exit=e, code=c, reason=r, retryable=reason_spec(c, r).retryable, fix=fix) for e, c, r, fix in _ROWS
)
_BY_KEY: Final[dict[tuple[ErrorCode, str], ExitRow]] = {(row.code, row.reason): row for row in EXIT_TABLE}


def exit_for(code: ErrorCode | str, reason: str) -> int:
    """Exit code for a (code, reason). Unknown pairs are a bug -> the unexpected_local exit."""
    try:
        return _BY_KEY[(ErrorCode(code), reason)].exit
    except (KeyError, ValueError):
        return _BY_KEY[(ErrorCode.INTERNAL, "unexpected_local")].exit


def row_for(code: ErrorCode | str, reason: str) -> ExitRow:
    return _BY_KEY[(ErrorCode(code), reason)]
