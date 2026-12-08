"""Bench test fakes built on core's FakeFaceAnalyzer / FakeEngine (no weights, no GPU).

fake_photo(identity, render, yaw): a 256x256 picture whose central face box carries an IDENTITY
  texture (fixed per identity) mixed with RENDER noise, on a background that is new for every
  render. Same identity -> ArcFace-like cos about 0.8; different identities -> about 0. The head
  yaw is written into a flat 12x12 corner block so it survives WebP, and PoseFaces reads it back
  as keypoints (the nose moves sideways), so face_pose() and the pose gates see a real yaw.
BenchFakeEngine: instantid behaves like core's FakeEngine (copies the reference, so its outputs
  match the identity AND copy the pose); prompt_only draws a generic face of no subject.
shim_run_job: lets the bench call core run_job for prompt_only on a core that only accepts
  instantid (track B not merged yet); with track B merged it calls run_job unchanged.
"""

from __future__ import annotations

import hashlib
import io
import math
from typing import Any

import numpy as np
from PIL import Image

import fakes
from clipcart_core import job as core_job
from clipcart_core import request as core_request
from clipcart_core.face import Face, l2_normalize

SIZE = 256
FACE_FRAC = 0.4
BLOCK = 12


def _identity_texture(identity: int) -> np.ndarray:
    return np.random.default_rng(1_000 + identity).uniform(0, 1, size=(16, 16))


def fake_rgb(identity: int, render: int, *, yaw: float = 0.0, size: int = SIZE, noise: float = 0.45,
             texture: np.ndarray | None = None) -> np.ndarray:
    rng = np.random.default_rng(77_000 + 1_000 * identity + render)
    yy, xx = np.mgrid[0:size, 0:size] / size
    c1, c2 = rng.uniform(0, 255, 3), rng.uniform(0, 255, 3)
    f = rng.uniform(2, 9)
    wave = 0.5 + 0.5 * np.sin(f * xx * 6.28 + rng.uniform(0, 6.28))[..., None]
    bg = c1 * (1 - yy[..., None]) * wave + c2 * yy[..., None] * (1 - wave)
    img = np.clip(bg, 0, 255)
    side = int(FACE_FRAC * size)
    x0 = (size - side) // 2
    tex = _identity_texture(identity) if texture is None else texture
    t = np.asarray(Image.fromarray((tex * 255).astype(np.uint8)).resize((side, side), Image.Resampling.NEAREST),
                   dtype=np.float64) / 255.0
    n = np.asarray(Image.fromarray((rng.uniform(0, 1, (16, 16)) * 255).astype(np.uint8)).resize(
        (side, side), Image.Resampling.NEAREST), dtype=np.float64) / 255.0
    face = (1 - noise) * t + noise * n
    img[x0 : x0 + side, x0 : x0 + side, :] = (40 + 180 * face)[..., None] * np.array([1.0, 0.85, 0.75])
    img[:BLOCK, :BLOCK, :] = [128 + 4 * yaw, 128, 128]
    return np.clip(img, 0, 255).astype(np.uint8)


def to_webp(rgb: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, format="WEBP", quality=95)
    return buf.getvalue()


def fake_photo(identity: int, render: int, *, yaw: float = 0.0, **kw: Any) -> bytes:
    return to_webp(fake_rgb(identity, render, yaw=yaw, **kw))


