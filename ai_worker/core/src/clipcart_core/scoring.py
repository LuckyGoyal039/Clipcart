"""Identity scoring on the decoded output image (C7 output) with normalized embeddings (C8)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final

import numpy as np

from clipcart_core.face import Face, FaceAnalyzer, sort_faces
from clipcart_core.geometry import bbox_to_list

NORM_TOLERANCE: Final[float] = 1e-3


def _unit(v: np.ndarray, name: str) -> np.ndarray:
    a = np.asarray(v, dtype=np.float64).reshape(-1)
    if a.size == 0 or not np.isfinite(a).all():
        raise ValueError(f"{name} must be a finite, non-empty vector")
    n = float(np.linalg.norm(a))
    if abs(n - 1.0) > NORM_TOLERANCE:
        # C8: cosine is only ever computed on L2-normalized embeddings. A raw embedding here is a bug.
        raise ValueError(f"{name} must be L2-normalized (norm {n:.4f})")
    return a


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    """Cosine of two L2-normalized vectors, clamped to [-1, 1]."""
    ua, ub = _unit(a, "a"), _unit(b, "b")
    if ua.shape != ub.shape:
        raise ValueError(f"shape mismatch {ua.shape} vs {ub.shape}")
    return float(min(1.0, max(-1.0, float(np.dot(ua, ub)))))


def primary_face(faces: Sequence[Face]) -> Face | None:
    """The largest face by bbox area (as InstantID does), or None."""
    ordered = sort_faces(list(faces))
    return ordered[0] if ordered else None


@dataclass(frozen=True)
class ScoreResult:
    face_detected: bool
    arcface: float | None  # None when no face (never 0)
    face_count: int
    det_score: float | None
    bbox: list[float] | None

    def face_info(self) -> dict[str, object]:
        return {"faceCount": self.face_count, "detScore": self.det_score, "bbox": self.bbox}


def score_image(
    rgb: np.ndarray,
    reference_embeddings: Sequence[np.ndarray],
    faces: FaceAnalyzer,
    *,
    detected: Sequence[Face] | None = None,
) -> ScoreResult:
    """Score the largest face in `rgb` against one or more normalized reference embeddings (mean cosine).

    `detected` lets the caller pass faces it already found in `rgb` (so detection runs once).
    """
    if len(reference_embeddings) == 0:
        raise ValueError("need at least one reference embedding")
    found = list(detected) if detected is not None else faces.detect(rgb)
    face = primary_face(found)
    if face is None:
        return ScoreResult(face_detected=False, arcface=None, face_count=0, det_score=None, bbox=None)
    emb = faces.score_embedding_norm(rgb, face)
    sims = [cosine(emb, ref) for ref in reference_embeddings]
    score = float(min(1.0, max(-1.0, sum(sims) / len(sims))))
    return ScoreResult(
        face_detected=True,
        arcface=round(score, 6),
        face_count=len(found),
        det_score=round(float(face.det_score), 6),
        bbox=bbox_to_list(face.bbox),
    )
