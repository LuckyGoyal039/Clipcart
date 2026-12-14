"""Face analysis (insightface 2.1 on CPU onnxruntime). Conversion points C3 and C8.

C3: `_to_bgr` is the ONLY RGB->BGR conversion in clipcart_core. insightface's SCRFD and ArcFace
    both call blobFromImage(..., swapRB=True), so they expect BGR input.
C8: InstantID conditioning gets the RAW antelopev2/glintr100 embedding (as the InstantID README
    uses face_info['embedding']); scoring gets the L2-NORMALIZED buffalo_l/w600k_r50 embedding.
    Two different networks, so scoring does not grade InstantID with the model that steered it.

insightface and onnxruntime are imported lazily (only when InsightFaceAnalyzer is built).
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Protocol, runtime_checkable

import numpy as np

from clipcart_core.geometry import bbox_area, bbox_short_side

DET_THRESH: Final[float] = 0.5
DET_INPUT_SIZE: Final[tuple[int, int]] = (640, 640)

# Paths relative to the models dir (same layout locally and on the Volume).
DETECTOR_FILE: Final[str] = "insightface/models/antelopev2/scrfd_10g_bnkps.onnx"
COND_EMBEDDER_FILE: Final[str] = "insightface/models/antelopev2/glintr100.onnx"
SCORE_EMBEDDER_FILE: Final[str] = "insightface/models/buffalo_l/w600k_r50.onnx"
FACE_MODEL_FILES: Final[tuple[str, ...]] = (DETECTOR_FILE, COND_EMBEDDER_FILE, SCORE_EMBEDDER_FILE)


@dataclass(frozen=True)
class Face:
    bbox: np.ndarray  # (4,) float32 x1,y1,x2,y2 in pixels of the analysed image
    kps: np.ndarray  # (5,2) float32 pixels: left eye, right eye, nose, mouth left, mouth right
    det_score: float

    @property
    def area(self) -> float:
        return bbox_area(self.bbox)

    @property
    def short_side(self) -> float:
        return bbox_short_side(self.bbox)


@runtime_checkable
class FaceAnalyzer(Protocol):
    def detect(self, rgb: np.ndarray) -> list[Face]:
        """All faces, sorted by bbox area, largest first."""
        ...

    def cond_embedding_raw(self, rgb: np.ndarray, face: Face) -> np.ndarray:
        """glintr100 RAW float32[512] (not normalized) -> InstantID image_embeds."""
        ...

    def score_embedding_norm(self, rgb: np.ndarray, face: Face) -> np.ndarray:
        """w600k_r50 L2-normalized float32[512] -> cosine scoring."""
        ...


def sort_faces(faces: list[Face]) -> list[Face]:
    # Stable: equal areas keep detector order.
    return sorted(faces, key=lambda f: f.area, reverse=True)


def l2_normalize(v: np.ndarray) -> np.ndarray:
    a = np.asarray(v, dtype=np.float64).reshape(-1)
    if not np.isfinite(a).all():
        raise ValueError("embedding is not finite")
    n = float(np.linalg.norm(a))
    if n <= 1e-12:
        raise ValueError("embedding has zero norm")
    return (a / n).astype(np.float32)


def _check_rgb(rgb: np.ndarray) -> None:
    if not isinstance(rgb, np.ndarray) or rgb.dtype != np.uint8 or rgb.ndim != 3 or rgb.shape[2] != 3:
        raise ValueError("expected an RGB uint8 HxWx3 array")


def _to_bgr(rgb: np.ndarray) -> np.ndarray:
    """C3: the single RGB->BGR conversion, right before insightface."""
    _check_rgb(rgb)
    return np.ascontiguousarray(rgb[..., ::-1])


def face_models_present(models_dir: Path) -> bool:
    return all((Path(models_dir) / rel).is_file() and (Path(models_dir) / rel).stat().st_size > 0 for rel in FACE_MODEL_FILES)


class InsightFaceAnalyzer:
    """SCRFD (antelopev2) detection + two ArcFace recognizers, all on CPU onnxruntime.

    Models load by explicit file path through insightface.model_zoo.get_model; nothing is
    ever downloaded (download=False is the default and is never set).
    """

    def __init__(self, models_dir: Path, threads: int = 2) -> None:
        models_dir = Path(models_dir)
        missing = [rel for rel in FACE_MODEL_FILES if not (models_dir / rel).is_file()]
        if missing:
            raise FileNotFoundError(f"face model files missing under {models_dir}: {missing}")

        import onnxruntime as ort  # lazy
        from insightface import model_zoo  # lazy

        def _opts() -> Any:
            so = ort.SessionOptions()
            so.intra_op_num_threads = int(threads)
            so.inter_op_num_threads = 1
            return so

        providers = ["CPUExecutionProvider"]
        self._det = model_zoo.get_model(str(models_dir / DETECTOR_FILE), providers=providers, sess_options=_opts())
        self._det.prepare(ctx_id=-1, input_size=DET_INPUT_SIZE, det_thresh=DET_THRESH)
        self._cond = model_zoo.get_model(str(models_dir / COND_EMBEDDER_FILE), providers=providers, sess_options=_opts())
        self._cond.prepare(ctx_id=-1)
        self._score = model_zoo.get_model(str(models_dir / SCORE_EMBEDDER_FILE), providers=providers, sess_options=_opts())
        self._score.prepare(ctx_id=-1)

    def preprocessing(self) -> dict[str, tuple[float, float]]:
        """(input_mean, input_std) that insightface picked per recognizer (pinned by a T2 test)."""
        return {
            "glintr100": (float(self._cond.input_mean), float(self._cond.input_std)),
            "w600k_r50": (float(self._score.input_mean), float(self._score.input_std)),
        }

    def detect(self, rgb: np.ndarray) -> list[Face]:
        bgr = _to_bgr(rgb)
        dets, kpss = self._det.detect(bgr, max_num=0, metric="default")
        faces: list[Face] = []
        if dets is None or len(dets) == 0:
            return faces
        if kpss is None:
            raise RuntimeError("detector returned no keypoints (expected SCRFD with kps)")
        for det, kps in zip(dets, kpss, strict=True):
            faces.append(
                Face(
                    bbox=np.asarray(det[:4], dtype=np.float32),
                    kps=np.asarray(kps, dtype=np.float32).reshape(5, 2),
                    det_score=float(det[4]),
                )
            )
        return sort_faces(faces)

    @staticmethod
    def _iface(face: Face) -> Any:
        from insightface.app.common import Face as IFace  # lazy

        return IFace(bbox=np.asarray(face.bbox, dtype=np.float32), kps=np.asarray(face.kps, dtype=np.float32), det_score=face.det_score)

    def cond_embedding_raw(self, rgb: np.ndarray, face: Face) -> np.ndarray:
        bgr = _to_bgr(rgb)
        emb = np.asarray(self._cond.get(bgr, self._iface(face)), dtype=np.float32).reshape(-1)
        if not np.isfinite(emb).all():
            raise ValueError("conditioning embedding is not finite")
        return emb  # RAW: never normalized (C8)

    def score_embedding_norm(self, rgb: np.ndarray, face: Face) -> np.ndarray:
        bgr = _to_bgr(rgb)
        emb = np.asarray(self._score.get(bgr, self._iface(face)), dtype=np.float32).reshape(-1)
        return l2_normalize(emb)  # NORMALIZED (C8)
