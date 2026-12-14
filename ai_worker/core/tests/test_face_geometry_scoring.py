"""A4: geometry (C4), scoring (C8 cosine), face adapter (C3, C8) against a STUB insightface module."""

from __future__ import annotations

import re
import sys
import types
from pathlib import Path

import numpy as np
import pytest

import fakes
from clipcart_core import face as face_mod
from clipcart_core.face import FACE_MODEL_FILES, Face, InsightFaceAnalyzer, face_models_present, l2_normalize, sort_faces
from clipcart_core.geometry import bbox_area, bbox_short_side, contain_fit, map_kps_to_canvas
from clipcart_core.scoring import cosine, primary_face, score_image

CORE_SRC = Path(__file__).resolve().parents[1] / "src" / "clipcart_core"


# =================================================================== C4 geometry
def test_identity_mapping():
    kps = np.array([[10, 20], [30, 40], [50, 60], [70, 80], [90, 100]], dtype=np.float32)
    assert np.allclose(map_kps_to_canvas(kps, (1024, 1024), (1024, 1024)), kps)


def test_square_to_portrait_contain_fit_centred():
    # 512x512 ref -> 832x1216: s = min(832/512, 1216/512) = 1.625, offset y = (1216 - 832) / 2
    kps = np.array([[0, 0], [512, 512], [256, 256], [0, 512], [512, 0]], dtype=np.float32)
    out = map_kps_to_canvas(kps, (512, 512), (832, 1216))
    s, ox, oy = contain_fit((512, 512), (832, 1216))
    assert (s, ox, oy) == (1.625, 0.0, 192.0)
    assert np.allclose(out[2], [416, 608])  # centre stays centre
    assert np.allclose(out[0], [0, 192])
    # No stretching: distances scale uniformly.
    d_src = np.linalg.norm(kps[1] - kps[0])
    d_dst = np.linalg.norm(map_kps_to_canvas(kps[:2] * 0.5, (512, 512), (832, 1216))[1] - out[0])
    assert d_dst == pytest.approx(d_src * 0.5 * s)


def test_portrait_to_landscape():
    kps = np.array([[100, 200], [300, 200], [200, 300], [120, 400], [280, 400]], dtype=np.float32)
    out = map_kps_to_canvas(kps, (400, 600), (1216, 768))
    s = 768 / 600
    assert np.allclose(out[:, 1], kps[:, 1] * s)
    assert np.allclose(out[:, 0], kps[:, 0] * s + (1216 - 400 * s) / 2)


@pytest.mark.parametrize("src", [(256, 256), (300, 1536), (1536, 300), (1000, 999)])
@pytest.mark.parametrize("dst", [(768, 768), (832, 1216), (1216, 832), (1216, 768), (768, 1216), (1024, 1024)])
def test_edge_kps_never_leave_canvas(src, dst):
    w, h = src
    kps = np.array([[0, 0], [w, 0], [w / 2, h / 2], [0, h], [w, h]], dtype=np.float32)
    out = map_kps_to_canvas(kps, src, dst)
    assert (out[:, 0] >= 0).all() and (out[:, 0] < dst[0]).all()
    assert (out[:, 1] >= 0).all() and (out[:, 1] < dst[1]).all()
    assert np.allclose(out[2], [dst[0] / 2, dst[1] / 2], atol=1e-3)


def test_geometry_input_checks():
    with pytest.raises(ValueError):
        map_kps_to_canvas(np.zeros((5, 3)), (10, 10), (10, 10))
    with pytest.raises(ValueError):
        map_kps_to_canvas(np.full((5, 2), np.nan), (10, 10), (10, 10))
    with pytest.raises(ValueError):
        contain_fit((0, 10), (10, 10))
    assert bbox_area(np.array([0, 0, 10, 5])) == 50 and bbox_short_side(np.array([0, 0, 10, 5])) == 5
    assert bbox_area(np.array([5, 5, 1, 1])) == 0


