"""Pure queue rules: request building, object keys, failure mapping, retry backoff, progress mapping.

No I/O here, so every rule is unit tested without a DB, storage or GPU.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Final

# settings jsonb keys the core request accepts (camelCase, docs/api/openapi.yaml GenerationSettings).
SETTINGS_KEYS: Final[tuple[str, ...]] = ("steps", "guidanceScale", "width", "height", "identityStrength", "loraStrength")
BACKOFF_BASE_S: Final[int] = 30
GPU_TYPE: Final[str] = "RTX 4050 (local)"
CACHE_CONTROL: Final[str] = "private, max-age=31536000, immutable"
THUMB_SIDE: Final[int] = 256

# generations.stage values (docs/02-system-design.md section 6) in order.
STAGES: Final[tuple[str, ...]] = ("queued", "starting_gpu", "loading_model", "generating", "scoring", "uploading", "done")

# Overall progress (0-100, monotonic) when each stage starts; `generating` spans 5..90 by step.
_STAGE_START: Final[dict[str, int]] = {
    "queued": 0,
    "starting_gpu": 0,
    "loading_model": 2,
    "generating": 5,
    "scoring": 92,
    "uploading": 95,
    "done": 100,
}
_GEN_SPAN: Final[int] = 85


def overall_progress(stage: str, stage_progress: int = 0) -> int:
    """Map (stage, progress inside that stage) from run_job's on_stage to one 0-100 bar."""
    if stage not in _STAGE_START:
        raise ValueError(f"unknown stage {stage!r}")
    p = max(0, min(100, int(stage_progress)))
    if stage == "generating":
        return _STAGE_START["generating"] + (_GEN_SPAN * p) // 100
    return _STAGE_START[stage]


def image_progress(stage: str, p: int, k: int, n: int) -> tuple[str, int]:
    """Per-image (stage, progress) from run_job -> one input for ProgressWriter.update.

    `k` = images already made, `n` = numImages. Image k owns the slice [100k/n, 100(k+1)/n] of
    `generating`. Every image but the last reports its scoring/uploading as `generating` at the end
    of its slice, so neither the value nor the stage label ever goes back. n=1 is today's mapping.
    """
    n = max(1, int(n))
    k = max(0, min(int(k), n - 1))
    if stage == "generating":
        return "generating", (100 * k + max(0, min(100, int(p)))) // n
    if stage in ("scoring", "uploading") and k < n - 1:
        return "generating", 100 * (k + 1) // n
    return stage, p


def build_request(gen: Mapping[str, Any]) -> dict[str, Any]:
    """camelCase request for clipcart_core.run_job from a generations row (snake_case columns).

    Only the known settings keys are passed; core validation decides everything else.
    """
    settings_raw = gen.get("settings") or {}
    settings = {k: settings_raw[k] for k in SETTINGS_KEYS if isinstance(settings_raw, Mapping) and k in settings_raw}
    req: dict[str, Any] = {
        "baseModel": gen["base_model"],
        "faceMethod": gen["face_method"],
        "prompt": gen["prompt"],
        "numImages": int(gen.get("num_images") or 1),
        "seed": int(gen["seed"]) if gen.get("seed") is not None else None,
        "settings": settings,
    }
    if gen.get("negative_prompt") is not None:
        req["negativePrompt"] = gen["negative_prompt"]
    return req


def _gen_prefix(user_id: str, character_id: Any, generation_id: Any) -> str:
    """The web's keys.generationPrefix (apps/web/src/server/storage.ts): no character = no c/{characterId}/ part."""
    if character_id is None:
        return f"u/{user_id}/gen/{generation_id}/"
    return f"u/{user_id}/c/{character_id}/gen/{generation_id}/"


def image_key(user_id: str, character_id: Any, generation_id: Any, position: int = 0) -> str:
    return f"{_gen_prefix(user_id, character_id, generation_id)}{int(position)}.webp"


def thumb_key(user_id: str, character_id: Any, generation_id: Any, position: int = 0) -> str:
    return f"{_gen_prefix(user_id, character_id, generation_id)}{int(position)}-thumb.webp"


# Methods that copy the face of the character's reference photo; they cannot run without one. The others
# (prompt_only, lora) run without a reference too (a generation with no character): no face score then.
REFERENCE_METHODS: Final[tuple[str, ...]] = ("instantid", "lora_instantid")


