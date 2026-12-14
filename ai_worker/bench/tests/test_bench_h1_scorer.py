"""Hostile tester 1: per-image scoring through OutputScorer with stub models (FINAL-PLAN §3.1).

The stub face analyser returns fixed faces and embeddings, so every number can be recomputed by
hand: holdout-centroid ArcFace, identity pass at tau, other-subject scores (floor), pose copy
against the reference keypoints mapped onto the canvas, SFace pass and the CLIP score clamp.
"""

from __future__ import annotations

import io
import math
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

from clipcart_bench import metrics as mx
from clipcart_bench.scorers import OutputScorer, ScoringTarget, clip_score
from clipcart_core.face import Face
from clipcart_core.geometry import map_kps_to_canvas

W, H = 96, 64
KPS = np.array([[30, 25], [60, 25], [45, 36], [34, 48], [56, 48]], dtype=np.float32)
BBOX = np.array([20, 10, 70, 60], dtype=np.float32)


def unit(v):
    a = np.asarray(v, dtype=np.float64)
    return (a / np.linalg.norm(a)).astype(np.float32)


def rnd(seed, d=64):
    return unit(np.random.default_rng(seed).standard_normal(d))


def webp(w=W, h=H):
    buf = io.BytesIO()
    Image.fromarray(np.full((h, w, 3), 128, np.uint8)).save(buf, format="WEBP", lossless=True)
    return buf.getvalue()


class StubFaces:
    def __init__(self, faces, embs):
        self.faces = faces
        self.embs = embs  # id(face) -> embedding
        self.detect_calls = 0

    def detect(self, rgb):
        self.detect_calls += 1
        return list(self.faces)

    def score_embedding_norm(self, rgb, face):
        return self.embs[id(face)]


class StubClip:
    def __init__(self, img, txt):
        self.img, self.txt = img, txt
        self.texts = []

    def image_embed(self, rgb):
        return self.img

    def text_embed(self, text):
        self.texts.append(text)
        return self.txt


def target(code="S01", ref_kps=KPS, ref_size=(W, H), arcface_ref=None, sface_ref=None):
    t = ScoringTarget(code=code, arcface_ref=arcface_ref if arcface_ref is not None else rnd(1), sface_ref=sface_ref)
    t._prepared = SimpleNamespace(face=SimpleNamespace(kps=ref_kps), image=SimpleNamespace(size=ref_size))
    return t


def test_arcface_is_scored_against_the_holdout_centroid_not_the_reference():
    holds = [rnd(10), rnd(11), rnd(12)]
    reference_emb = rnd(13)
    centroid = mx.holdout_centroid({f"h{i}": h for i, h in enumerate(holds)}, "ref", reference_emb=reference_emb)
    out_emb = unit(0.6 * holds[0] + 0.4 * reference_emb)
    face = Face(BBOX, KPS, 0.9)
    faces = StubFaces([face], {id(face): out_emb})
    sc = OutputScorer(faces, tau=0.3)
    r = sc.score(webp(), target(arcface_ref=centroid), {}, "a scene")
    expected = float(np.dot(out_emb.astype(np.float64), centroid.astype(np.float64)))
    assert r["arcface"] == pytest.approx(round(expected, 6), abs=2e-6)
    assert r["arcface"] != pytest.approx(float(np.dot(out_emb, reference_emb)), abs=1e-3)
    assert faces.detect_calls == 1  # detection runs once per image (§3.1)


def test_identity_pass_exactly_at_tau_passes_and_just_above_fails():
    ref = rnd(20)
    out_emb = unit(ref + 0.9 * rnd(21))
    face = Face(BBOX, KPS, 0.9)
    faces = StubFaces([face], {id(face): out_emb})
    score = OutputScorer(faces, tau=0.0).score(webp(), target(arcface_ref=ref), {}, "s")["arcface"]
    assert OutputScorer(faces, tau=score).score(webp(), target(arcface_ref=ref), {}, "s")["identityPass"] is True
    above = math.nextafter(score, 2.0) + 1e-6
    assert OutputScorer(faces, tau=above).score(webp(), target(arcface_ref=ref), {}, "s")["identityPass"] is False


