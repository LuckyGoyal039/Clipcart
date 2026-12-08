"""M2 photo-set decisions: one character's whole photo set, decided again from stored facts.

`decide(character_id, photos)` is pure and order-independent (it sorts its input by
(created_at, id) first). It turns the per-photo facts from photo_analysis.py into the verdict:

  1. quality rejects keep their reason
  2. duplicate         same sha256, or embedding cosine >= DUP_COS to an OLDER kept candidate
  3. different_person  identity consistency: the anchor is the photo with the most neighbours
                       (cos >= T_PAIR); its core (anchor + neighbours) gives a centroid; core
                       members and photos with cos(centroid) >= T_CENTROID are accepted
  4. final quality     0.30 frontal + 0.25 sharp + 0.20 size + 0.10 det + 0.15 consistency
  5. roles             sticky, deterministic holdouts: min(5, n_accepted // 4)
  6. arcface_ref       normalized mean of the holdout embeddings (or of all accepted ones)
  7. reference photo   accepted, not holdout, best quality, then oldest (rule A7)

Thresholds are lenient on purpose: rejecting the real person is worse than keeping a doubtful
photo. Changing them bumps photo_analysis.ANALYZER_VERSION so every set is decided again.
"""

from __future__ import annotations

import hashlib
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final

import numpy as np

from clipcart_core.photo_analysis import QUALITY_REJECTS, Q_WEIGHTS, quality_terms

T_PAIR: Final[float] = 0.30
T_CENTROID: Final[float] = 0.28
DUP_COS: Final[float] = 0.97
MAX_HOLDOUT: Final[int] = 5
HOLDOUT_EVERY: Final[int] = 4  # one holdout per 4 accepted photos, so train is always >= 75 %
CONSISTENCY_TOP: Final[float] = 0.8
QUALITY_DIGITS: Final[int] = 4  # rounded so Python and the DB `real` column order photos the same way


@dataclass(frozen=True)
class PhotoIn:
    """Stored facts of one photo (status pending_upload is never passed in)."""

    id: str
    created_at: datetime
    sha256: str | None = None
    embedding: np.ndarray | None = field(default=None, repr=False, compare=False)
    quality_reject: str | None = None
    role: str = "unassigned"  # current role (holdouts are sticky)
    det_score: float | None = None
    face_short_side: float | None = None
    sharpness: float | None = None
    face_pose: dict[str, float] | None = None


@dataclass(frozen=True)
class PhotoOut:
    id: str
    status: str  # accepted | rejected
    reject_reason: str | None
    role: str  # train | holdout | unassigned
    quality: float | None
    consistency: float | None


@dataclass(frozen=True)
class SetDecision:
    photos: dict[str, PhotoOut]
    arcface_ref: np.ndarray | None = field(repr=False, compare=False)
    reference_photo_id: str | None

    @property
    def accepted(self) -> list[str]:
        return [p.id for p in self.photos.values() if p.status == "accepted"]

    def summary(self) -> dict[str, Any]:
        reasons = Counter(p.reject_reason for p in self.photos.values() if p.status == "rejected")
        return {
            "accepted": sum(1 for p in self.photos.values() if p.status == "accepted"),
            "rejected": sum(1 for p in self.photos.values() if p.status == "rejected"),
            "byReason": dict(sorted(reasons.items())),
            "holdout": sum(1 for p in self.photos.values() if p.role == "holdout"),
            "referencePhotoId": self.reference_photo_id,
        }