@dataclass(frozen=True)
class Failure:
    """What the worker records for a failed attempt. `message` is safe to show to users."""

    code: str
    reason: str
    message: str
    retryable: bool

    @property
    def last_error(self) -> str:
        return f"{self.code}/{self.reason}: {self.message}"[:1000]

    @classmethod
    def from_outcome_error(cls, err: Mapping[str, Any]) -> Failure:
        return cls(
            code=str(err.get("code") or "INTERNAL"),
            reason=str(err.get("reason") or "unexpected_remote"),
            message=str(err.get("message") or "An unexpected error occurred.")[:500],
            retryable=bool(err.get("retryable")),
        )


# Failures that happen outside run_job (worker-side). STORAGE_ERROR is retryable (design doc section 7).
def storage_failure(what: str) -> Failure:
    return Failure("STORAGE_ERROR", what, "Could not read or write the image storage. It will be retried.", True)


def missing_reference_failure() -> Failure:
    return Failure(
        "VALIDATION_FAILED", "no_reference_photo", "The character has no uploaded reference photo.", False
    )


def missing_generation_failure() -> Failure:
    return Failure("INTERNAL", "generation_missing", "The generation for this job no longer exists.", False)


def worker_failure() -> Failure:
    return Failure("INTERNAL", "unexpected_local", "An unexpected error occurred.", False)


def partial_failure(failure: Failure, made: int, n: int) -> Failure:
    """A generation that stopped after `made` of `n` images: it succeeds, with this as its error."""
    return Failure(failure.code, failure.reason, f"Made {made} of {n} images. {failure.message}"[:500], False)


def method_disabled_failure(method: str) -> Failure:
    """The per-method kill switch (CLIPCART_DISABLED_FACE_METHODS): final, before any GPU work."""
    label = {"prompt_only": "Prompt only", "instantid": "InstantID"}.get(method, method)
    hint = " Use InstantID." if method != "instantid" else ""
    return Failure("VALIDATION_FAILED", "invalid_request", f"{label} is switched off on this worker right now.{hint}", False)


def crashed_failure() -> Failure:
    return Failure("WORKER_CRASHED", "worker_lost", "The worker stopped while running this job.", True)


# Failures after which this worker process must stop taking jobs (run_loop returns EXIT_RETIRED; on Modal the
# container retires). cuda_error: the CUDA context is broken. lora_unload_failed: a user's LoRA may still be in the
# shared UNet, so the next job (maybe another user's) must never run on it. Other catalogue retire flags (OOM,
# non-finite output, unexpected errors) keep the long-lived worker running, as before: they are per-job failures.
WORKER_RETIRE_REASONS: Final[frozenset[str]] = frozenset({"cuda_error", "lora_unload_failed"})


def must_retire(failure: Failure, retire_flag: bool) -> bool:
    return bool(retire_flag) and failure.reason in WORKER_RETIRE_REASONS


@dataclass(frozen=True)
class RetryDecision:
    retry: bool
    delay: timedelta | None


def decide_retry(failure: Failure, attempts: int, max_attempts: int) -> RetryDecision:
    """attempts already counts this attempt (the claim increments it).

    Retry when the failure is retryable and attempts < max_attempts; delay = 30 s * 2^attempts.
    """
    if failure.retryable and int(attempts) < int(max_attempts):
        return RetryDecision(True, timedelta(seconds=BACKOFF_BASE_S * (2 ** int(attempts))))
    return RetryDecision(False, None)


# ---------------------------------------------------------------------------- videos (generate_video)
def video_prefix(user_id: str, character_id: Any, video_id: Any) -> str:
    """The web's keys.videoPrefix (apps/web/src/server/storage.ts): a video with no character (a story script)
    has no c/{characterId}/ part, like _gen_prefix."""
    if character_id is None:
        return f"u/{user_id}/vid/{video_id}/"
    return f"u/{user_id}/c/{character_id}/vid/{video_id}/"


def video_parts_prefix(user_id: str, character_id: Any, video_id: Any) -> str:
    """Where a story script keeps its rendered scenes until the final mp4 is made (resume after a retry)."""
    return video_prefix(user_id, character_id, video_id) + "parts/"