def read_yaw(rgb: np.ndarray) -> float:
    h, w = rgb.shape[:2]
    b = max(4, int(round(BLOCK * min(h, w) / SIZE)))
    m = max(1, b // 6)
    return (float(np.median(rgb[m : b - m, m : b - m, 0])) - 128.0) / 4.0


class PoseFaces(fakes.FakeFaceAnalyzer):
    """FakeFaceAnalyzer whose central face turns its nose by the yaw written in the corner block."""

    def detect(self, rgb: np.ndarray) -> list[Face]:
        found = super().detect(rgb)
        if not found or self.script is not None:
            return found
        f = found[0]
        yaw = max(-60.0, min(60.0, read_yaw(rgb)))
        k = np.asarray(f.kps, dtype=np.float32).copy()
        half_eye = (k[1, 0] - k[0, 0]) / 2.0
        mid = (k[0, 0] + k[1, 0]) / 2.0
        k[2, 0] = mid + math.sin(math.radians(yaw)) * half_eye
        return [Face(bbox=f.bbox, kps=k, det_score=f.det_score)]


class BenchFakeEngine(fakes.FakeEngine):
    """instantid -> core FakeEngine (reference copied); prompt_only -> a generic face, no subject."""

    def __init__(self, world: fakes.FakeWorld, **kw: Any) -> None:
        super().__init__(world, **kw)
        self.method = "instantid"
        self.methods_seen: list[str] = []

    def generate(self, req, seed, cond_emb_raw, kps_canvas, deadline, on_step=None):
        self.methods_seen.append(self.method)
        if self.method != "prompt_only":
            return super().generate(req, seed, cond_emb_raw, kps_canvas, deadline, on_step)
        s = req.settings
        for i in range(int(s.steps)):
            if on_step is not None:
                on_step(i + 1, int(s.steps))
        small = fake_rgb(900 + int(seed) % 7, int(seed), yaw=25.0)
        rgb = np.asarray(Image.fromarray(small).resize((int(s.width), int(s.height)), Image.Resampling.NEAREST))
        return rgb.astype(np.float32) / 255.0


def native_prompt_only() -> bool:
    return "prompt_only" in getattr(core_request, "FACE_METHODS_AVAILABLE", ("instantid",))


def shim_run_job(engine: BenchFakeEngine):
    """A run_job with core's exact signature. Test-only."""

    def run(raw, reference, **kw):
        method = raw.get("faceMethod", "instantid")
        engine.method = method
        if method == "prompt_only" and not native_prompt_only():
            out = core_job.run_job({**raw, "faceMethod": "instantid"}, reference, **kw)
            if out.get("result"):
                out["result"]["faceMethod"] = "prompt_only"
            return out
        return core_job.run_job(raw, reference, **kw)

    return run


class FakeSFace:
    """(rgb, kps) -> unit 128-d embedding of the face crop with its own projection."""

    _P = np.random.default_rng(303).standard_normal((128, 32 * 32)) / 32

    def __call__(self, rgb: np.ndarray, kps: np.ndarray) -> np.ndarray:
        k = np.asarray(kps, dtype=np.float64)
        cx, cy = k[:, 0].mean(), k[:, 1].mean()
        side = 2.6 * (k[1, 0] - k[0, 0])
        h, w = rgb.shape[:2]
        box = (int(max(0, cx - side / 2)), int(max(0, cy - side / 2)), int(min(w, cx + side / 2)), int(min(h, cy + side / 2)))
        g = np.asarray(Image.fromarray(rgb).crop(box).convert("L").resize((32, 32)), dtype=np.float64).reshape(-1)
        g = g - g.mean()
        return l2_normalize(self._P @ (g / (g.std() + 1e-6)))


class FakeClip:
    """CLIP stand-in: image -> unit vector from a colour thumbnail; text -> hash-seeded vector
    blended with the image space so a matching scene scores higher than a random one."""

    _P = np.random.default_rng(404).standard_normal((64, 8 * 8 * 3)) / 14

    def image_embed(self, rgb: np.ndarray) -> np.ndarray:
        t = np.asarray(Image.fromarray(rgb).resize((8, 8)), dtype=np.float64).reshape(-1) / 255.0
        return l2_normalize(self._P @ (t - 0.5) + 0.05)

    def text_embed(self, text: str) -> np.ndarray:
        seed = int(hashlib.sha256(text.encode()).hexdigest()[:8], 16)
        return l2_normalize(np.random.default_rng(seed).standard_normal(64) + 1.0)


_RUN_CACHE: dict[tuple, dict[str, Any]] = {}


def cached_run_job(engine: BenchFakeEngine):
    """shim_run_job with a session-wide cache of outcomes. The fake engine is deterministic in
    (method, prompt, seed, settings, reference), so a cache hit returns exactly what run_job would;
    the first call of every key still goes through core run_job. Keeps the many resume/guard tests fast."""
    inner = shim_run_job(engine)

    def run(raw, reference, **kw):
        key = (raw.get("faceMethod"), raw.get("prompt"), raw.get("seed"),
               tuple(sorted((raw.get("settings") or {}).items())), hashlib.sha256(reference).hexdigest())
        hit = _RUN_CACHE.get(key)
        if hit is None:
            out = inner(raw, reference, **kw)
            if out.get("status") == "succeeded":
                _RUN_CACHE[key] = out
            return out
        engine.methods_seen.append(raw.get("faceMethod"))
        on_stage = kw.get("on_stage")
        if on_stage is not None:
            on_stage("done", 100)
        return {**hit, "requestId": kw.get("request_id"), "result": dict(hit["result"])}

    return run
