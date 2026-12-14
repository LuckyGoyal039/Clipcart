"""Confidence intervals: a crossed, paired cluster bootstrap over SUBJECTS and PROMPTS.

Why not resample images: images of one subject share that subject's face (some faces are simply
easier), and images of one prompt share that prompt (profile shots are harder). Resampling single
images treats 128 images as 128 independent facts and makes the CI far too narrow. Each replicate
here draws subjects with replacement AND prompts with replacement and keeps every cell of their
product, so the variance between subjects and between prompts is inside the interval. A cell is
(subject, prompt, method), summed over seeds.

Paired: every method uses the SAME draw in a replicate, and the difference (method A - method B)
is computed inside the replicate. Only complete cells (every method present) are used.

Each estimate is a ratio of sums: sum_w num / sum_w den, w = (times subject drawn) x (times prompt drawn).
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Final

import numpy as np

B_DEFAULT: Final[int] = 2000
RNG_SEED: Final[int] = 20261207
MIN_SUBJECTS_FOR_CI: Final[int] = 3
FEW_SUBJECTS: Final[int] = 8
MAX_DROPPED_FRAC: Final[float] = 0.05

Recorder = Callable[[np.ndarray, np.ndarray], None]  # (subject draws BxS, prompt draws BxP)


@dataclass(frozen=True)
class Estimate:
    value: float | None
    ci95: tuple[float, float] | None
    flags: tuple[str, ...] = ()

    def as_dict(self, nd: int = 4) -> dict[str, object]:
        return {
            "value": None if self.value is None else round(self.value, nd),
            "ci95": None if self.ci95 is None else [round(self.ci95[0], nd), round(self.ci95[1], nd)],
            "flags": list(self.flags),
        }


@dataclass(frozen=True)
class BootResult:
    estimates: dict[str, Estimate]  # per method
    diffs: dict[tuple[str, str], Estimate]  # (a, b) -> a - b
    n_subjects: int
    n_prompts: int
    flags: tuple[str, ...] = field(default=())


def _multiplicity(draws: np.ndarray, n: int) -> np.ndarray:
    out = np.zeros((draws.shape[0], n), dtype=np.float64)
    rows = np.repeat(np.arange(draws.shape[0]), draws.shape[1])
    np.add.at(out, (rows, draws.reshape(-1)), 1.0)
    return out


def _percentile(samples: np.ndarray) -> tuple[tuple[float, float] | None, bool]:
    ok = samples[np.isfinite(samples)]
    dropped = 1.0 - ok.size / max(1, samples.size)
    if ok.size == 0 or dropped > MAX_DROPPED_FRAC:
        return None, True
    lo, hi = np.percentile(ok, [2.5, 97.5])
    return (float(lo), float(hi)), False


def ci_flags(n_subjects: int, n_prompts: int) -> tuple[str, ...]:
    flags: list[str] = []
    if n_subjects < MIN_SUBJECTS_FOR_CI:
        flags.append("too_few_subjects")
    elif n_subjects < FEW_SUBJECTS:
        flags.append("few_subjects")
    if n_prompts <= 1:
        flags.append("subjects_only")
    return tuple(flags)


def crossed_bootstrap(
    num: Mapping[str, np.ndarray],
    den: Mapping[str, np.ndarray],
    *,
    pairs: Sequence[tuple[str, str]] = (),
    b: int = B_DEFAULT,
    seed: int = RNG_SEED,
    recorder: Recorder | None = None,
) -> BootResult:
    """`num[m]` and `den[m]` are (S, P) arrays of per-cell sums for method m, over the SAME
    subjects and prompts. Incomplete cells must already be zeroed in every method (see cell_arrays).
    Never returns NaN: an undefined estimate is None with a flag."""
    methods = list(num)
    if not methods:
        raise ValueError("no methods")
    s, p = np.asarray(num[methods[0]]).shape
    for m in methods:
        if np.asarray(num[m]).shape != (s, p) or np.asarray(den[m]).shape != (s, p):
            raise ValueError("every method needs (S, P) num and den arrays")
    flags = ci_flags(s, p)
    rng = np.random.default_rng(seed)
    sd = rng.integers(0, s, size=(b, s)) if s > 0 else np.zeros((b, 0), dtype=np.int64)
    pd = rng.integers(0, p, size=(b, p)) if p > 0 else np.zeros((b, 0), dtype=np.int64)
    if recorder is not None:
        recorder(sd, pd)
    ws, wp = _multiplicity(sd, s), _multiplicity(pd, p)

    def point(m: str) -> float | None:
        d = float(np.sum(den[m]))
        v = None if d == 0 else float(np.sum(num[m]) / d)
        return v if v is not None and np.isfinite(v) else None  # never NaN or inf: None + "no_data"

    def reps(m: str) -> np.ndarray:
        nn = np.einsum("bi,ij,bj->b", ws, np.asarray(num[m], dtype=np.float64), wp)
        dd = np.einsum("bi,ij,bj->b", ws, np.asarray(den[m], dtype=np.float64), wp)
        with np.errstate(divide="ignore", invalid="ignore"):
            return np.where(dd > 0, nn / np.where(dd > 0, dd, 1.0), np.nan)

    allow_ci = "too_few_subjects" not in flags
    estimates: dict[str, Estimate] = {}
    cache: dict[str, np.ndarray] = {}
    for m in methods:
        v = point(m)
        f = list(flags)
        ci = None
        if v is None:
            f.append("no_data")
        elif allow_ci:
            cache[m] = reps(m)
            ci, unstable = _percentile(cache[m])
            if unstable:
                f.append("unstable")
        estimates[m] = Estimate(v, ci, tuple(f))
    diffs: dict[tuple[str, str], Estimate] = {}
    for a, c in pairs:
        va, vc = estimates[a].value, estimates[c].value
        f = list(flags)
        if va is None or vc is None:
            diffs[(a, c)] = Estimate(None, None, (*f, "no_data"))
            continue
        ci = None
        if allow_ci:
            ra = cache.get(a, reps(a))
            rc = cache.get(c, reps(c))
            ci, unstable = _percentile(ra - rc)
            if unstable:
                f.append("unstable")
        diffs[(a, c)] = Estimate(va - vc, ci, tuple(f))
    return BootResult(estimates, diffs, s, p, flags)


def cell_arrays(
    cells: Mapping[tuple[str, str, str], tuple[float, float]],
    methods: Sequence[str],
    subjects: Sequence[str],
    prompts: Sequence[str],
) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray], int]:
    """Turn {(subject, prompt, method): (num, den)} into (S, P) arrays, keeping only cells that
    EVERY method has (a guard may stop a run mid-way; R5). Returns (num, den, n_complete)."""
    s_idx = {x: i for i, x in enumerate(subjects)}
    p_idx = {x: i for i, x in enumerate(prompts)}
    num = {m: np.zeros((len(subjects), len(prompts))) for m in methods}
    den = {m: np.zeros((len(subjects), len(prompts))) for m in methods}
    complete = 0
    for subj in subjects:
        for pr in prompts:
            if not all((subj, pr, m) in cells for m in methods):
                continue
            complete += 1
            for m in methods:
                n, d = cells[(subj, pr, m)]
                num[m][s_idx[subj], p_idx[pr]] = n
                den[m][s_idx[subj], p_idx[pr]] = d
    return num, den, complete
