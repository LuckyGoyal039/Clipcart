"""Geometry helpers. C4: map reference keypoints onto the exact WxH generation canvas.

The pipeline resizes the control image to WxH, so drawing kps on a reference-sized canvas would
stretch the face whenever aspect ratios differ. Instead the reference frame is contain-fitted
(uniform scale s = min(W/w, H/h)) and centred inside WxH; no keypoint can leave the canvas.
"""

from __future__ import annotations

import numpy as np


def contain_fit(src_wh: tuple[int, int], dst_wh: tuple[int, int]) -> tuple[float, float, float]:
    """Return (scale, offset_x, offset_y) placing a src_wh frame centred inside dst_wh."""
    w, h = src_wh
    W, H = dst_wh
    if w <= 0 or h <= 0 or W <= 0 or H <= 0:
        raise ValueError(f"sizes must be positive, got src={src_wh} dst={dst_wh}")
    s = min(W / w, H / h)
    return s, (W - w * s) / 2.0, (H - h * s) / 2.0


def map_kps_to_canvas(kps: np.ndarray, src_wh: tuple[int, int], dst_wh: tuple[int, int]) -> np.ndarray:
    """C4: (N,2) pixel keypoints in a src_wh image -> (N,2) float32 keypoints in the dst_wh canvas."""
    k = np.asarray(kps, dtype=np.float64)
    if k.ndim != 2 or k.shape[1] != 2:
        raise ValueError(f"kps must be (N,2), got {k.shape}")
    if not np.isfinite(k).all():
        raise ValueError("kps must be finite")
    s, ox, oy = contain_fit(src_wh, dst_wh)
    out = np.empty_like(k)
    out[:, 0] = k[:, 0] * s + ox
    out[:, 1] = k[:, 1] * s + oy
    # Keypoints exactly on the far edge stay inside the last pixel.
    W, H = dst_wh
    out[:, 0] = np.clip(out[:, 0], 0.0, W - 1e-3)
    out[:, 1] = np.clip(out[:, 1], 0.0, H - 1e-3)
    return out.astype(np.float32)


def bbox_area(bbox: np.ndarray) -> float:
    x1, y1, x2, y2 = (float(v) for v in np.asarray(bbox, dtype=np.float64)[:4])
    return max(0.0, x2 - x1) * max(0.0, y2 - y1)


def bbox_short_side(bbox: np.ndarray) -> float:
    x1, y1, x2, y2 = (float(v) for v in np.asarray(bbox, dtype=np.float64)[:4])
    return min(max(0.0, x2 - x1), max(0.0, y2 - y1))


def bbox_to_list(bbox: np.ndarray, ndigits: int = 1) -> list[float]:
    return [round(float(v), ndigits) for v in np.asarray(bbox, dtype=np.float64)[:4]]
