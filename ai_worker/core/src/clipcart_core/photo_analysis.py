"""M2 photo analysis, one photo at a time: decode, find the face, reject bad photos, keep the facts.

`analyze_photo(data, faces)` never raises for a bad photo: a photo that cannot be used becomes a
`PhotoFacts` with `quality_reject` set. Checks run in order and the first failure wins:

  1. unreadable      load_reference (the generator's own decode) refuses the bytes
     too_small       ...because the image is under images.MIN_SIDE (256) px on its short side
  2. no_face         the detector finds nothing (or only a face under MIN_REF_DET_SCORE)
  3. multiple_faces  2+ faces whose area is >= 25 % of the largest face (small background faces are ignored)
  4. face_too_small  largest face short side < MIN_REF_FACE_SIDE in the working image
  5. too_blurry      sharpness < BLUR_MIN

Invariant A5: every photo this module lets through is usable by `job.prepare_reference` (same
decode, same det-score and face-size limits, imported from job.py), so an "accepted" photo can
never fail a generation with NO_FACE_IN_REFERENCE.

Set-level decisions (duplicates, identity consistency, roles, final quality) live in photo_set.py.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass, field
from typing import Any, Final

import numpy as np
from PIL import Image

from clipcart_core.errors import JobError
from clipcart_core.face import Face, FaceAnalyzer, sort_faces
from clipcart_core.images import load_reference
from clipcart_core.job import MIN_REF_DET_SCORE, MIN_REF_FACE_SIDE

ANALYZER_VERSION: Final[str] = "a1"

REJECT_REASONS: Final[tuple[str, ...]] = (
    "no_face",
    "multiple_faces",
    "face_too_small",
    "too_blurry",
    "duplicate",
    "different_person",
    "unreadable",
    "too_small",
)
QUALITY_REJECTS: Final[frozenset[str]] = frozenset(
    {"unreadable", "too_small", "no_face", "multiple_faces", "face_too_small", "too_blurry"}
)

# A second face counts only when its box is at least this fraction of the largest face's box.
MULTI_FACE_AREA_FRAC: Final[float] = 0.25
# Sharpness: variance of the 4-neighbour Laplacian of the face luminance at a fixed 112x112 size
# (the ArcFace input size), so it measures blur relative to the face, not to the file, and
# normalized to a luminance std of 50 so it does not depend on brightness or contrast.
# Calibrated in test_photo_analysis_localmodels.py on fixtures A/B (real CPU models), measured:
#   A 86, A darker 0.5x 90, A contrast 0.5x 85, A GaussianBlur r=1.5 36, r=2 25, r=2.5 17
#   B 301, B blur r=2.5 97, r=4 45  (B's face is 1.6x larger, so the same radius blurs it less)
BLUR_MIN: Final[float] = 30.0
BLUR_EXPAND: Final[float] = 0.15
BLUR_SIZE: Final[int] = 112
BLUR_REF_STD: Final[float] = 50.0
BLUR_MIN_STD: Final[float] = 10.0


@dataclass(frozen=True)
class PhotoFacts:
    """Everything one analysis learns about a photo. Pure data; the worker stores it."""

    sha256: str
    width: int | None = None  # original size after EXIF transpose
    height: int | None = None
    face_count: int = 0
    face_bbox: dict[str, float] | None = None  # {x,y,w,h} in original-image pixels
    face_pose: dict[str, float] | None = None  # {yaw,pitch,roll} degrees, rough, never used to reject
    det_score: float | None = None
    face_short_side: float | None = None  # working-image pixels (what prepare_reference checks)
    sharpness: float | None = None
    embedding: np.ndarray | None = field(default=None, repr=False, compare=False)  # w600k_r50, L2-normalized
    quality_reject: str | None = None
    prelim_quality: float | None = None  # quality without the consistency term (photo_set adds it)
    rgb: np.ndarray | None = field(default=None, repr=False, compare=False)  # working image, for the thumbnail

    def analysis_json(self) -> dict[str, Any]:
        """The `character_photos.analysis` jsonb facts (no embedding, no pixels)."""
        return {
            "v": ANALYZER_VERSION,
            "detScore": _r(self.det_score, 4),
            "faceShortSide": _r(self.face_short_side, 1),
            "sharpness": _r(self.sharpness, 1),
            "qualityReject": self.quality_reject,
        }


def _r(v: float | None, nd: int) -> float | None:
    return None if v is None else round(float(v), nd)


# ------------------------------------------------------------------------- measures
def sharpness(rgb: np.ndarray, bbox: np.ndarray) -> float:
    """Variance of the 4-neighbour Laplacian on the luminance of the face box (expanded 15 %,
    clipped to the image) resized to 112x112 with bilinear. Pure numpy slicing, no cv2."""
    h, w = rgb.shape[:2]
    x1, y1, x2, y2 = (float(v) for v in np.asarray(bbox, dtype=np.float64)[:4])
    bw, bh = max(1.0, x2 - x1), max(1.0, y2 - y1)
    ex, ey = BLUR_EXPAND * bw, BLUR_EXPAND * bh
    left = int(max(0, math.floor(x1 - ex)))
    top = int(max(0, math.floor(y1 - ey)))
    right = int(min(w, math.ceil(x2 + ex)))
    bottom = int(min(h, math.ceil(y2 + ey)))
    if right - left < 2 or bottom - top < 2:
        return 0.0
    crop = Image.fromarray(np.ascontiguousarray(rgb[top:bottom, left:right])).convert("L")
    g = np.asarray(crop.resize((BLUR_SIZE, BLUR_SIZE), Image.Resampling.BILINEAR), dtype=np.float64)
    lap = 4.0 * g[1:-1, 1:-1] - g[:-2, 1:-1] - g[2:, 1:-1] - g[1:-1, :-2] - g[1:-1, 2:]
    # Contrast-normalized: the raw variance scales with contrast squared (a 0.5x darker photo of
    # the same sharp face measured 4x lower), so rescale to a reference luminance std. A floor on
    # the std keeps a near-flat crop from being amplified into "sharp" noise.
    gain = (BLUR_REF_STD / max(float(g.std()), BLUR_MIN_STD)) ** 2
    return float(lap.var() * gain)


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def face_pose(kps: np.ndarray) -> dict[str, float]:
    """Rough head pose in degrees from the 5 SCRFD keypoints (left eye, right eye, nose, mouth left,
    mouth right, image coordinates). Documented as rough: it only ranks photos, never rejects.

    roll  = angle of the eye line (positive when the right eye is lower)
    yaw   = asin((nose.x - eyeMid.x) / (eyeDist / 2)) after de-rolling (positive: nose to the image right)
    pitch = (t - 0.55) * 90, t = nose position between the eye line (0) and the mouth line (1)
    """
    k = np.asarray(kps, dtype=np.float64).reshape(5, 2)
    if not np.isfinite(k).all():
        raise ValueError("kps must be finite")
    le, re_, nose, ml, mr = k
    d = re_ - le
    eye_dist = float(np.hypot(d[0], d[1]))
    if eye_dist < 1e-6:
        return {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}
    roll = math.atan2(d[1], d[0])
    c, s = math.cos(-roll), math.sin(-roll)
    rot = np.array([[c, -s], [s, c]])
    mid = (le + re_) / 2.0
    pts = (k - mid) @ rot.T  # de-rolled, eye midpoint at the origin
    nose_r = pts[2]
    mouth_mid = (pts[3] + pts[4]) / 2.0
    yaw = math.degrees(math.asin(_clamp(nose_r[0] / (eye_dist / 2.0), -1.0, 1.0)))
    span = float(mouth_mid[1])
    t = float(nose_r[1]) / span if abs(span) > 1e-6 else 0.55
    pitch = _clamp((t - 0.55) * 90.0, -90.0, 90.0)
    return {"yaw": round(yaw, 1), "pitch": round(pitch, 1), "roll": round(math.degrees(roll), 1)}


def frontal_term(pose: dict[str, float] | None) -> float:
    if not pose:
        return 0.5
    return _clamp(1.0 - (abs(pose["yaw"]) + 0.5 * abs(pose["pitch"]) + 0.5 * abs(pose["roll"])) / 60.0, 0.0, 1.0)


def quality_terms(
    *, pose: dict[str, float] | None, sharp: float | None, side: float | None, det: float | None
) -> dict[str, float]:
    """The per-photo quality terms, each clamped to [0, 1]."""
    return {
        "frontal": frontal_term(pose),
        "sharp": _clamp((sharp or 0.0) / (4.0 * BLUR_MIN), 0.0, 1.0),
        "size": _clamp(((side or 0.0) - MIN_REF_FACE_SIDE) / 192.0, 0.0, 1.0),
        "det": _clamp(((det or 0.0) - 0.5) / 0.4, 0.0, 1.0),
    }


# Weights of the final quality (sum 1.0); consistency is added at set level (photo_set.py).
Q_WEIGHTS: Final[dict[str, float]] = {"frontal": 0.30, "sharp": 0.25, "size": 0.20, "det": 0.10, "consistency": 0.15}


def prelim_quality(terms: dict[str, float]) -> float:
    """Quality without the consistency term, rescaled to 0..1."""
    w = {k: v for k, v in Q_WEIGHTS.items() if k != "consistency"}
    return round(sum(w[k] * terms[k] for k in w) / sum(w.values()), 4)


def _bbox_dict(face: Face, scale: float) -> dict[str, float]:
    x1, y1, x2, y2 = (float(v) / scale for v in np.asarray(face.bbox, dtype=np.float64)[:4])
    return {"x": round(x1, 1), "y": round(y1, 1), "w": round(x2 - x1, 1), "h": round(y2 - y1, 1)}


def _load_reject(e: JobError) -> str:
    """Why the loader refused the file: `too_small` for a readable image under images.MIN_SIDE px on its short side
    (the person can fix that with a bigger photo), `unreadable` for everything else."""
    return "too_small" if e.details.get("tooSmall") is True else "unreadable"


# ---------------------------------------------------------------------------- entry
def analyze_photo(data: bytes, faces: FaceAnalyzer, *, keep_rgb: bool = False) -> PhotoFacts:
    """Analyse one uploaded photo. Never raises for a bad photo (it becomes a quality reject).

    `keep_rgb` keeps the decoded working image on the result (the worker makes the thumbnail from it,
    so the thumbnail is EXIF-rotated exactly like the analysed pixels).
    """
    raw = bytes(data) if isinstance(data, (bytes, bytearray)) else b""
    sha = hashlib.sha256(raw).hexdigest()
    try:
        ref = load_reference(raw)
    except JobError as e:
        return PhotoFacts(sha256=sha, quality_reject=_load_reject(e))
    rgb_keep = ref.rgb if keep_rgb else None
    base: dict[str, Any] = {"sha256": ref.sha256, "width": ref.orig_size[0], "height": ref.orig_size[1], "rgb": rgb_keep}

    found = sort_faces(list(faces.detect(ref.rgb)))
    if not found:
        return PhotoFacts(**base, face_count=0, quality_reject="no_face")
    face = found[0]
    facts: dict[str, Any] = {
        **base,
        "face_count": len(found),
        "face_bbox": _bbox_dict(face, ref.scale),
        "face_pose": face_pose(face.kps),
        "det_score": float(face.det_score),
        "face_short_side": float(face.short_side),
    }
    if face.det_score < MIN_REF_DET_SCORE:
        return PhotoFacts(**facts, quality_reject="no_face")
    big = [f for f in found if f.area >= MULTI_FACE_AREA_FRAC * face.area]
    if len(big) >= 2:
        return PhotoFacts(**facts, quality_reject="multiple_faces")
    if face.short_side < MIN_REF_FACE_SIDE:
        return PhotoFacts(**facts, quality_reject="face_too_small")
    sharp = sharpness(ref.rgb, face.bbox)
    facts["sharpness"] = sharp
    if sharp < BLUR_MIN:
        return PhotoFacts(**facts, quality_reject="too_blurry")
    emb = np.asarray(faces.score_embedding_norm(ref.rgb, face), dtype=np.float32).reshape(-1)
    n = float(np.linalg.norm(emb))
    if emb.size != 512 or not np.isfinite(emb).all() or abs(n - 1.0) > 1e-3:
        raise ValueError(f"score embedding must be a normalized float[512] (size {emb.size}, norm {n:.4f})")
    terms = quality_terms(pose=facts["face_pose"], sharp=sharp, side=face.short_side, det=face.det_score)
    return PhotoFacts(**facts, embedding=emb, prelim_quality=prelim_quality(terms))
