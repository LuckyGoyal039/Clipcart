"""Output scoring: holdout ArcFace, SFace, CLIP and pose copy. Each image is decoded once and the
face detector runs once.

  arcface   core scoring.score_image(rgb, [subject.arcface_ref], faces, detected=...) - the holdout
            centroid, never the conditioning reference (that one is run_job's scores.arcface, kept
            only as `arcface_ref_score`, a copy diagnostic)
  sface     OpenCV Zoo SFace (onnxruntime, CPU) on insightface norm_crop(kps, 112), against the
            SFace mean of the holdouts. Another architecture, loss and training set than both
            ArcFace nets (w600k_r50 scores, glintr100 conditions InstantID).
  clip      100 * max(0, cos(image, text(scene))) with openai/clip-vit-base-patch32 on CPU; the
            scene only, never the subject descriptor
  pose      keypoints of the output's face vs the reference keypoints mapped onto the canvas
            exactly as InstantID received them, plus the head angles
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Protocol

import numpy as np

from clipcart_bench.metrics import cos, identity_pass, pose_copy
from clipcart_core.face import FaceAnalyzer, l2_normalize
from clipcart_core.geometry import map_kps_to_canvas
from clipcart_core.images import decode_rgb
from clipcart_core.job import PreparedReference, prepare_reference
from clipcart_core.photo_analysis import face_pose
from clipcart_core.scoring import primary_face, score_image

SFACE_FILE: Final[str] = "sface/face_recognition_sface_2021dec.onnx"
CLIP_DIR: Final[str] = "clip-vit-base-patch32"


class SFaceEmbedder(Protocol):
    def __call__(self, rgb: np.ndarray, kps: np.ndarray) -> np.ndarray: ...


class ClipModel(Protocol):
    def image_embed(self, rgb: np.ndarray) -> np.ndarray: ...

    def text_embed(self, text: str) -> np.ndarray: ...


# --------------------------------------------------------------------------- real models (lazy)
class OnnxSFace:
    """SFace on CPU onnxruntime (already locked as an insightface dependency; no new package)."""

    def __init__(self, model_path: Path) -> None:
        import onnxruntime as ort  # lazy

        so = ort.SessionOptions()
        so.log_severity_level = 3
        self.session = ort.InferenceSession(str(model_path), sess_options=so, providers=["CPUExecutionProvider"])
        self.input = self.session.get_inputs()[0].name

    def __call__(self, rgb: np.ndarray, kps: np.ndarray) -> np.ndarray:
        from insightface.utils import face_align  # lazy

        crop = face_align.norm_crop(np.ascontiguousarray(rgb), np.asarray(kps, dtype=np.float32), 112)  # RGB 0-255
        # OpenCV's FaceRecognizerSF: blobFromImage(bgr_crop, 1, (112,112), 0, swapRB=true) -> the net
        # sees RGB, 0-255, no mean or scale, NCHW. Our crop is already RGB. The alignment template
        # (OpenCV alignCrop) is the same 5-point 112x112 template as insightface's arcface_dst.
        x = crop.astype(np.float32).transpose(2, 0, 1)[None]
        out = self.session.run(None, {self.input: x})[0].reshape(-1)
        return l2_normalize(out)


class HfClip:
    """openai/clip-vit-base-patch32 through transformers, CPU fp32, text truncated at 77 tokens."""

    def __init__(self, model_dir: Path) -> None:
        import torch  # lazy
        from transformers import CLIPModel, CLIPProcessor  # lazy

        self.torch = torch
        self.model = CLIPModel.from_pretrained(str(model_dir), local_files_only=True).eval()
        self.proc = CLIPProcessor.from_pretrained(str(model_dir), local_files_only=True)
        self._text: dict[str, np.ndarray] = {}

    def image_embed(self, rgb: np.ndarray) -> np.ndarray:
        with self.torch.no_grad():
            inp = self.proc(images=rgb, return_tensors="pt")
            v = self.model.get_image_features(**inp)
        return l2_normalize(np.asarray(getattr(v, "pooler_output", v)).reshape(-1))

    def text_embed(self, text: str) -> np.ndarray:
        if text not in self._text:
            with self.torch.no_grad():
                inp = self.proc(text=[text], return_tensors="pt", padding=True, truncation=True, max_length=77)
                v = self.model.get_text_features(**inp)
            self._text[text] = l2_normalize(np.asarray(getattr(v, "pooler_output", v)).reshape(-1))
        return self._text[text]


# --------------------------------------------------------------------------- subject view
@dataclass
class ScoringTarget:
    """What scoring needs from one subject."""

    code: str
    arcface_ref: np.ndarray = field(repr=False)
    sface_ref: np.ndarray | None = field(repr=False, default=None)
    reference_bytes: bytes = field(repr=False, default=b"")
    _prepared: PreparedReference | None = field(repr=False, default=None)

    def prepared(self, faces: FaceAnalyzer) -> PreparedReference:
        if self._prepared is None:
            self._prepared = prepare_reference(self.reference_bytes, faces)
        return self._prepared


def clip_score(img_emb: np.ndarray, txt_emb: np.ndarray) -> float:
    return round(100.0 * max(0.0, cos(img_emb, txt_emb)), 4)


class OutputScorer:
    def __init__(
        self,
        faces: FaceAnalyzer,
        tau: float,
        *,
        sface: SFaceEmbedder | None = None,
        tau_sface: float | None = None,
        clip: ClipModel | None = None,
    ) -> None:
        self.faces = faces
        self.tau = tau
        self.sface = sface
        self.tau_sface = tau_sface
        self.clip = clip

    def score(
        self,
        webp: bytes,
        target: ScoringTarget,
        others: Mapping[str, np.ndarray],
        scene: str,
    ) -> dict[str, Any]:
        rgb = decode_rgb(webp)
        h, w = rgb.shape[:2]
        found = self.faces.detect(rgb)  # once
        sc = score_image(rgb, [target.arcface_ref], self.faces, detected=found)
        out: dict[str, Any] = {
            "faceDetected": sc.face_detected,
            "arcface": sc.arcface,
            "identityPass": identity_pass(sc.face_detected, sc.arcface, self.tau),
            "sface": None,
            "sfacePass": False,
            "clip": None,
            "clipEmb": None,
            "facePose": None,
            "kpsDist": None,
            "poseCopy": None,
            "otherScores": {},
            "outputFaceCount": sc.face_count,
        }
        face = primary_face(found)
        if face is not None:
            emb = self.faces.score_embedding_norm(rgb, face)
            out["otherScores"] = {c: round(cos(emb, r), 6) for c, r in others.items() if c != target.code}
            pose_out = face_pose(face.kps)
            prep = target.prepared(self.faces)
            ref_canvas = map_kps_to_canvas(prep.face.kps, prep.image.size, (w, h))
            d, copied = pose_copy(face.kps, ref_canvas, pose_out, face_pose(prep.face.kps), (w, h))
            out.update(facePose=pose_out, kpsDist=round(d, 5), poseCopy=copied)
            if self.sface is not None and target.sface_ref is not None:
                s = cos(self.sface(rgb, face.kps), target.sface_ref)
                out["sface"] = round(s, 6)
                out["sfacePass"] = bool(self.tau_sface is not None and s >= self.tau_sface)
        if self.clip is not None:
            ie = self.clip.image_embed(rgb)
            out["clip"] = clip_score(ie, self.clip.text_embed(scene))
            out["clipEmb"] = ie
        return out
