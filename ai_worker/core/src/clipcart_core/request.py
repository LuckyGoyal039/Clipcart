"""Generation request: contract-exact validation (docs/api/openapi.yaml CreateGenerationRequest).

Core fields are snake_case; the wire format is camelCase (alias_generator=to_camel). Only aliases
are accepted on input (populate_by_name=False). Strict types: a bool is never an int, a float is
never an int, NaN/inf are rejected.
"""

from __future__ import annotations

import secrets
from collections.abc import Mapping
from typing import Annotated, Any, Final

from pydantic import AfterValidator, BaseModel, ConfigDict, StrictInt, ValidationError
from pydantic.alias_generators import to_camel

from clipcart_core.errors import ErrorCode, JobError

SIZES: Final[tuple[int, ...]] = (768, 832, 896, 1024, 1152, 1216)
FACE_METHODS_CONTRACT: Final[tuple[str, ...]] = ("prompt_only", "instantid", "lora", "lora_instantid")
FACE_METHODS_AVAILABLE: Final[tuple[str, ...]] = ("prompt_only", "instantid")
SEED_MAX: Final[int] = 2**63 - 1
RANDOM_SEED_BOUND: Final[int] = 2**53  # random seeds are < 2^53 so a JS client reads them exactly

# Every limit in one place. A T0 test diffs these against docs/api/openapi.yaml.
LIMITS: Final[dict[str, dict[str, Any]]] = {
    "prompt": {"minLength": 1, "maxLength": 1000},
    "negativePrompt": {"maxLength": 500},
    "seed": {"minimum": 0, "maximum": SEED_MAX, "randomBelow": RANDOM_SEED_BOUND},
    "numImages": {"minimum": 1, "maximum": 4, "default": 1, "allowed": [1, 2, 3, 4]},
    "baseModel": {"enum": ["sdxl"], "allowed": ["sdxl"]},
    "faceMethod": {"enum": list(FACE_METHODS_CONTRACT), "allowed": list(FACE_METHODS_AVAILABLE)},
    "settings.steps": {"minimum": 1, "maximum": 50, "default": 30},
    "settings.guidanceScale": {"minimum": 1, "maximum": 15, "default": 5},
    "settings.width": {"enum": list(SIZES), "default": 1024},
    "settings.height": {"enum": list(SIZES), "default": 1024},
    "settings.identityStrength": {"minimum": 0, "maximum": 1.5, "default": 0.8},
    "settings.loraStrength": {"minimum": 0, "maximum": 1.5, "default": 0.9},
    "reference": {"maxBytes": 5_242_880, "contentTypes": ["image/jpeg", "image/png", "image/webp"]},
}

_CFG = ConfigDict(
    strict=True,
    extra="forbid",
    frozen=True,
    allow_inf_nan=False,
    alias_generator=to_camel,
    populate_by_name=False,
)


def _check_text(value: str, *, max_len: int, min_len: int, allow_blank: bool) -> str:
    # Length is in code points (Python len == Postgres char_length).
    if len(value) < min_len:
        raise ValueError(f"Must be {min_len}-{max_len} characters")
    if len(value) > max_len:
        raise ValueError(f"Must be at most {max_len} characters")
    for ch in value:
        o = ord(ch)
        if (o < 0x20 and ch not in "\n\t") or 0xD800 <= o <= 0xDFFF:
            raise ValueError("Must not contain control characters (other than newline and tab) or lone surrogates")
    if not allow_blank and not value.strip():
        raise ValueError("Must not be empty or whitespace only")
    return value


def _prompt(v: str) -> str:
    return _check_text(v, max_len=1000, min_len=1, allow_blank=False)


def _negative_prompt(v: str | None) -> str | None:
    if v is None:
        return None
    return _check_text(v, max_len=500, min_len=0, allow_blank=True)


def _range(lo: float, hi: float):
    def check(v: float) -> float:
        if not (lo <= v <= hi):
            raise ValueError(f"Must be between {_fmt(lo)} and {_fmt(hi)}")
        return v

    return check


def _fmt(x: float) -> str:
    return str(int(x)) if float(x).is_integer() else str(x)


def _size(v: int) -> int:
    if v not in SIZES:
        raise ValueError(f"Must be one of {', '.join(str(s) for s in SIZES)}")
    return v


def _seed(v: int | None) -> int | None:
    if v is not None and not (0 <= v <= SEED_MAX):
        raise ValueError(f"Must be between 0 and {SEED_MAX}")
    return v


