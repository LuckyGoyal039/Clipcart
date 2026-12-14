"""Identity threshold tau: calibrated OUT OF POOL, with its uncertainty stated.

Pool: identities that are never benchmarked, 4 photos ("tiles") each. Default recipe: a seed face
plus 4 IP-Adapter sibling photos per identity (workflows, recipe "siblings"); the older recipe cut
one plain-SDXL 2x2 sheet into 4 tiles. This module only sees the 4 embeddings per identity.
Statistic: the SAME as the bench. A bench output is scored against the unit mean of K = 3 holdout
embeddings (metrics.gallery). Here gallery_j = gallery(3 hash-chosen tiles of identity j).

  impostor  every tile of identity i != j against gallery_j      n * (n - 1) * 4 scores
  genuine   the 4th tile of j against gallery_j                    n scores (same seed face or
            same render as the gallery, so this TAR is an optimistic CEILING and is labelled so)

tau is the 0.99 quantile of the impostor scores (FAR 1 %). Impostor pairs share identities, so the
counts overstate the information: the CI on tau (and on the observed FAR and the TAR ceiling)
comes from a bootstrap that resamples IDENTITIES, not pairs. The output states every count.
"""

from __future__ import annotations

import hashlib
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, field
from typing import Any, Final

import numpy as np

from clipcart_bench.metrics import THRESHOLD_WARN_FAR, cos, gallery, transfer_far
from clipcart_bench.stats import RNG_SEED

FAR_TARGET: Final[float] = 0.01
GALLERY_K: Final[int] = 3
TILES: Final[int] = 4
MIN_IDENTITIES: Final[int] = 24
MIN_IMPOSTORS: Final[int] = 2000
MAX_TAU_CI_WIDTH: Final[float] = 0.08
B_CAL: Final[int] = 2000
_CHUNK: Final[int] = 200


class CalibrationError(Exception):
    pass


def gallery_indices(identity: str, n_tiles: int, k: int = GALLERY_K) -> tuple[int, ...]:
    """K tile indices chosen by hash (deterministic, independent of tile content)."""
    if n_tiles <= k:
        raise CalibrationError(f"identity {identity}: {n_tiles} tiles, need more than {k}")
    order = sorted(range(n_tiles), key=lambda i: hashlib.sha256(f"{identity}:{i}".encode()).hexdigest())
    return tuple(sorted(order[:k]))


@dataclass(frozen=True)
class Scores:
    impostor: np.ndarray  # (N,)
    imp_probe: np.ndarray  # identity index of the probe tile
    imp_gallery: np.ndarray  # identity index of the gallery
    genuine: np.ndarray  # (G,)
    gen_identity: np.ndarray
    identities: tuple[str, ...]


def calibration_scores(identities: Mapping[str, Sequence[Any]], k: int = GALLERY_K) -> Scores:
    ids = tuple(sorted(identities))
    gal: dict[str, np.ndarray] = {}
    probes: dict[str, list[np.ndarray]] = {}
    for ident in ids:
        tiles = list(identities[ident])
        g_idx = gallery_indices(ident, len(tiles), k)
        gal[ident] = gallery([tiles[i] for i in g_idx])
        probes[ident] = [np.asarray(tiles[i]) for i in range(len(tiles)) if i not in g_idx]
    imp, ip, ig, gen, gi = [], [], [], [], []
    for j, gj in enumerate(ids):
        for i, pi in enumerate(ids):
            if i == j:
                for t in probes[pi]:
                    gen.append(cos(t, gal[gj]))
                    gi.append(j)
                continue
            for t in identities[pi]:
                imp.append(cos(t, gal[gj]))
                ip.append(i)
                ig.append(j)
    return Scores(
        np.asarray(imp, dtype=np.float64),
        np.asarray(ip, dtype=np.int64),
        np.asarray(ig, dtype=np.int64),
        np.asarray(gen, dtype=np.float64),
        np.asarray(gi, dtype=np.int64),
        ids,
    )


def quantile(scores: np.ndarray, q: float) -> float:
    """The smallest score s with share(scores <= s) >= q (inverted CDF, no interpolation)."""
    return float(np.quantile(np.asarray(scores, dtype=np.float64), q, method="inverted_cdf"))


def _weighted_quantiles(sorted_scores: np.ndarray, weights: np.ndarray, q: float) -> np.ndarray:
    """Row-wise inverted-CDF quantile of `sorted_scores` under weight rows (B, N)."""
    cw = np.cumsum(weights, axis=1)
    total = cw[:, -1:]
    with np.errstate(invalid="ignore"):
        idx = np.argmax(cw >= q * total - 1e-9, axis=1)
    out = sorted_scores[idx].astype(np.float64)
    out[total[:, 0] <= 0] = np.nan
    return out


