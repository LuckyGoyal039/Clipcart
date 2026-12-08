"""Run modes, the frozen run config and its hash, git state and bench paths.

`config_sha256` covers everything that changes what a number means: the commit, the prompt-set,
subject-set and calibration shas, the analyzer version, the model revisions, the methods, the
cells and the generation settings. A resumed run must have the same hash, so a run is never
measured with two different setups. Guards (--max-images, --max-cost, --max-minutes) are NOT part
of the hash: raising a limit and resuming is allowed.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field

Mode = Literal["smoke", "quick", "full"]
MODES: Final[tuple[str, ...]] = ("smoke", "quick", "full")
METHODS_DEFAULT: Final[tuple[str, ...]] = ("prompt_only", "instantid")
METHODS_KNOWN: Final[tuple[str, ...]] = ("prompt_only", "instantid", "lora", "lora_instantid")
SEEDS: Final[tuple[int, ...]] = (1001, 2002, 3003, 4004)
BASE_MODEL: Final[str] = "sdxl"
RUN_NAME_RE: Final[re.Pattern[str]] = re.compile(r"^[a-z0-9][a-z0-9-]{2,62}$")


class NotAvailableYet(Exception):
    """A method the contract names but the bench cannot run yet (lora)."""


@dataclass(frozen=True)
class ModeSpec:
    subjects: int | None  # None = every frozen subject
    prompts: str  # "smoke" | "first_per_category" | "all"
    seeds: tuple[int, ...]
    size: int
    steps: int
    guidance: float
    identity_strength: float
    publishable: bool
    allow_dirty: bool
    draft_settings: bool


MODE_SPECS: Final[dict[str, ModeSpec]] = {
    # 1 subject x 2 prompts (closeup, profile) x 1 seed x 2 methods = 4 images. Never publishable.
    "smoke": ModeSpec(1, "smoke", SEEDS[:1], 768, 8, 5.0, 0.8, publishable=False, allow_dirty=True, draft_settings=True),
    # 4 x 8 (first prompt per category) x 2 x 2 = 128 images, labelled "draft settings".
    "quick": ModeSpec(4, "first_per_category", SEEDS[:2], 768, 16, 5.0, 0.8, publishable=True, allow_dirty=False,
                      draft_settings=True),
    # every subject x 24 x 4 x methods. Meant for Modal (track D); runs locally only if asked.
    "full": ModeSpec(None, "all", SEEDS, 1024, 30, 5.0, 0.8, publishable=True, allow_dirty=False, draft_settings=False),
}
SMOKE_CATEGORIES: Final[tuple[str, ...]] = ("closeup", "profile")


class GenSettings(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    width: int
    height: int
    steps: int
    guidance_scale: float
    identity_strength: float

    def to_camel(self) -> dict[str, Any]:
        return {
            "width": self.width,
            "height": self.height,
            "steps": self.steps,
            "guidanceScale": self.guidance_scale,
            "identityStrength": self.identity_strength,
        }


class RunConfig(BaseModel):
    """Everything a run's numbers depend on. Frozen; hashed by config_sha256()."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    name: str
    mode: Mode
    base_model: str = BASE_MODEL
    methods: tuple[str, ...]
    subject_codes: tuple[str, ...]
    prompt_ids: tuple[str, ...]
    seeds: tuple[int, ...]
    settings: GenSettings
    prompt_set_version: str
    prompt_set_sha256: str
    subject_set: str
    subject_set_sha256: str
    calibration_sha256: str | None
    analyzer_version: str
    model_revisions: dict[str, str] = Field(default_factory=dict)
    git_commit: str
    git_dirty: bool
    overrides: dict[str, Any] = Field(default_factory=dict)
    notes: tuple[str, ...] = ()

    def hashed(self) -> dict[str, Any]:
        return self.model_dump(mode="json", exclude={"notes"})

    def config_sha256(self) -> str:
        text = json.dumps(self.hashed(), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
        return "sha256:" + hashlib.sha256(text.encode("ascii")).hexdigest()

    @property
    def spec(self) -> ModeSpec:
        return MODE_SPECS[self.mode]

    @property
    def n_images(self) -> int:
        return len(self.methods) * len(self.subject_codes) * len(self.prompt_ids) * len(self.seeds)


def check_run_name(name: str) -> str:
    if not RUN_NAME_RE.match(name):
        raise ValueError("run name must be 3-63 chars of a-z, 0-9 and '-', starting with a letter or digit")
    return name


def check_methods(methods: Sequence[str]) -> tuple[str, ...]:
    out: list[str] = []
    for m in methods:
        if m not in METHODS_KNOWN:
            raise ValueError(f"unknown method {m!r}")
        if m.startswith("lora"):
            raise NotAvailableYet(f"{m}: LoRA training is not built yet (M4); the bench cannot run it")
        if m in out:
            raise ValueError(f"method {m} listed twice")
        out.append(m)
    if not out:
        raise ValueError("at least one method is needed")
    return tuple(out)


# --------------------------------------------------------------------------- git
GitRunner = Callable[[Sequence[str]], str]


def _git(args: Sequence[str], cwd: Path | None = None) -> str:
    return subprocess.run(
        ["git", *args], cwd=str(cwd) if cwd else None, capture_output=True, text=True, check=True, timeout=30
    ).stdout


@dataclass(frozen=True)
class GitState:
    commit: str
    dirty: bool


def git_state(repo: Path, runner: GitRunner | None = None) -> GitState:
    """HEAD commit and whether tracked or untracked files differ. Untracked files in the bench's own
    output folders are ignored by .gitignore, so a finished run does not make the tree dirty."""
    run = runner if runner is not None else (lambda a: _git(a, repo))
    try:
        commit = run(["rev-parse", "HEAD"]).strip()
        dirty = bool(run(["status", "--porcelain"]).strip())
    except (OSError, subprocess.SubprocessError):
        return GitState("unknown", True)
    return GitState(commit or "unknown", dirty)


# --------------------------------------------------------------------------- paths
def bench_home() -> Path:
    """CLIPCART_BENCH_HOME, else %LOCALAPPDATA%\\clipcart\\bench (outside OneDrive and the repo)."""
    env = os.environ.get("CLIPCART_BENCH_HOME")
    if env:
        return Path(env)
    local = os.environ.get("LOCALAPPDATA")
    return Path(local) / "clipcart" / "bench" if local else Path.home() / ".cache" / "clipcart" / "bench"


def run_dir(name: str, home: Path | None = None) -> Path:
    return (home or bench_home()) / "runs" / check_run_name(name)
