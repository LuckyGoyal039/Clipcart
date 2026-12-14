"""Test-only fakes: FakeEngine and FakeFaceAnalyzer (no weights, no GPU, no network).

They implement the real Engine / FaceAnalyzer protocols, so run_job and the CLI are exercised
unchanged. They live only under tests/ and are never importable from clipcart_core/clipcart_worker.

FakeFaceAnalyzer: a near-uniform image has 0 faces; otherwise 1 central face (or a scripted list).
  Embeddings are fixed random projections of a 32x32 grey thumbnail of the face box. The raw
  conditioning embedding is scaled so its norm is >> 1 (like glintr100); the scoring embedding is
  L2-normalized. The raw embedding is registered in a shared FakeWorld so FakeEngine can find the
  reference image it came from (data flows only through the real interfaces).
FakeEngine: contain-fits that reference into WxH and blends it with seeded noise; less noise at
  higher identityStrength. A prompt containing "no people" gives a uniform image (0 faces).
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np
from PIL import Image

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.face import Face, l2_normalize, sort_faces
from clipcart_core.geometry import contain_fit
from clipcart_core.request import GenerationRequest
from clipcart_core.timing import Deadline, SoftDeadline

THUMB = 32
RAW_NORM_TARGET = 25.0
UNIFORM_STD = 2.0


def _proj(seed: int) -> np.ndarray:
    return np.random.default_rng(seed).standard_normal((512, THUMB * THUMB)).astype(np.float64) / THUMB


_P_COND = _proj(101)
_P_SCORE = _proj(202)


def _key(v: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(np.asarray(v, dtype=np.float32)).tobytes()).hexdigest()


@dataclass
class FakeWorld:
    references: dict[str, np.ndarray] = field(default_factory=dict)

    def register(self, emb: np.ndarray, rgb: np.ndarray) -> None:
        self.references[_key(emb)] = rgb.copy()

    def lookup(self, emb: np.ndarray) -> np.ndarray | None:
        return self.references.get(_key(emb))


def central_face(w: int, h: int, det_score: float = 0.9, frac: float = 0.4, cx: float = 0.5, cy: float = 0.5) -> Face:
    side = frac * min(w, h)
    x1, y1 = cx * w - side / 2, cy * h - side / 2
    bbox = np.array([x1, y1, x1 + side, y1 + side], dtype=np.float32)
    rel = np.array([[0.3, 0.4], [0.7, 0.4], [0.5, 0.6], [0.35, 0.8], [0.65, 0.8]], dtype=np.float32)
    kps = np.stack([x1 + rel[:, 0] * side, y1 + rel[:, 1] * side], axis=1).astype(np.float32)
    return Face(bbox=bbox, kps=kps, det_score=float(det_score))


class FakeFaceAnalyzer:
    def __init__(
        self,
        world: FakeWorld | None = None,
        *,
        script: Callable[[np.ndarray, int], Sequence[Face] | None] | None = None,
        det_score: float = 0.9,
    ) -> None:
        self.world = world if world is not None else FakeWorld()
        self.script = script
        self.det_score = det_score
        self.detect_calls = 0
        self.received: list[tuple[str, tuple[int, ...]]] = []
        self.norms: list[tuple[str, float]] = []

    @staticmethod
    def _check(rgb: np.ndarray) -> None:
        if not isinstance(rgb, np.ndarray) or rgb.dtype != np.uint8 or rgb.ndim != 3 or rgb.shape[2] != 3:
            raise ValueError("FakeFaceAnalyzer expects RGB uint8 HxWx3")

    def detect(self, rgb: np.ndarray) -> list[Face]:
        self._check(rgb)
        self.received.append(("detect", rgb.shape))
        idx = self.detect_calls
        self.detect_calls += 1
        if self.script is not None:
            scripted = self.script(rgb, idx)
            if scripted is not None:
                return sort_faces(list(scripted))
        if float(rgb.astype(np.float64).mean(axis=2).std()) < UNIFORM_STD:
            return []
        h, w = rgb.shape[:2]
        return [central_face(w, h, self.det_score)]

    @staticmethod
    def _thumb(rgb: np.ndarray, face: Face) -> np.ndarray:
        h, w = rgb.shape[:2]
        x1, y1, x2, y2 = (float(v) for v in face.bbox)
        box = (max(0, int(x1)), max(0, int(y1)), min(w, max(int(x1) + 1, int(np.ceil(x2)))), min(h, max(int(y1) + 1, int(np.ceil(y2)))))
        crop = Image.fromarray(rgb).crop(box).convert("L").resize((THUMB, THUMB), Image.Resampling.BILINEAR)
        t = np.asarray(crop, dtype=np.float64).reshape(-1)
        t = t - t.mean()
        sd = t.std()
        return t / sd if sd > 1e-6 else t

    def cond_embedding_raw(self, rgb: np.ndarray, face: Face) -> np.ndarray:
        self._check(rgb)
        self.received.append(("cond", rgb.shape))
        v = _P_COND @ self._thumb(rgb, face)
        n = float(np.linalg.norm(v))
        v = v * (RAW_NORM_TARGET / n) if n > 1e-9 else np.full(512, RAW_NORM_TARGET / np.sqrt(512))
        out = v.astype(np.float32)
        self.world.register(out, rgb)
        return out

    def score_embedding_norm(self, rgb: np.ndarray, face: Face) -> np.ndarray:
        self._check(rgb)
        self.received.append(("score", rgb.shape))
        v = _P_SCORE @ self._thumb(rgb, face)
        if float(np.linalg.norm(v)) < 1e-9:
            v = np.ones(512)
        out = l2_normalize(v)
        self.norms.append(("score", float(np.linalg.norm(out))))
        return out


class FakeEngine:
    """Deterministic stand-in for SdxlInstantIdEngine. `fault` scripts a failure inside generate."""

    def __init__(
        self,
        world: FakeWorld | None = None,
        *,
        fault: BaseException | Callable[[], BaseException] | None = None,
        nan: bool = False,
    ) -> None:
        self.world = world if world is not None else FakeWorld()
        self.fault = fault
        self.nan = nan
        self.calls: list[dict[str, Any]] = []

    def prompt_warnings(self, req: GenerationRequest) -> list[str]:
        return ["prompt_truncated_77_tokens"] if len(req.prompt.split()) > 75 else []

    def diagnostics(self) -> dict[str, Any]:
        return {"engine": "fake"}

    def generate(
        self,
        req: GenerationRequest,
        seed: int,
        cond_emb_raw: np.ndarray | None,
        kps_canvas: np.ndarray | None,
        deadline: Deadline,
        on_step: Callable[[int, int], None] | None = None,
        *,
        lora: Any = None,
    ) -> np.ndarray:
        s = req.settings
        width, height = int(s.width), int(s.height)
        # None: a generation with no reference photo (prompt_only only, like the real engine).
        if (cond_emb_raw is None or kps_canvas is None) and req.face_method != "prompt_only":
            raise ValueError(f"{req.face_method} needs cond_emb_raw and kps_canvas")
        emb = np.asarray(cond_emb_raw, dtype=np.float32).reshape(-1) if cond_emb_raw is not None else None
        self.calls.append(
            {"seed": seed, "embNorm": float(np.linalg.norm(emb)) if emb is not None else None,
             "kps": np.asarray(kps_canvas).copy() if kps_canvas is not None else None, "size": (width, height),
             "faceMethod": req.face_method, "prompt": req.prompt, "lora": lora}
        )
        for i in range(int(s.steps)):
            if on_step is not None:
                on_step(i + 1, int(s.steps))
            try:
                deadline.check()
            except SoftDeadline:
                raise JobError(
                    ErrorCode.TIMEOUT, "soft_deadline", "Generation stopped at the soft deadline.", stage="generate",
                    details={"stepsDone": i + 1, "steps": int(s.steps)},
                ) from None
            if i == 0 and self.fault is not None:
                exc = self.fault() if callable(self.fault) and not isinstance(self.fault, BaseException) else self.fault
                raise exc
        rng = np.random.default_rng(int(seed))
        if "no people" in req.prompt.lower():
            color = rng.uniform(0.2, 0.8, size=3)
            img = np.broadcast_to(color, (height, width, 3)).astype(np.float32).copy()
        else:
            canvas = np.full((height, width, 3), 0.5, dtype=np.float64)
            ref = self.world.lookup(emb) if emb is not None else None
            if ref is not None:
                rh, rw = ref.shape[:2]
                sc, ox, oy = contain_fit((rw, rh), (width, height))
                nw, nh = max(1, round(rw * sc)), max(1, round(rh * sc))
                fitted = np.asarray(Image.fromarray(ref).resize((nw, nh), Image.Resampling.BILINEAR), dtype=np.float64) / 255.0
                x0, y0 = int(round(ox)), int(round(oy))
                canvas[y0 : y0 + nh, x0 : x0 + nw] = fitted[: height - y0, : width - x0]
            noise = rng.uniform(0.0, 1.0, size=(height, width, 3))
            alpha = 0.15 + 0.85 * min(1.0, float(s.identity_strength) / 1.0)
            img = (alpha * canvas + (1.0 - alpha) * noise).astype(np.float32)
        if self.nan:
            img[0, 0, 0] = np.nan
        return img