@dataclass(frozen=True)
class Calibration:
    metric: str
    tau: float
    tau_ci95: tuple[float, float]
    far_target: float
    far_observed: float
    far_observed_ci95: tuple[float, float]
    tar_ceiling: float
    tar_ceiling_ci95: tuple[float, float]
    n_identities: int
    n_impostor: int
    n_genuine: int
    gallery_k: int
    bootstrap: dict[str, Any] = field(default_factory=dict)
    problems: tuple[str, ...] = ()

    @property
    def passed(self) -> bool:
        return not self.problems

    def to_json(self) -> dict[str, Any]:
        d = asdict(self)
        d["tau_ci95"] = list(self.tau_ci95)
        d["far_observed_ci95"] = list(self.far_observed_ci95)
        d["tar_ceiling_ci95"] = list(self.tar_ceiling_ci95)
        d["problems"] = list(self.problems)
        d["passed"] = self.passed
        return d


def calibrate(
    identities: Mapping[str, Sequence[Any]],
    *,
    metric: str = "arcface",
    far: float = FAR_TARGET,
    k: int = GALLERY_K,
    b: int = B_CAL,
    seed: int = RNG_SEED,
    min_identities: int | None = None,
    min_impostors: int | None = None,
    max_ci_width: float | None = None,
) -> Calibration:
    min_identities = MIN_IDENTITIES if min_identities is None else min_identities
    min_impostors = MIN_IMPOSTORS if min_impostors is None else min_impostors
    max_ci_width = MAX_TAU_CI_WIDTH if max_ci_width is None else max_ci_width
    sc = calibration_scores(identities, k)
    n = len(sc.identities)
    if n < 2 or sc.impostor.size == 0:
        raise CalibrationError("need at least 2 identities")
    # Stored with 6 decimals; every rate below is computed at the STORED value the bench will use.
    tau = round(quantile(sc.impostor, 1.0 - far), 6)
    far_obs = float(np.mean(sc.impostor >= tau))
    tar = float(np.mean(sc.genuine >= tau)) if sc.genuine.size else 0.0

    rng = np.random.default_rng(seed)
    order = np.argsort(sc.impostor, kind="stable")
    s_sorted = sc.impostor[order]
    p_sorted, g_sorted = sc.imp_probe[order], sc.imp_gallery[order]
    hits_sorted = (s_sorted >= tau).astype(np.float64)
    gen_hit = (sc.genuine >= tau).astype(np.float64)
    taus, fars, tars = [], [], []
    for start in range(0, b, _CHUNK):
        nb = min(_CHUNK, b - start)
        draws = rng.integers(0, n, size=(nb, n))
        m = np.zeros((nb, n))
        np.add.at(m, (np.repeat(np.arange(nb), n), draws.reshape(-1)), 1.0)
        # pair weight = (times probe identity drawn) x (times gallery identity drawn); i != j by construction
        w = m[:, p_sorted] * m[:, g_sorted]
        taus.append(_weighted_quantiles(s_sorted, w, 1.0 - far))
        tw = w.sum(axis=1)
        with np.errstate(invalid="ignore", divide="ignore"):
            fars.append((w * hits_sorted).sum(axis=1) / tw)
        gw = m[:, sc.gen_identity]
        with np.errstate(invalid="ignore", divide="ignore"):
            tars.append((gw * gen_hit).sum(axis=1) / gw.sum(axis=1))

    def ci(x: list[np.ndarray]) -> tuple[float, float]:
        a = np.concatenate(x)
        a = a[np.isfinite(a)]
        lo, hi = np.percentile(a, [2.5, 97.5])
        return round(float(lo), 4), round(float(hi), 4)

    tau_ci = ci(taus)
    problems: list[str] = []
    if n < min_identities:
        problems.append(f"only {n} usable identities (need {min_identities})")
    if sc.impostor.size < min_impostors:
        problems.append(f"only {sc.impostor.size} impostor scores (need {min_impostors})")
    if round(tau_ci[1] - tau_ci[0], 6) > max_ci_width:  # exactly 0.08 passes (no float noise)
        problems.append(f"tau CI width {tau_ci[1] - tau_ci[0]:.3f} > {max_ci_width}")
    return Calibration(
        metric=metric,
        tau=tau,
        tau_ci95=tau_ci,
        far_target=far,
        far_observed=round(far_obs, 5),
        far_observed_ci95=ci(fars),
        tar_ceiling=round(tar, 4),
        tar_ceiling_ci95=ci(tars),
        n_identities=n,
        n_impostor=int(sc.impostor.size),
        n_genuine=int(sc.genuine.size),
        gallery_k=k,
        bootstrap={"unit": "identity", "b": b, "seed": seed, "tailPoints": int(np.sum(sc.impostor >= tau))},
        problems=tuple(problems),
    )


def threshold_warning(subject_far: float | None, floor_fars: Mapping[str, float | None]) -> bool:
    """tau was set on synthetic calibration photos; if it lets through more than 3 % of other-subject pairs on
    bench photos (subjectFar) or on generated outputs (floorFar), it may be lenient there."""
    vals = [subject_far, *floor_fars.values()]
    return any(v is not None and v > THRESHOLD_WARN_FAR for v in vals)


__all__ = [
    "Calibration",
    "CalibrationError",
    "calibrate",
    "calibration_scores",
    "gallery_indices",
    "quantile",
    "threshold_warning",
    "transfer_far",
]