def test_no_face_is_a_fail_with_null_scores():
    faces = StubFaces([], {})
    r = OutputScorer(faces, tau=-1.0, clip=StubClip(rnd(30), rnd(31))).score(webp(), target(), {"S02": rnd(2)}, "s")
    assert r["faceDetected"] is False and r["arcface"] is None and r["identityPass"] is False
    assert r["poseCopy"] is None and r["kpsDist"] is None and r["otherScores"] == {}
    assert r["clip"] is not None  # CLIP is scored on the whole image even without a face


def test_other_scores_exclude_own_subject_and_match_cosines():
    out_emb = rnd(40)
    others = {"S01": rnd(41), "S02": rnd(42), "S03": rnd(43)}
    face = Face(BBOX, KPS, 0.9)
    r = OutputScorer(StubFaces([face], {id(face): out_emb}), tau=0.3).score(webp(), target("S01"), others, "s")
    assert set(r["otherScores"]) == {"S02", "S03"}
    for k in ("S02", "S03"):
        assert r["otherScores"][k] == pytest.approx(float(np.dot(out_emb, others[k])), abs=2e-6)


def test_the_largest_face_is_scored():
    small = Face(np.array([0, 0, 10, 10], np.float32), KPS, 0.99)
    big = Face(BBOX, KPS, 0.5)
    ref = rnd(50)
    embs = {id(small): ref, id(big): unit(-ref.astype(np.float64) + 0.1 * rnd(51))}
    r = OutputScorer(StubFaces([small, big], embs), tau=0.3).score(webp(), target(arcface_ref=ref), {}, "s")
    assert r["arcface"] < 0 and r["outputFaceCount"] == 2


def test_pose_copy_against_reference_keypoints_mapped_onto_the_canvas():
    # reference photo 192x64 (different aspect): its kps go through map_kps_to_canvas before comparing
    ref_kps = np.array([[80, 20], [110, 20], [95, 32], [84, 44], [106, 44]], dtype=np.float32)
    canvas_kps = map_kps_to_canvas(ref_kps, (192, 64), (W, H))
    face = Face(BBOX, canvas_kps, 0.9)
    t = target(ref_kps=ref_kps, ref_size=(192, 64))
    r = OutputScorer(StubFaces([face], {id(face): rnd(60)}), tau=0.3).score(webp(), t, {}, "s")
    assert r["kpsDist"] == pytest.approx(0.0, abs=1e-5) and r["poseCopy"] is True
    # the raw (unmapped) reference kps would give a large distance: the output sits elsewhere
    face2 = Face(BBOX, ref_kps, 0.9)
    r2 = OutputScorer(StubFaces([face2], {id(face2): rnd(60)}), tau=0.3).score(webp(), t, {}, "s")
    expected = np.mean(np.linalg.norm(ref_kps.astype(np.float64) - canvas_kps, axis=1)) / min(W, H)
    assert r2["kpsDist"] == pytest.approx(round(expected, 5), abs=1e-5)


def test_sface_pass_uses_its_own_tau_inclusive():
    sref = rnd(70, 128)
    s_out = rnd(71, 128)
    s_val = round(float(np.dot(s_out.astype(np.float64), sref.astype(np.float64))), 6)
    face = Face(BBOX, KPS, 0.9)

    def sface(rgb, kps):
        return s_out

    sc = OutputScorer(StubFaces([face], {id(face): rnd(72)}), tau=0.3, sface=sface, tau_sface=s_val - 1e-7)
    r = sc.score(webp(), target(sface_ref=sref), {}, "s")
    assert r["sface"] == pytest.approx(s_val, abs=1e-6) and r["sfacePass"] is True
    sc2 = OutputScorer(StubFaces([face], {id(face): rnd(72)}), tau=0.3, sface=sface, tau_sface=s_val + 1e-5)
    assert sc2.score(webp(), target(sface_ref=sref), {}, "s")["sfacePass"] is False


def test_clip_score_is_100_times_clamped_cosine_on_the_scene_only():
    img = rnd(80, 32)
    txt = -img
    clip = StubClip(img, txt)
    r = OutputScorer(StubFaces([], {}), tau=0.3, clip=clip).score(webp(), target(), {}, "on a beach at dusk")
    assert r["clip"] == 0.0 and clip.texts == ["on a beach at dusk"]
    t2 = unit(img.astype(np.float64) + rnd(81, 32))
    assert clip_score(img, t2) == pytest.approx(round(100 * float(np.dot(img, t2)), 4), abs=2e-4)
