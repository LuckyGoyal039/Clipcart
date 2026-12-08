"""Per-image measures and per-method point estimates (pure numpy; no models).

Identity is scored against the subject's HOLDOUT centroid (`arcface_ref`, the unit mean of the
holdout embeddings, exactly photo_set.decide's step 6), never against the conditioning reference.
A no-face output counts as an identity FAIL (never dropped). A failed generation also counts as a
fail in every "share of all images" rate and is reported again as a failure rate.

Every per-method number is a RATIO OF SUMS over images: num/den. The bootstrap (stats.py) uses the
same num/den per cell, so the point estimate and its CI are the same statistic.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final

import numpy as np

POSE_COPY_KPS: Final[float] = 0.03  # mean keypoint distance / min(W, H)
POSE_COPY_DEG: Final[float] = 10.0  # max |delta yaw|, |delta pitch|, |delta roll|
COPIES_REFERENCE_MARGIN: Final[float] = 0.30  # copy rate above prompt_only's by more than this
THRESHOLD_WARN_FAR: Final[float] = 0.03


def unit(v: Any) -> np.ndarray:
    a = np.asarray(v, dtype=np.float64).reshape(-1)
    n = float(np.linalg.norm(a))
    if a.size == 0 or not np.isfinite(a).all() or n <= 1e-12:
        raise ValueError("embedding must be finite and non-zero")
    return a / n


def cos(a: Any, b: Any) -> float:
    ua, ub = unit(a), unit(b)
    if ua.shape != ub.shape:
        raise ValueError(f"shape mismatch {ua.shape} vs {ub.shape}")
    return float(np.clip(ua @ ub, -1.0, 1.0))


def gallery(embs: Sequence[Any]) -> np.ndarray:
    """Unit mean of unit embeddings: the scoring statistic (decide's arcface_ref) and the
    calibration gallery use this one function, so tau is calibrated on the statistic it gates."""
    if len(embs) == 0:
        raise ValueError("gallery needs at least one embedding")
    return unit(np.mean(np.stack([unit(e) for e in embs]), axis=0)).astype(np.float32)


class HoldoutLeak(ValueError):
    """The conditioning reference is among the holdouts it would be scored against."""


def holdout_centroid(
    holdouts: Mapping[str, Any], reference_id: str, *, reference_emb: Any | None = None, dup_cos: float = 0.97
) -> np.ndarray:
    """The scoring target. Refuses when the reference is one of the holdouts, by id or by a
    near-identical embedding (the same render saved twice would otherwise sneak in)."""
    if not holdouts:
        raise ValueError("no holdouts")
    if reference_id in holdouts:
        raise HoldoutLeak(f"reference {reference_id} is a holdout")
    if reference_emb is not None:
        for hid, e in holdouts.items():
            if cos(reference_emb, e) >= dup_cos:
                raise HoldoutLeak(f"holdout {hid} is a near-copy of the reference (cos >= {dup_cos})")
    return gallery(list(holdouts.values()))


def identity_pass(face_detected: bool, score: float | None, tau: float) -> bool:
    """No face is a fail; a score exactly at tau passes."""
    return bool(face_detected and score is not None and math.isfinite(score) and score >= tau)


def kps_distance(out_kps: Any, ref_canvas_kps: Any, size: tuple[int, int]) -> float:
    o = np.asarray(out_kps, dtype=np.float64).reshape(-1, 2)
    r = np.asarray(ref_canvas_kps, dtype=np.float64).reshape(-1, 2)
    if o.shape != r.shape:
        raise ValueError("keypoint shapes differ")
    return float(np.mean(np.linalg.norm(o - r, axis=1)) / float(min(size)))


def pose_copy(
    out_kps: Any,
    ref_canvas_kps: Any,
    out_pose: Mapping[str, float],
    ref_pose: Mapping[str, float],
    size: tuple[int, int],
) -> tuple[float, bool]:
    """(kps_dist, copied). Copied = the output face sits where the reference keypoints were drawn
    on the canvas (kps_dist <= 0.03) AND has the same head angles (all within 10 degrees)."""
    d = kps_distance(out_kps, ref_canvas_kps, size)
    dang = max(abs(float(out_pose[k]) - float(ref_pose[k])) for k in ("yaw", "pitch", "roll"))
    return d, bool(d <= POSE_COPY_KPS and dang <= POSE_COPY_DEG)


def diversity(embs: Sequence[Any]) -> float | None:
    """1 - mean pairwise cosine of image embeddings; None with fewer than 2."""
    if len(embs) < 2:
        return None
    m = np.stack([unit(e) for e in embs])
    c = m @ m.T
    n = len(embs)
    mean_pair = (c.sum() - np.trace(c)) / (n * (n - 1))
    return float(1.0 - mean_pair)


# --------------------------------------------------------------------------- rows
@dataclass
class ImageRow:
    """One ledger result, as the statistics see it."""

    subject: str
    pool: str  # synthetic | consented
    prompt_id: str
    category: str
    method: str
    seed: int
    status: str  # succeeded | failed
    face_detected: bool = False
    arcface: float | None = None
    arcface_ref_score: float | None = None
    sface: float | None = None
    clip: float | None = None
    kps_dist: float | None = None
    pose_copy: bool | None = None
    identity_pass: bool = False
    sface_pass: bool = False
    run_ms: int = 0
    cost_usd: float = 0.0
    other_scores: dict[str, float] = field(default_factory=dict)  # ArcFace vs OTHER subjects' refs
    clip_emb: np.ndarray | None = field(default=None, repr=False)

    @property
    def ok(self) -> bool:
        return self.status == "succeeded"


NumDen = Callable[[ImageRow], tuple[float, float]]


def _finite(v: float | None) -> bool:
    return v is not None and math.isfinite(float(v))


def _nd(cond: bool, value: float | None) -> tuple[float, float]:
    """A value that is missing or not finite (a hand-edited ledger) is left out, never averaged in."""
    return (float(value), 1.0) if cond and _finite(value) else (0.0, 0.0)


def make_metrics(tau: float) -> dict[str, NumDen]:
    """Every bootstrapped metric as a per-image (num, den)."""

    def others(r: ImageRow) -> list[float]:
        if not (r.ok and r.face_detected):
            return []
        return [float(v) for v in r.other_scores.values() if _finite(v)]

    def floor(r: ImageRow) -> tuple[float, float]:
        v = others(r)
        return (float(np.mean(v)), 1.0) if v else (0.0, 0.0)

    def floor_far(r: ImageRow) -> tuple[float, float]:
        v = others(r)
        return float(sum(1 for s in v if s >= tau)), float(len(v))

    return {
        "identityPassRate": lambda r: (float(r.identity_pass), 1.0),
        "identityPassRateNoCopy": lambda r: _nd(r.pose_copy is not True, float(r.identity_pass)),
        "arcfaceMean": lambda r: _nd(r.ok, r.arcface),
        "sfaceMean": lambda r: _nd(r.ok, r.sface),
        "sfacePassRate": lambda r: (float(r.sface_pass), 1.0),
        "clipMean": lambda r: _nd(r.ok, r.clip),
        "faceDetectRate": lambda r: _nd(r.ok, float(r.face_detected)),
        "poseCopyRate": lambda r: _nd(r.ok and r.pose_copy is not None, float(bool(r.pose_copy))),
        "refGap": lambda r: _nd(
            r.ok and _finite(r.arcface) and _finite(r.arcface_ref_score),
            (r.arcface_ref_score or 0.0) - (r.arcface or 0.0),
        ),
        "floor": floor,
        "floorFar": floor_far,
        "failureRate": lambda r: (float(not r.ok), 1.0),
    }


def ratio(rows: Iterable[ImageRow], f: NumDen) -> float | None:
    num = den = 0.0
    for r in rows:
        n, d = f(r)
        num += n
        den += d
    return None if den == 0 else num / den


def seconds_per_image(rows: Iterable[ImageRow]) -> dict[str, float | None]:
    ms = sorted(r.run_ms for r in rows if r.ok)
    if not ms:
        return {"median": None, "p90": None}
    a = np.asarray(ms, dtype=np.float64) / 1000.0
    return {"median": round(float(np.median(a)), 2), "p90": round(float(np.quantile(a, 0.9)), 2)}


def group_diversity(rows: Iterable[ImageRow]) -> float | None:
    """Mean over (subject, prompt) groups of the across-seed diversity; None with 1 seed."""
    groups: dict[tuple[str, str], list[np.ndarray]] = {}
    for r in rows:
        if r.ok and r.clip_emb is not None:
            groups.setdefault((r.subject, r.prompt_id), []).append(r.clip_emb)
    vals = [d for g in groups.values() if (d := diversity(g)) is not None]
    return None if not vals else float(np.mean(vals))


def copies_reference(copy_rate: float | None, baseline_rate: float | None) -> bool:
    """A method copies the reference when its pose-copy rate beats prompt_only's (the chance level)
    by more than 0.30."""
    if copy_rate is None or baseline_rate is None:
        return False
    return bool(copy_rate - baseline_rate > COPIES_REFERENCE_MARGIN + 1e-12)


def ceiling(ref_scores: Mapping[str, float]) -> float | None:
    """Mean over subjects of cos(reference photo, arcface_ref): what a real held-out photo scores."""
    v = [float(s) for s in ref_scores.values()]
    return None if not v else float(np.mean(v))


def transfer_far(probes: Mapping[str, Sequence[Any]], refs: Mapping[str, Any], tau: float) -> tuple[float | None, int]:
    """Share of (probe, OTHER subject's ref) pairs at or above tau: subjectFar on subject photos,
    floorFar on generated outputs. Returns (rate, number of pairs)."""
    hits = n = 0
    for subj, embs in probes.items():
        for e in embs:
            for other, ref in refs.items():
                if other == subj:
                    continue
                n += 1
                hits += int(cos(e, ref) >= tau)
    return (None if n == 0 else hits / n), n