# =================================================================== scoring (C8)
def test_cosine_requires_normalized_and_clamps():
    a = l2_normalize(np.arange(1, 513, dtype=np.float32))
    assert cosine(a, a) == 1.0
    assert cosine(a, -a) == -1.0
    with pytest.raises(ValueError, match="L2-normalized"):
        cosine(a * 25.0, a)  # a RAW embedding can never reach cosine
    with pytest.raises(ValueError):
        cosine(a, np.full(512, np.nan))
    with pytest.raises(ValueError):
        cosine(a, a[:256] / np.linalg.norm(a[:256]))
    # tiny float drift above 1 is clamped
    b = (a.astype(np.float64) * (1 + 5e-4)).astype(np.float32)
    assert cosine(a, b) == 1.0


def test_l2_normalize():
    v = l2_normalize(np.array([3.0, 4.0]))
    assert np.allclose(v, [0.6, 0.8]) and v.dtype == np.float32
    with pytest.raises(ValueError):
        l2_normalize(np.zeros(4))
    with pytest.raises(ValueError):
        l2_normalize(np.array([np.inf, 1.0]))


def _face(x1, y1, x2, y2, det=0.9):
    return Face(bbox=np.array([x1, y1, x2, y2], np.float32), kps=np.zeros((5, 2), np.float32), det_score=det)


def test_primary_face_is_largest():
    small, big, mid = _face(0, 0, 10, 10), _face(0, 0, 100, 100), _face(0, 0, 50, 50)
    assert primary_face([small, big, mid]) is big
    assert primary_face([]) is None
    assert [f.area for f in sort_faces([small, big, mid])] == [10000, 2500, 100]


def test_score_image_no_face_is_null_not_zero(fake_faces):
    grey = np.full((64, 64, 3), 128, np.uint8)
    ref = l2_normalize(np.ones(512))
    s = score_image(grey, [ref], fake_faces)
    assert (s.face_detected, s.arcface, s.face_count, s.det_score, s.bbox) == (False, None, 0, None, None)


def test_score_image_multiple_refs_mean(fake_faces):
    import imgutil

    img = imgutil.face_like_rgb(256, 256)
    f = fake_faces.detect(img)[0]
    e = fake_faces.score_embedding_norm(img, f)
    s = score_image(img, [e, -e], fake_faces)
    assert s.arcface == pytest.approx(0.0, abs=1e-6)
    s1 = score_image(img, [e], fake_faces)
    assert s1.arcface == pytest.approx(1.0, abs=1e-6) and s1.face_count == 1
    with pytest.raises(ValueError):
        score_image(img, [], fake_faces)


def test_fake_analyzer_conforms_to_protocol(fake_faces):
    assert isinstance(fake_faces, face_mod.FaceAnalyzer)


# =================================================================== C3 / C8 with a stub insightface
class _StubDet:
    def __init__(self, log):
        self.log = log
        self.prepared = None

    def prepare(self, ctx_id, **kw):
        self.prepared = (ctx_id, kw)

    def detect(self, img, max_num=0, metric="default"):
        self.log.append(("detect", img.copy(), img.flags.c_contiguous))
        dets = np.array([[10, 10, 30, 30, 0.7], [50, 50, 150, 170, 0.95]], dtype=np.float32)
        kpss = np.tile(np.array([[60, 80], [100, 80], [80, 110], [65, 140], [95, 140]], np.float32), (2, 1, 1))
        return dets, kpss


class _StubRec:
    def __init__(self, log, name, scale):
        self.log, self.name, self.scale = log, name, scale
        self.input_mean, self.input_std = 127.5, 127.5
        self.prepared = None

    def prepare(self, ctx_id, **kw):
        self.prepared = (ctx_id, kw)

    def get(self, img, face):
        self.log.append((self.name, img.copy(), img.flags.c_contiguous))
        assert face.kps.shape == (5, 2) and face.bbox.shape == (4,)
        v = np.linspace(1.0, 2.0, 512, dtype=np.float32) * self.scale
        face.embedding = v
        return v


