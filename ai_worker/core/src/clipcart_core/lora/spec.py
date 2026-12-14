"""LoRA generation requests: which LoRA, the trigger word, and validation without touching request.py.

request.py keeps FACE_METHODS_AVAILABLE = (prompt_only, instantid): a LoRA request is validated with its BASE
method (lora -> prompt_only, lora_instantid -> instantid), so every limit and error path stays exactly the
generation contract, and the engine branches stay the two it has. The caller (job.run_job) puts the user's
faceMethod back into the result.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.request import GenerationRequest, validate_request

LORA_METHODS: Final[tuple[str, ...]] = ("lora", "lora_instantid")
BASE_OF: Final[dict[str, str]] = {"lora": "prompt_only", "lora_instantid": "instantid"}
TRIGGER_RE: Final[re.Pattern[str]] = re.compile(r"^[a-z]{3,12}$")


@dataclass(frozen=True)
class LoraSpec:
    """A resolved, ready LoRA for one generation. `path` is a local file (the Modal Volume mount)."""

    lora_id: str
    path: Path
    trigger_word: str
    strength: float

    def __post_init__(self) -> None:
        if not TRIGGER_RE.match(self.trigger_word or ""):
            raise ValueError("trigger_word must be 3-12 lowercase letters")
        if not 0.0 <= float(self.strength) <= 1.5:
            raise ValueError("strength must be between 0 and 1.5")


def is_lora_method(face_method: Any) -> bool:
    return face_method in LORA_METHODS


def apply_trigger(prompt: str, trigger: str) -> str:
    """`ohwx person, <prompt>` unless the prompt already names the trigger as a word (any case)."""
    if re.search(rf"(?<![A-Za-z0-9]){re.escape(trigger)}(?![A-Za-z0-9])", prompt, re.IGNORECASE):
        return prompt
    return f"{trigger} person, {prompt}"


def validate_lora_request(raw_camel: Mapping[str, Any]) -> GenerationRequest:
    """Validate a lora / lora_instantid request as its base method. Raises JobError(VALIDATION_FAILED)."""
    if not isinstance(raw_camel, Mapping) or raw_camel.get("faceMethod") not in LORA_METHODS:
        raise JobError(
            ErrorCode.VALIDATION_FAILED,
            "invalid_request",
            "1 field is invalid.",
            stage="validate",
            errors=[{"path": "faceMethod", "message": f"Must be one of {', '.join(LORA_METHODS)}"}],
        )
    return validate_request({**raw_camel, "faceMethod": BASE_OF[str(raw_camel["faceMethod"])]})
