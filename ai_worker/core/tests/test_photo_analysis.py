"""photo_analysis: one photo -> facts or a reject reason (FakeFaceAnalyzer + real pixel arrays; free)."""

from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image, ImageFilter

import fakes
import imgutil
from clipcart_core import photo_analysis as pa
from clipcart_core.face import Face
from clipcart_core.job import MIN_REF_FACE_SIDE


# --------------------------------------------------------------------------- helpers
def checker(w: int = 512, h: int = 512, cell: int = 4, seed: int = 0, noise: float = 6.0) -> np.ndarray:
    """A high-frequency textured picture (sharp everywhere)."""
    yy, xx = np.mgrid[0:h, 0:w]
    board = (((yy // cell) + (xx // cell)) % 2).astype(np.float64)
    rng = np.random.default_rng(seed)
    base = 60 + 120 * board + (rng.normal(0, noise, size=(h, w)) if noise else 0.0)
    rgb = np.stack([base, base * 0.9 + 10, base * 0.8 + 20], axis=2)
    return np.ascontiguousarray(np.clip(rgb, 0, 255).astype(np.uint8))


def png(rgb: np.ndarray | Image.Image) -> bytes:
    return imgutil.encode(rgb, "PNG")


def blurred(rgb: np.ndarray, r: float = 4.0) -> np.ndarray:
    return np.asarray(Image.fromarray(rgb).filter(ImageFilter.GaussianBlur(r)))


def face_at(x1: float, y1: float, side: float, det: float = 0.9, kps_rel=None) -> Face:
    rel = np.array(kps_rel if kps_rel is not None else [[0.3, 0.4], [0.7, 0.4], [0.5, 0.6], [0.35, 0.8], [0.65, 0.8]],
                   dtype=np.float32)
    bbox = np.array([x1, y1, x1 + side, y1 + side], dtype=np.float32)
    kps = np.stack([x1 + rel[:, 0] * side, y1 + rel[:, 1] * side], axis=1).astype(np.float32)
    return Face(bbox=bbox, kps=kps, det_score=float(det))


def scripted(*faces: Face) -> fakes.FakeFaceAnalyzer:
    return fakes.FakeFaceAnalyzer(script=lambda rgb, i: list(faces))


# --------------------------------------------------------------------------- happy path
def test_clear_face_is_accepted_with_facts():
    f = pa.analyze_photo(png(checker()), scripted(face_at(156, 156, 200)))
    assert f.quality_reject is None
    assert (f.width, f.height, f.face_count) == (512, 512, 1)
    assert f.face_bbox == {"x": 156.0, "y": 156.0, "w": 200.0, "h": 200.0}
    assert f.det_score == pytest.approx(0.9) and f.face_short_side == pytest.approx(200)
    assert f.sharpness is not None and f.sharpness >= pa.BLUR_MIN
    assert f.embedding is not None and f.embedding.shape == (512,)
    assert float(np.linalg.norm(f.embedding.astype(np.float64))) == pytest.approx(1.0, abs=1e-5)
    assert 0.0 <= f.prelim_quality <= 1.0
    assert len(f.sha256) == 64
    assert f.analysis_json()["v"] == pa.ANALYZER_VERSION and f.analysis_json()["qualityReject"] is None


def test_default_fake_face_on_textured_photo_is_accepted():
    f = pa.analyze_photo(imgutil.face_png(512, 512, seed=3), fakes.FakeFaceAnalyzer())
    assert f.quality_reject is None and f.embedding is not None


def test_keep_rgb_only_when_asked():
    data = png(checker())
    assert pa.analyze_photo(data, scripted(face_at(156, 156, 200))).rgb is None
    kept = pa.analyze_photo(data, scripted(face_at(156, 156, 200)), keep_rgb=True).rgb
    assert kept is not None and kept.shape == (512, 512, 3)


# --------------------------------------------------------------------------- reject reasons
@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"not an image at all",
        imgutil.face_png()[:200],  # truncated
        imgutil.encode(imgutil.face_like_rgb(), "GIF"),
        imgutil.huge_png_header_only(9000, 9000),
        b"\x00" * (5_242_880 + 1),  # over 5 MB
    ],
    ids=["empty", "garbage", "truncated", "gif", "bomb-header", "oversize"],
)
def test_unreadable(data):
    faces = fakes.FakeFaceAnalyzer()
    f = pa.analyze_photo(data, faces)
    assert f.quality_reject == "unreadable" and f.embedding is None
    assert faces.detect_calls == 0
    assert len(f.sha256) == 64


@pytest.mark.parametrize("w,h", [(200, 200), (255, 600), (600, 255)])
def test_too_small_image_is_its_own_reason(w, h):
    """A readable photo under 256 px on its short side is `too_small` (the UI says "Photo too small"), not unreadable."""
    faces = fakes.FakeFaceAnalyzer()
    f = pa.analyze_photo(imgutil.face_png(w, h), faces)
    assert f.quality_reject == "too_small" and f.embedding is None
    assert faces.detect_calls == 0
    assert f.analysis_json()["qualityReject"] == "too_small"


def test_exactly_min_side_is_not_too_small():
    f = pa.analyze_photo(imgutil.face_png(256, 256), fakes.FakeFaceAnalyzer())
    assert f.quality_reject != "too_small"


def test_no_face_on_flat_image():
    f = pa.analyze_photo(imgutil.uniform_png(512, 512), fakes.FakeFaceAnalyzer())
    assert f.quality_reject == "no_face" and f.face_count == 0 and f.face_bbox is None


def test_low_confidence_face_is_no_face():
    f = pa.analyze_photo(png(checker()), scripted(face_at(156, 156, 200, det=0.42)))
    assert f.quality_reject == "no_face" and f.face_count == 1


def test_two_big_faces_are_multiple_faces():
    f = pa.analyze_photo(png(checker()), scripted(face_at(20, 20, 200), face_at(280, 280, 180)))
    assert f.quality_reject == "multiple_faces" and f.face_count == 2 and f.embedding is None


def test_small_background_face_is_ignored():
    # 60x60 is 9 % of the 200x200 face's area: below the 25 % rule
    f = pa.analyze_photo(png(checker()), scripted(face_at(20, 20, 200), face_at(400, 400, 60)))
    assert f.quality_reject is None and f.face_count == 2
    assert f.face_bbox == {"x": 20.0, "y": 20.0, "w": 200.0, "h": 200.0}  # the largest face


def test_face_too_small_uses_the_generator_limit():
    side = MIN_REF_FACE_SIDE - 4
    f = pa.analyze_photo(png(checker()), scripted(face_at(200, 200, side)))
    assert f.quality_reject == "face_too_small"
    ok = pa.analyze_photo(png(checker()), scripted(face_at(200, 200, MIN_REF_FACE_SIDE)))
    assert ok.quality_reject is None


def test_blurry_face_is_rejected():
    sharp = checker()
    f = pa.analyze_photo(png(blurred(sharp, 4.0)), scripted(face_at(156, 156, 200)))
    assert f.quality_reject == "too_blurry" and f.sharpness < pa.BLUR_MIN and f.embedding is None


@pytest.mark.parametrize(
    ("faces", "expected"),
    [
        # multiple_faces is checked before face_too_small
        ((face_at(20, 20, 40), face_at(300, 300, 40)), "multiple_faces"),
        # face_too_small before too_blurry
        ((face_at(200, 200, 40),), "face_too_small"),
        # low confidence before multiple faces
        ((face_at(20, 20, 200, det=0.3), face_at(280, 280, 200, det=0.3)), "no_face"),
    ],
)
def test_order_of_checks(faces, expected):
    f = pa.analyze_photo(png(blurred(checker(), 4.0)), scripted(*faces))
    assert f.quality_reject == expected


# --------------------------------------------------------------------------- measures
def test_sharpness_sharp_vs_blur():
    """Measured on a face-like picture (edges + fine noise): 469 sharp, 135 at r=1.5, 50 at r=2.5,
    18 at r=4 for a 200 px face box (r=4 is a ~1.7 px blur at the 112 px ArcFace size)."""
    sharp = imgutil.face_like_rgb(512, 512, seed=0)
    box = np.array([156, 156, 356, 356], dtype=np.float32)
    s = pa.sharpness(sharp, box)
    b = pa.sharpness(blurred(sharp, 4.0), box)
    assert s > pa.BLUR_MIN > b
    assert s > 10 * b
    # a pure checkerboard loses all of its contrast when blurred, and still reads blurry
    board = checker(noise=0)
    assert pa.sharpness(board, box) > pa.BLUR_MIN > pa.sharpness(blurred(board, 4.0), box)


def test_sharpness_ignores_brightness_and_contrast():
    rgb = imgutil.face_like_rgb(512, 512, seed=2)
    box = np.array([140, 120, 372, 392], dtype=np.float32)
    s = pa.sharpness(rgb, box)
    darker = np.clip(rgb.astype(np.float64) * 0.5, 0, 255).astype(np.uint8)
    assert pa.sharpness(darker, box) == pytest.approx(s, rel=0.15)


def test_sharpness_is_resolution_independent():
    rgb = checker(512, 512, cell=8)
    big = np.asarray(Image.fromarray(rgb).resize((1024, 1024), Image.Resampling.NEAREST))
    s1 = pa.sharpness(rgb, np.array([128, 128, 384, 384], dtype=np.float32))
    s2 = pa.sharpness(big, np.array([256, 256, 768, 768], dtype=np.float32))
    assert s2 == pytest.approx(s1, rel=0.25)


def test_sharpness_degenerate_box_is_zero():
    assert pa.sharpness(checker(), np.array([600, 600, 700, 700], dtype=np.float32)) == 0.0


FRONTAL = [[0.3, 0.4], [0.7, 0.4], [0.5, 0.62], [0.35, 0.8], [0.65, 0.8]]


def _kps(rel, x0=100.0, y0=100.0, side=200.0):
    r = np.asarray(rel, dtype=np.float64)
    return np.stack([x0 + r[:, 0] * side, y0 + r[:, 1] * side], axis=1)


def test_pose_frontal_is_near_zero():
    p = pa.face_pose(_kps(FRONTAL))
    assert abs(p["yaw"]) < 1 and abs(p["roll"]) < 1 and abs(p["pitch"]) < 5


def test_pose_nose_right_is_positive_yaw():
    right = [list(x) for x in FRONTAL]
    right[2] = [0.62, 0.62]
    left = [list(x) for x in FRONTAL]
    left[2] = [0.38, 0.62]
    yr, yl = pa.face_pose(_kps(right))["yaw"], pa.face_pose(_kps(left))["yaw"]
    assert yr > 20 and yl < -20 and yr == pytest.approx(-yl, abs=0.2)
    far = [list(x) for x in FRONTAL]
    far[2] = [0.95, 0.62]  # nose beyond the eye: clamped to 90
    assert pa.face_pose(_kps(far))["yaw"] == pytest.approx(90.0)


def test_pose_tilted_eyes_give_roll_and_derolled_yaw():
    k = _kps(FRONTAL)
    c, s = np.cos(np.radians(20)), np.sin(np.radians(20))
    mid = (k[0] + k[1]) / 2
    rot = (k - mid) @ np.array([[c, -s], [s, c]]).T + mid
    p = pa.face_pose(rot)
    assert p["roll"] == pytest.approx(20.0, abs=0.2)
    assert abs(p["yaw"]) < 1  # rotation alone is not yaw


def test_pose_nose_low_is_positive_pitch():
    down = [list(x) for x in FRONTAL]
    down[2] = [0.5, 0.75]
    up = [list(x) for x in FRONTAL]
    up[2] = [0.5, 0.48]
    assert pa.face_pose(_kps(down))["pitch"] > 15 and pa.face_pose(_kps(up))["pitch"] < -15


def test_pose_degenerate_kps():
    assert pa.face_pose(np.zeros((5, 2))) == {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}
    with pytest.raises(ValueError):
        pa.face_pose(np.full((5, 2), np.nan))


def test_quality_prefers_frontal_sharp_big_faces():
    good = pa.prelim_quality(pa.quality_terms(pose={"yaw": 0, "pitch": 0, "roll": 0}, sharp=200, side=300, det=0.9))
    bad = pa.prelim_quality(pa.quality_terms(pose={"yaw": 40, "pitch": 20, "roll": 15}, sharp=35, side=70, det=0.55))
    assert good == pytest.approx(1.0) and 0.0 <= bad < 0.3


# --------------------------------------------------------------------------- geometry
def test_bbox_is_mapped_back_to_original_pixels():
    # 3072 px is downscaled to the 1536 working size (scale 0.5): the fake face is in working pixels
    big = checker(3072, 2048, cell=8, noise=0)
    f = pa.analyze_photo(png(big), scripted(face_at(500, 400, 300)))
    assert (f.width, f.height) == (3072, 2048)
    assert f.face_bbox == {"x": 1000.0, "y": 800.0, "w": 600.0, "h": 600.0}
    assert f.face_short_side == pytest.approx(300)  # the size limit is checked in working pixels


def test_exif_rotation_is_applied_before_detection():
    """A phone JPEG stored landscape with orientation 6 is a portrait photo: the face is only
    found the right way up, so a missing EXIF transpose would be a false no_face."""
    portrait = imgutil.face_like_rgb(400, 600, seed=4)
    stored = Image.fromarray(portrait).transpose(Image.Transpose.ROTATE_90)  # what the camera wrote (600x400)
    exif = Image.Exif()
    exif[0x0112] = 6
    buf = io.BytesIO()
    stored.save(buf, format="JPEG", quality=92, exif=exif.tobytes())

    def only_upright(rgb, i):
        h, w = rgb.shape[:2]
        return [face_at(w * 0.25, h * 0.3, w * 0.5)] if h > w else []

    f = pa.analyze_photo(buf.getvalue(), fakes.FakeFaceAnalyzer(script=only_upright))
    assert (f.width, f.height) == (400, 600)
    assert f.quality_reject is None


def test_rgb_handed_to_the_detector_is_rgb_uint8():
    faces = fakes.FakeFaceAnalyzer()
    pa.analyze_photo(imgutil.face_png(512, 512), faces)
    kinds = {k for k, _ in faces.received}
    assert kinds == {"detect", "score"}  # glintr100 (conditioning) is never computed here
    assert all(shape == (512, 512, 3) for _, shape in faces.received)


def test_bad_embedding_from_analyzer_raises():
    class Broken(fakes.FakeFaceAnalyzer):
        def score_embedding_norm(self, rgb, face):
            return np.ones(128, dtype=np.float32)

    with pytest.raises(ValueError):
        pa.analyze_photo(png(checker()), Broken(script=lambda rgb, i: [face_at(156, 156, 200)]))


def test_reject_reason_catalogue():
    assert pa.REJECT_REASONS == ("no_face", "multiple_faces", "face_too_small", "too_blurry", "duplicate",
                                 "different_person", "unreadable", "too_small")
    assert pa.QUALITY_REJECTS < set(pa.REJECT_REASONS)
    assert all(r == r.lower() and " " not in r for r in pa.REJECT_REASONS)