@pytest.fixture
def stub_insightface(monkeypatch, tmp_path):
    log: list = []
    calls: list = []

    def get_model(name, **kwargs):
        calls.append((Path(name).name, kwargs))
        assert "download" not in kwargs and "root" not in kwargs
        base = Path(name).name
        if base.startswith("scrfd"):
            return _StubDet(log)
        if base.startswith("glintr100"):
            return _StubRec(log, "cond", 30.0)
        return _StubRec(log, "score", 7.0)

    pkg = types.ModuleType("insightface")
    mz = types.ModuleType("insightface.model_zoo")
    mz.get_model = get_model
    app = types.ModuleType("insightface.app")
    common = types.ModuleType("insightface.app.common")

    class IFace(dict):
        def __init__(self, **kw):
            super().__init__(**kw)
            self.__dict__.update(kw)

    common.Face = IFace
    pkg.model_zoo, pkg.app, app.common = mz, app, common
    for name, mod in (("insightface", pkg), ("insightface.model_zoo", mz), ("insightface.app", app), ("insightface.app.common", common)):
        monkeypatch.setitem(sys.modules, name, mod)
    for rel in FACE_MODEL_FILES:
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"stub onnx")
    return types.SimpleNamespace(log=log, calls=calls, models=tmp_path)


def test_analyzer_loads_by_explicit_path_cpu_only(stub_insightface):
    an = InsightFaceAnalyzer(stub_insightface.models, threads=2)
    names = [c[0] for c in stub_insightface.calls]
    assert names == ["scrfd_10g_bnkps.onnx", "glintr100.onnx", "w600k_r50.onnx"]
    for _, kw in stub_insightface.calls:
        assert kw["providers"] == ["CPUExecutionProvider"]
        assert kw["sess_options"].intra_op_num_threads == 2
    assert an._det.prepared == (-1, {"input_size": (640, 640), "det_thresh": 0.5})
    assert an.preprocessing() == {"glintr100": (127.5, 127.5), "w600k_r50": (127.5, 127.5)}


def test_c3_bgr_exactly_once_per_call(stub_insightface):
    import imgutil

    an = InsightFaceAnalyzer(stub_insightface.models)
    rgb = imgutil.face_like_rgb(200, 220)
    before = rgb.copy()
    faces = an.detect(rgb)
    cond = an.cond_embedding_raw(rgb, faces[0])
    norm = an.score_embedding_norm(rgb, faces[0])
    log = stub_insightface.log
    assert [entry[0] for entry in log] == ["detect", "cond", "score"]
    for _, received, contiguous in log:
        assert contiguous
        assert np.array_equal(received, rgb[..., ::-1])  # channel 0 received == input channel 2
        assert np.array_equal(received[..., 0], rgb[..., 2])
    assert np.array_equal(rgb, before), "the caller's RGB array must not be modified"
    # sorted by area, largest first; det_score kept
    assert faces[0].det_score == pytest.approx(0.95) and len(faces) == 2
    # C8: raw stays raw, scoring is normalized
    assert float(np.linalg.norm(cond)) > 100
    assert float(np.linalg.norm(norm)) == pytest.approx(1.0, abs=1e-5)


def test_analyzer_rejects_non_rgb(stub_insightface):
    an = InsightFaceAnalyzer(stub_insightface.models)
    with pytest.raises(ValueError):
        an.detect(np.zeros((10, 10), np.uint8))
    with pytest.raises(ValueError):
        an.detect(np.zeros((10, 10, 3), np.float32))


def test_analyzer_missing_files(tmp_path):
    assert not face_models_present(tmp_path)
    with pytest.raises(FileNotFoundError):
        InsightFaceAnalyzer(tmp_path)


def test_single_bgr_conversion_point_in_core():
    """Grep test: `_to_bgr` in face.py is the only RGB->BGR conversion in clipcart_core."""
    pattern = re.compile(r"RGB2BGR|BGR2RGB|\[\s*\.\.\.\s*,\s*::\s*-1\s*\]|\[:,\s*:,\s*::-1\]|cvtColor")
    hits = []
    for py in CORE_SRC.rglob("*.py"):
        for no, line in enumerate(py.read_text(encoding="utf-8").splitlines(), 1):
            if pattern.search(line):
                hits.append((py.relative_to(CORE_SRC).as_posix(), no, line.strip()))
    vendor = [h for h in hits if h[0].startswith("vendor/")]
    ours = [h for h in hits if not h[0].startswith("vendor/")]
    assert [(h[0], h[2]) for h in ours] == [("face.py", "return np.ascontiguousarray(rgb[..., ::-1])")]
    # The vendored file mentions RGB2BGR only inside its EXAMPLE_DOC_STRING (">>>" lines), never in code.
    assert vendor and all(h[2].startswith(">>>") for h in vendor)
