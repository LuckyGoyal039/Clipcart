"""LoRA training presets, the training config and the money each preset reserves. Light: stdlib + pydantic.

The web app reads the same numbers from apps/web/src/lib/lora-presets.json; a pytest (test_lora_presets.py)
checks the two agree, so a preset is changed in both files or the suite fails.

quick is MEASURED (first paid run on Modal dev, A10, 2026-12-10: 400 steps at 768 px rank 8, 11 photos):
0.671 s/step, 359 s billed (boot + load + training + save), peak VRAM 5455 MB, $0.121. standard is not measured
yet: its s/step stays a conservative estimate (see the note above PRESETS).
"""

from __future__ import annotations

import math
from decimal import ROUND_CEILING, Decimal
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from clipcart_core import pricing

TRIGGER_WORD: Final[str] = "ohwx"
CAPTION: Final[str] = f"a photo of {TRIGGER_WORD} person"

# The contract's "at least 10 accepted photos" = at least 8 that are not held out + the holdouts (min(5, n//4)).
MIN_ACCEPTED_PHOTOS: Final[int] = 10
MIN_TRAIN_PHOTOS: Final[int] = 8
MAX_TRAIN_PHOTOS: Final[int] = 20
MAX_TRAIN_STEPS: Final[int] = 1500
TRAININGS_PER_DAY: Final[int] = 2

# The training container (must equal clipcart_worker.cloud.constants TRAIN_*; a worker test checks it).
TRAIN_GPU: Final[str] = "A10"
TRAIN_CPU_REQUEST: Final[int] = 2
TRAIN_CPU_LIMIT: Final[int] = 4
TRAIN_MEMORY_GIB: Final[int] = 16
TRAIN_CLEANUP_S: Final[int] = 60  # after the soft deadline: save, commit, finish transaction
BOOT_OVERHEAD_S: Final[int] = 15  # = clipcart_worker.cloud.constants.BOOT_OVERHEAD_S
LOAD_S_ESTIMATE: Final[int] = 91  # boot + weights from the Volume + encode + save: 359 s - 400 x 0.671 s (measured)

RESOLUTIONS: Final[tuple[int, ...]] = (64, 512, 768, 1024)  # 64 is for the tiny CPU pipeline in tests
RANKS: Final[tuple[int, ...]] = (2, 4, 8, 16, 32)

PresetName = Literal["quick", "standard"]
PRESET_NAMES: Final[tuple[str, ...]] = ("quick", "standard")

# s_per_step (A10, bf16, gradient checkpointing, batch 1): quick measured 0.671 (peak VRAM 5455 MB). standard stays
# at the 1.8 estimate: scaling quick by pixel count (1024/768)^2 projects ~1.2 s/step (~1050 s in all), so 1.8 is
# kept as a safe upper guess until a standard run is measured.
# soft_deadline_s is a hard stop (TIMEOUT/soft_deadline, never retried). standard = 2000 s on purpose, not 2200 s:
# its reserve ($0.827) leaves ~$0.17 of DAILY_BUDGET_USD 1.00 for images, 2200 s would leave ~$0.09. 800 steps fit
# at up to ~2.39 s/step ((2000 - 91) / 800). Raise it here AND in lora-presets.json if the real run is slower than
# ~2.0 s/step (docs/02-system-design.md section 5, "Training deadline").
PRESETS: Final[dict[str, dict[str, Any]]] = {
    "quick": {
        "steps": 400, "resolution": 768, "rank": 8, "alpha": 8, "learning_rate": 1e-4, "warmup_steps": 40,
        "soft_deadline_s": 1200, "s_per_step": 0.671,
    },
    "standard": {
        "steps": 800, "resolution": 1024, "rank": 16, "alpha": 16, "learning_rate": 1e-4, "warmup_steps": 80,
        "soft_deadline_s": 2000, "s_per_step": 1.8,
    },
}