def _base_model(v: str) -> str:
    if v != "sdxl":
        raise ValueError("M0 supports sdxl only")
    return v


def _face_method(v: str) -> str:
    if v not in FACE_METHODS_AVAILABLE:
        raise ValueError(f"Available now: {', '.join(FACE_METHODS_AVAILABLE)}")
    return v


Steps = Annotated[StrictInt, AfterValidator(_range(1, 50))]
# Strict float accepts JSON integers (the contract's `guidanceScale: 5`) but never bools or strings.
Guidance = Annotated[float, AfterValidator(_range(1, 15))]
Strength = Annotated[float, AfterValidator(_range(0, 1.5))]
Size = Annotated[StrictInt, AfterValidator(_size)]


class GenerationSettings(BaseModel):
    model_config = _CFG

    steps: Steps = 30
    guidance_scale: Guidance = 5.0
    width: Size = 1024
    height: Size = 1024
    identity_strength: Strength = 0.8
    lora_strength: Strength = 0.9  # accepted and ignored for instantid (contract)


class GenerationRequest(BaseModel):
    model_config = _CFG

    base_model: Annotated[str, AfterValidator(_base_model)] = "sdxl"
    face_method: Annotated[str, AfterValidator(_face_method)] = "instantid"
    prompt: Annotated[str, AfterValidator(_prompt)]
    negative_prompt: Annotated[str | None, AfterValidator(_negative_prompt)] = None
    num_images: Annotated[StrictInt, AfterValidator(_range(1, 4))] = 1
    seed: Annotated[StrictInt | None, AfterValidator(_seed)] = None
    settings: GenerationSettings = GenerationSettings()

    def to_camel(self) -> dict[str, Any]:
        """Wire (camelCase) form with plain Python types."""
        return self.model_dump(by_alias=True, mode="json")


def _error_path(loc: tuple[Any, ...]) -> str:
    # Locations use the camelCase aliases because only aliases are accepted on input.
    return ".".join(str(p) for p in loc)


def _message(err: Mapping[str, Any]) -> str:
    etype = err.get("type", "")
    msg = str(err.get("msg", "Invalid value"))
    if etype == "value_error" and msg.startswith("Value error, "):
        return msg[len("Value error, ") :]
    if etype == "extra_forbidden":
        return "Unknown field"
    if etype == "missing":
        return "Required"
    return msg


def validate_request(raw_camel: Mapping[str, Any]) -> GenerationRequest:
    """Validate a camelCase request dict. Raises JobError(VALIDATION_FAILED, invalid_request)."""
    if not isinstance(raw_camel, Mapping):
        raise JobError(
            ErrorCode.VALIDATION_FAILED,
            "invalid_request",
            "Request must be a JSON object.",
            stage="validate",
            errors=[{"path": "", "message": "Must be an object"}],
        )
    settings = raw_camel.get("settings")
    if settings is not None and not isinstance(settings, Mapping):
        raise JobError(
            ErrorCode.VALIDATION_FAILED,
            "invalid_request",
            "1 field is invalid.",
            stage="validate",
            errors=[{"path": "settings", "message": "Must be an object"}],
        )
    try:
        req = GenerationRequest.model_validate(dict(raw_camel))
    except ValidationError as exc:
        errors = [{"path": _error_path(e["loc"]), "message": _message(e)} for e in exc.errors()]
        n = len(errors)
        raise JobError(
            ErrorCode.VALIDATION_FAILED,
            "invalid_request",
            f"{n} field{'s are' if n != 1 else ' is'} invalid.",
            stage="validate",
            errors=errors,
        ) from None
    # Image i uses seed + i, so the whole span must fit. Checked after the model is valid, so the
    # error path is always `seed`.
    n = req.num_images
    if req.seed is not None and req.seed + n - 1 > SEED_MAX:
        raise JobError(
            ErrorCode.VALIDATION_FAILED,
            "invalid_request",
            "1 field is invalid.",
            stage="validate",
            errors=[{"path": "seed", "message": f"Must be at most {SEED_MAX - n + 1} when numImages is {n}"}],
        )
    return req


def resolve_seed(seed: int | None, num_images: int = 1) -> int:
    """User seeds keep the int64 range; server-drawn seeds leave room for seed + num_images - 1 < 2^53."""
    if seed is None:
        return secrets.randbelow(RANDOM_SEED_BOUND - (max(1, int(num_images)) - 1))
    return seed