def video_part_stem(user_id: str, character_id: Any, video_id: Any, index: int, sha16: str) -> str:
    """One rendered scene's key without its outcome: parts/{index:03d}-{sha16}- (index 0-based; sha16 =
    clipcart_core.video.script.part_hash). A retry finds the part by this stem."""
    if not isinstance(sha16, str) or len(sha16) != 16 or any(c not in "0123456789abcdef" for c in sha16):
        raise ValueError("sha16 must be 16 lower-case hex digits")
    return f"{video_parts_prefix(user_id, character_id, video_id)}{int(index):03d}-{sha16}-"


def video_part_key(user_id: str, character_id: Any, video_id: Any, index: int, sha16: str, outcome: str) -> str:
    """parts/{index:03d}-{sha16}-{outcome}.mp4; `outcome` = two letters (script.PART_STATUS + script.PART_LIPSYNC:
    o|w|f then s|p|n), so a resumed part keeps its status and lip-sync state without a second file."""
    if len(outcome) != 2 or outcome[0] not in "owf" or outcome[1] not in "spn":
        raise ValueError("outcome must be [owf][spn]")
    return f"{video_part_stem(user_id, character_id, video_id, index, sha16)}{outcome}.mp4"


def video_key(user_id: str, character_id: Any, video_id: Any) -> str:
    return video_prefix(user_id, character_id, video_id) + "video.mp4"


def poster_key(user_id: str, character_id: Any, video_id: Any) -> str:
    return video_prefix(user_id, character_id, video_id) + "poster.webp"


def poster_thumb_key(user_id: str, character_id: Any, video_id: Any) -> str:
    return video_prefix(user_id, character_id, video_id) + "poster-thumb.webp"


# videos.stage values (clipcart_core.video.api.STAGES) and the overall progress when each starts;
# `rendering` spans 5..90 by the engine's fraction.
VIDEO_STAGE_START: Final[dict[str, int]] = {
    "queued": 0,
    "preparing": 2,
    "loading_model": 4,
    "rendering": 5,
    "uploading": 92,
    "done": 100,
}
_RENDER_SPAN: Final[int] = 85


def video_progress(stage: str, stage_progress: int = 0) -> int:
    """(stage, progress inside that stage 0-100) -> one 0-100 bar for videos.progress."""
    if stage not in VIDEO_STAGE_START:
        raise ValueError(f"unknown video stage {stage!r}")
    p = max(0, min(100, int(stage_progress)))
    if stage == "rendering":
        return VIDEO_STAGE_START["rendering"] + (_RENDER_SPAN * p) // 100
    return VIDEO_STAGE_START[stage]


def source_missing_failure() -> Failure:
    return Failure("SOURCE_MISSING", "source_deleted", "The source image was deleted before the video started.", False)


def end_source_missing_failure() -> Failure:
    return Failure("SOURCE_MISSING", "end_source_deleted", "The end image was deleted before the video started.", False)


def unsupported_setting_failure() -> Failure:
    """The engine on this worker cannot honour the camera or the end frame (fixed text, no user input)."""
    return Failure("VALIDATION_FAILED", "unsupported_setting",
                   "The video engine on this worker cannot make this video. Pick another camera or remove the end "
                   "frame.", False)


SOURCE_INVALID_MESSAGES: Final[dict[str, str]] = {
    "source_unreadable": "The source image could not be read.",
    "source_too_large": "The source image is too large to animate.",
    "source_too_small": "The source image is too small to animate.",
    "end_source_unreadable": "The end image could not be read.",
    "end_source_too_large": "The end image is too large to use.",
    "end_source_too_small": "The end image is too small for this aspect.",
}


def source_invalid_failure(reason: str) -> Failure:
    return Failure("VALIDATION_FAILED", reason,
                   SOURCE_INVALID_MESSAGES.get(reason, "The source image cannot be animated."), False)


def video_payload_failure() -> Failure:
    return Failure("VALIDATION_FAILED", "invalid_payload", "This video job is malformed.", False)


def missing_video_failure() -> Failure:
    return Failure("INTERNAL", "video_missing", "The video for this job no longer exists.", False)


def video_output_invalid() -> Failure:
    return Failure("INTERNAL", "output_invalid", "The video engine made an invalid file.", False)


def video_storage_failure(what: str) -> Failure:
    return Failure("STORAGE_ERROR", what, "Could not read or write the video storage. It will be retried.", True)