class TrainConfig(BaseModel):
    """Everything one training run needs. Stored in loras.config (camelCase in the DB, see to_json)."""

    model_config = ConfigDict(frozen=True, extra="forbid", allow_inf_nan=False)

    preset: str
    steps: int = Field(ge=1, le=MAX_TRAIN_STEPS)
    resolution: int
    rank: int
    alpha: float = Field(gt=0, le=64)
    learning_rate: float = Field(ge=1e-6, le=1e-3)
    warmup_steps: int = Field(ge=0)
    seed: int = Field(ge=0, lt=2**53)
    trigger_word: str = Field(default=TRIGGER_WORD, pattern=r"^[a-z]{3,12}$")
    soft_deadline_s: float = Field(gt=0, le=3600)
    base_model: Literal["sdxl"] = "sdxl"

    @field_validator("resolution")
    @classmethod
    def _res(cls, v: int) -> int:
        if v not in RESOLUTIONS:
            raise ValueError(f"must be one of {RESOLUTIONS}")
        return v

    @field_validator("rank")
    @classmethod
    def _rank(cls, v: int) -> int:
        if v not in RANKS:
            raise ValueError(f"must be one of {RANKS}")
        return v

    @model_validator(mode="after")
    def _warmup(self) -> TrainConfig:
        if self.warmup_steps > self.steps:
            raise ValueError("warmup_steps must be <= steps")
        return self

    @property
    def caption(self) -> str:
        return f"a photo of {self.trigger_word} person"

    def to_json(self) -> dict[str, Any]:
        """The loras.config jsonb (camelCase, like every other jsonb the web reads)."""
        return {
            "preset": self.preset, "steps": self.steps, "resolution": self.resolution, "rank": self.rank,
            "alpha": self.alpha, "learningRate": self.learning_rate, "warmupSteps": self.warmup_steps,
            "seed": self.seed, "triggerWord": self.trigger_word, "softDeadlineS": self.soft_deadline_s,
            "baseModel": self.base_model,
        }

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> TrainConfig:
        """Read loras.config back. Only the known keys are used (the web also stores reserveUsd)."""
        keys = {"preset": "preset", "steps": "steps", "resolution": "resolution", "rank": "rank", "alpha": "alpha",
                "learningRate": "learning_rate", "warmupSteps": "warmup_steps", "seed": "seed",
                "triggerWord": "trigger_word", "softDeadlineS": "soft_deadline_s", "baseModel": "base_model"}
        return cls(**{py: data[js] for js, py in keys.items() if js in data})


def config_for(preset: str, seed: int, *, trigger_word: str = TRIGGER_WORD) -> TrainConfig:
    if preset not in PRESETS:
        raise ValueError(f"unknown preset {preset!r}")
    p = PRESETS[preset]
    return TrainConfig(
        preset=preset, steps=p["steps"], resolution=p["resolution"], rank=p["rank"], alpha=p["alpha"],
        learning_rate=p["learning_rate"], warmup_steps=p["warmup_steps"], seed=int(seed), trigger_word=trigger_word,
        soft_deadline_s=p["soft_deadline_s"],
    )


def _ceil(value: Decimal, places: str) -> Decimal:
    return value.quantize(Decimal(places), rounding=ROUND_CEILING)


def worst_rate() -> Decimal:
    """USD/s of the training container at worst (CPU at its limit, memory at 2x the request)."""
    return pricing.worst_rate(TRAIN_GPU, TRAIN_CPU_LIMIT, TRAIN_MEMORY_GIB)


def expected_rate() -> Decimal:
    return pricing.expected_rate(TRAIN_GPU, TRAIN_CPU_REQUEST, TRAIN_MEMORY_GIB)


def reserve_usd(preset: str) -> Decimal:
    """What one training of this preset can cost at worst: the soft deadline, the cleanup after it and the boot,
    all at the worst rate. The web POST and the worker's claim both reserve this much of DAILY_BUDGET_USD."""
    secs = Decimal(PRESETS[preset]["soft_deadline_s"] + TRAIN_CLEANUP_S + BOOT_OVERHEAD_S)
    return _ceil(worst_rate() * secs, "0.000001")


def est_seconds(preset: str) -> int:
    p = PRESETS[preset]
    return int(math.ceil(LOAD_S_ESTIMATE + p["steps"] * p["s_per_step"]))


def est_minutes(preset: str) -> int:
    return int(math.ceil(est_seconds(preset) / 60))


def est_usd(preset: str) -> Decimal:
    """Expected cost (estimate), rounded up to whole cents."""
    return _ceil(expected_rate() * Decimal(est_seconds(preset)), "0.01")


def presets_json() -> dict[str, Any]:
    """The exact content apps/web/src/lib/lora-presets.json must have (test_lora_presets.py diffs it)."""
    return {
        "trigger": TRIGGER_WORD,
        "minAccepted": MIN_ACCEPTED_PHOTOS,
        "minTrain": MIN_TRAIN_PHOTOS,
        "maxTrain": MAX_TRAIN_PHOTOS,
        "trainingsPerDay": TRAININGS_PER_DAY,
        "defaultPreset": "standard",
        "presets": {
            name: {
                "steps": p["steps"], "resolution": p["resolution"], "rank": p["rank"], "alpha": p["alpha"],
                "learningRate": p["learning_rate"], "warmupSteps": p["warmup_steps"],
                "softDeadlineS": p["soft_deadline_s"], "estMinutes": est_minutes(name),
                "estUsd": str(est_usd(name)), "reserveUsd": str(reserve_usd(name)),
            }
            for name, p in PRESETS.items()
        },
    }
