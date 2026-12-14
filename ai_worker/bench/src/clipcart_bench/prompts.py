"""Versioned prompt sets. A set is frozen by LOCK.json: any edit to v1.json is refused; make a v2.

The lock hashes the CANONICAL JSON (parsed, sorted keys, no whitespace), not the file bytes, so a
git line-ending conversion on Windows does not break it, while any change of a word does.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

BENCH_DIR: Final[Path] = Path(__file__).resolve().parents[2]
PROMPTS_DIR: Final[Path] = BENCH_DIR / "prompts"
LOCK_FILE: Final[str] = "LOCK.json"

CATEGORIES: Final[tuple[str, ...]] = (
    "closeup",
    "upper_body",
    "full_body",
    "profile",
    "expression",
    "style",
    "lighting",
    "accessories",
)
PER_CATEGORY: Final[int] = 3
# Categories where a copied reference pose is wrong (the prompt asks for a turned head).
POSE_CHANGE_CATEGORIES: Final[frozenset[str]] = frozenset({"profile"})


class PromptSetError(Exception):
    """The prompt set is missing, malformed or does not match its lock."""


@dataclass(frozen=True)
class BenchPrompt:
    id: str
    category: str
    scene: str


@dataclass(frozen=True)
class PromptSet:
    version: str
    sha256: str
    negative_prompt: str
    prompts: tuple[BenchPrompt, ...]

    def by_id(self, prompt_id: str) -> BenchPrompt:
        for p in self.prompts:
            if p.id == prompt_id:
                return p
        raise KeyError(prompt_id)

    def first_per_category(self) -> tuple[BenchPrompt, ...]:
        out: list[BenchPrompt] = []
        for cat in CATEGORIES:
            out.append(next(p for p in self.prompts if p.category == cat))
        return tuple(out)


def canonical_sha256(data: Any) -> str:
    text = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return "sha256:" + hashlib.sha256(text.encode("ascii")).hexdigest()


def _validate(data: Any, version: str) -> PromptSet:
    if not isinstance(data, dict) or set(data) != {"version", "negativePrompt", "prompts"}:
        raise PromptSetError("prompt set must have exactly: version, negativePrompt, prompts")
    if data["version"] != version:
        raise PromptSetError(f"file says version {data['version']!r}, expected {version!r}")
    neg = data["negativePrompt"]
    if not isinstance(neg, str) or not neg.strip():
        raise PromptSetError("negativePrompt must be a non-empty string")
    raw = data["prompts"]
    if not isinstance(raw, list):
        raise PromptSetError("prompts must be a list")
    prompts: list[BenchPrompt] = []
    for i, p in enumerate(raw):
        if not isinstance(p, dict) or set(p) != {"id", "category", "scene"}:
            raise PromptSetError(f"prompt {i} must have exactly: id, category, scene")
        if not all(isinstance(p[k], str) and p[k].strip() for k in ("id", "category", "scene")):
            raise PromptSetError(f"prompt {i}: id, category and scene must be non-empty strings")
        if p["category"] not in CATEGORIES:
            raise PromptSetError(f"prompt {p['id']}: unknown category {p['category']!r}")
        prompts.append(BenchPrompt(p["id"], p["category"], p["scene"]))
    ids = [p.id for p in prompts]
    if len(set(ids)) != len(ids):
        raise PromptSetError("prompt ids must be unique")
    for cat in CATEGORIES:
        n = sum(1 for p in prompts if p.category == cat)
        if n != PER_CATEGORY:
            raise PromptSetError(f"category {cat} has {n} prompts, expected {PER_CATEGORY}")
    return PromptSet(version=version, sha256=canonical_sha256(data), negative_prompt=neg, prompts=tuple(prompts))


def load_prompt_set(version: str = "v1", directory: Path = PROMPTS_DIR) -> PromptSet:
    """Load `<directory>/<version>.json` and refuse it unless its canonical sha matches LOCK.json."""
    path = Path(directory) / f"{version}.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PromptSetError(f"cannot read {path.name}: {exc}") from None
    ps = _validate(data, version)
    try:
        lock = json.loads((Path(directory) / LOCK_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PromptSetError(f"cannot read {LOCK_FILE}: {exc}") from None
    pinned = lock.get(version) if isinstance(lock, dict) else None
    if pinned is None:
        raise PromptSetError(f"{LOCK_FILE} has no entry for {version}; a new set needs a lock entry")
    if pinned != ps.sha256:
        raise PromptSetError(
            f"{version}.json was edited (sha {ps.sha256} != locked {pinned}). A frozen set never changes: make a new version."
        )
    return ps


def render(descriptor: str, scene: str) -> str:
    """The one prompt text every method gets: the subject's coarse descriptor, then the scene."""
    d, s = descriptor.strip(), scene.strip()
    if not d or not s:
        raise ValueError("descriptor and scene must be non-empty")
    return f"{d}, {s}"