def holdout_target(n_accepted: int) -> int:
    return min(MAX_HOLDOUT, max(0, int(n_accepted)) // HOLDOUT_EVERY)


def holdout_hash(character_id: str, photo_id: str) -> str:
    return hashlib.sha256(f"{character_id}:{photo_id}".encode()).hexdigest()


def _unit(v: np.ndarray) -> np.ndarray:
    a = np.asarray(v, dtype=np.float64).reshape(-1)
    n = float(np.linalg.norm(a))
    if not np.isfinite(a).all() or n <= 1e-12:
        raise ValueError("embedding must be finite and non-zero")
    return a / n


def _order_key(p: PhotoIn) -> tuple[datetime, str]:
    return (p.created_at, str(p.id))


def decide(character_id: str, photos: Sequence[PhotoIn]) -> SetDecision:
    ordered = sorted(photos, key=_order_key)
    if len({p.id for p in ordered}) != len(ordered):
        raise ValueError("duplicate photo ids")
    out: dict[str, PhotoOut] = {}

    def reject(p: PhotoIn, reason: str, consistency: float | None = None, quality: float | None = None) -> None:
        out[p.id] = PhotoOut(p.id, "rejected", reason, "unassigned", quality, consistency)

    # 1. quality rejects (and photos without a usable embedding, which can only be unreadable data)
    cands: list[PhotoIn] = []
    for p in ordered:
        if p.quality_reject is not None:
            reject(p, p.quality_reject if p.quality_reject in QUALITY_REJECTS else "unreadable")
        elif p.embedding is None:
            reject(p, "unreadable")
        else:
            cands.append(p)
    embs = {p.id: _unit(p.embedding) for p in cands}  # type: ignore[arg-type]

    # 2. duplicates: the older photo stays
    kept: list[PhotoIn] = []
    for p in cands:
        dup = any(
            (p.sha256 is not None and p.sha256 == k.sha256) or float(embs[p.id] @ embs[k.id]) >= DUP_COS for k in kept
        )
        if dup:
            reject(p, "duplicate")
        else:
            kept.append(p)

    # 3. identity consistency
    accepted: list[PhotoIn] = []
    cons: dict[str, float] = {}
    if kept:
        m = np.stack([embs[p.id] for p in kept])
        cos = np.clip(m @ m.T, -1.0, 1.0)
        n = len(kept)
        neigh = [[j for j in range(n) if j != i and cos[i, j] >= T_PAIR] for i in range(n)]
        if n == 1 or max(len(x) for x in neigh) == 0:
            anchor = 0  # no matching pairs at all: the oldest photo wins
        else:
            means = [float((cos[i].sum() - cos[i, i]) / (n - 1)) for i in range(n)]
            # most neighbours, then higher mean cosine, then oldest (index order = age order)
            anchor = min(range(n), key=lambda i: (-len(neigh[i]), -round(means[i], 9), i))
        core = {anchor, *neigh[anchor]}
        centroid = _unit(np.mean(m[sorted(core)], axis=0))
        for i, p in enumerate(kept):
            c = float(np.clip(embs[p.id] @ centroid, -1.0, 1.0))
            cons[p.id] = c
            if i in core or c >= T_CENTROID:
                accepted.append(p)
            else:
                reject(p, "different_person", consistency=round(c, 4), quality=_quality(p, c))

    # 4. final quality
    quality = {p.id: _quality(p, cons[p.id]) for p in accepted}

    # 5. roles: sticky, deterministic holdouts
    target = holdout_target(len(accepted))
    by_hash = sorted(accepted, key=lambda p: holdout_hash(character_id, p.id))
    # existing holdouts are kept (in hash order, up to the target), then new ones fill in by hash
    hold_ids = {p.id for p in [p for p in by_hash if p.role == "holdout"][:target]}
    for p in by_hash:
        if len(hold_ids) >= target:
            break
        hold_ids.add(p.id)
    for p in accepted:
        out[p.id] = PhotoOut(p.id, "accepted", None, "holdout" if p.id in hold_ids else "train", quality[p.id],
                             round(cons[p.id], 4))

    # 6. arcface_ref
    ref_src = [embs[p.id] for p in accepted if p.id in hold_ids] or [embs[p.id] for p in accepted]
    arcface_ref = None
    if ref_src:
        arcface_ref = _unit(np.mean(np.stack(ref_src), axis=0)).astype(np.float32)
        assert abs(float(np.linalg.norm(arcface_ref.astype(np.float64))) - 1.0) < 1e-5

    # 7. reference photo (A7): status accepted, role <> holdout, quality DESC NULLS LAST, created_at, id
    train = [p for p in accepted if p.id not in hold_ids]
    ref_id = min(train, key=lambda p: (-quality[p.id], p.created_at, str(p.id))).id if train else None

    return SetDecision(photos={p.id: out[p.id] for p in ordered}, arcface_ref=arcface_ref, reference_photo_id=ref_id)


def _quality(p: PhotoIn, consistency: float) -> float:
    terms = quality_terms(pose=p.face_pose, sharp=p.sharpness, side=p.face_short_side, det=p.det_score)
    terms["consistency"] = max(0.0, min(1.0, (consistency - T_CENTROID) / (CONSISTENCY_TOP - T_CENTROID)))
    return round(sum(Q_WEIGHTS[k] * terms[k] for k in Q_WEIGHTS), QUALITY_DIGITS)
