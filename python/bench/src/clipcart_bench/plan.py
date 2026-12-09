"""The run plan: which images, in which order.

A CELL is (subject, prompt, seed). Every method runs inside the same cell before the next cell
starts (cell-major order), and the method order flips on every other cell, so a run stopped by a
guard has measured every method on the same cells and no method always runs first (warm caches,
thermal drift). Statistics use complete cells only.

Cells are ordered seed, then prompt, then subject: a run cut short still covers every subject on
the prompts it reached, which keeps the between-subject part of the CI honest.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from clipcart_bench.config import MODE_SPECS, SMOKE_CATEGORIES, RunConfig
from clipcart_bench.prompts import PromptSet


@dataclass(frozen=True)
class Cell:
    index: int
    subject: str
    prompt_id: str
    seed: int


@dataclass(frozen=True)
class Item:
    cell: Cell
    method: str
    base_model: str

    @property
    def key(self) -> str:
        return result_key(self.cell.subject, self.cell.prompt_id, self.base_model, self.method, self.cell.seed)


def result_key(subject: str, prompt_id: str, base_model: str, method: str, seed: int) -> str:
    """The ledger key; the same tuple is the eval_results UNIQUE constraint."""
    return f"{subject}|{prompt_id}|{base_model}|{method}|{int(seed)}"


def mode_prompt_ids(mode: str, ps: PromptSet) -> tuple[str, ...]:
    kind = MODE_SPECS[mode].prompts
    if kind == "smoke":
        return tuple(next(p.id for p in ps.prompts if p.category == c) for c in SMOKE_CATEGORIES)
    if kind == "first_per_category":
        return tuple(p.id for p in ps.first_per_category())
    return tuple(p.id for p in ps.prompts)


def cells(config: RunConfig) -> list[Cell]:
    out: list[Cell] = []
    for seed in config.seeds:
        for pid in config.prompt_ids:
            for subj in config.subject_codes:
                out.append(Cell(len(out), subj, pid, seed))
    return out


def method_order(methods: Sequence[str], cell_index: int) -> tuple[str, ...]:
    m = tuple(methods)
    return m if cell_index % 2 == 0 else tuple(reversed(m))


def build_plan(config: RunConfig, max_images: int | None = None) -> list[Item]:
    """All items in run order. `max_images` keeps only WHOLE cells (never half a cell)."""
    items: list[Item] = []
    per_cell = len(config.methods)
    cell_list = cells(config)
    if max_images is not None:
        if max_images < 0:
            raise ValueError("max_images must be >= 0")
        cell_list = cell_list[: max_images // per_cell]
    for c in cell_list:
        for m in method_order(config.methods, c.index):
            items.append(Item(c, m, config.base_model))
    return items
