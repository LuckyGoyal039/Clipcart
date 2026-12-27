"""Story coherency: the per-clip checks, the colour match and the story score (pure numpy, no I/O).

Per clip (in the worker, on CPU, after each render):
  motion_stats  from every frame decoded as a small grey picture: frozen (the model made a still), black (a dark
                failed render), flicker (share of frame-to-frame jumps far above the clip's own median).
  face_score    the median ArcFace cosine of a few sampled frames vs this scene's keyframe face (one turned head
                or a hand over the face no longer sinks a good clip). A missing face is never a failure (a turn-away
                is a valid shot): no face anywhere -> None.
  clip_verdict  retry (frozen, black or face < FACE_FAIL), weak (face < FACE_WEAK or flicker > FLICKER_WEAK) or ok.

Across clips:
  plan_gains    one colour transfer per clip toward its SEQUENCE's first clip at COLOR_IN_SEQ strength (mean/std
                per RGB channel, gain and offset clamped). Per-sequence anchors keep "night stays night"; a clip
                after a `continue` seam reuses the previous clip's gains so a continuous take never jumps.
  seam_delta_e  CIE76 Delta-E between the mean Lab colour of the frame before a seam and the frame after it.
  story_score   0..100 (formula on story_score).

Story scripts (kind "script") reuse the per-clip checks; cast_face_scores scores every cast member expected in a
shot against their portrait (report and weak flag only) and script_coherency_json writes the script's report.

The thresholds are first guesses (w600k_r50 cosines on 768 px video frames); the stored per-scene numbers in
videos.coherency exist to calibrate them. Every number in the JSON is a float or int: no user text.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final, Literal

import numpy as np

from clipcart_core.face import FaceAnalyzer
from clipcart_core.scoring import cosine, primary_face, score_image

FACE_FAIL: Final[float] = 0.30  # median of the sampled frames below this: the face drifted to someone else -> retry
FACE_WEAK: Final[float] = 0.45  # below this: kept, but marked weak
FROZEN_DIFF: Final[float] = 0.6  # median mean-abs grey difference (0..255) between frames below this -> frozen
BLACK_LUMA: Final[float] = 16.0  # a frame darker than this on average is black; more than half black -> black
FLICKER_MIN: Final[float] = 6.0  # a frame-to-frame jump counts as a spike above max(this, ratio x median)
FLICKER_RATIO: Final[float] = 4.0
FLICKER_WEAK: Final[float] = 0.10  # more than this share of spikes -> weak
COLOR_IN_SEQ: Final[float] = 0.6  # pull of each clip's colour toward its sequence's first clip
GAIN_MIN: Final[float] = 0.8
GAIN_MAX: Final[float] = 1.25
OFFSET_MAX: Final[float] = 30.0  # 0..255 levels
STD_EPS: Final[float] = 1.0  # a channel flatter than this cannot be scaled: left as it is
STATUSES: Final[tuple[str, ...]] = ("ok", "weak", "fallback")
SEAM_SCALE: Final[float] = 30.0  # a seam Delta-E of 30 or more scores 0
COHERENCY_VERSION: Final[int] = 1

Verdict = Literal["ok", "weak", "retry"]
Triple = tuple[float, float, float]


# ------------------------------------------------------------------ motion: frozen / black / flicker
@dataclass(frozen=True)
class MotionStats:
    frozen: bool
    black: bool
    flicker: float  # 0..1: share of frame-to-frame differences that are spikes
    mean_diff: float  # mean of the frame-to-frame mean-abs grey differences (0..255)


def motion_stats(grey: np.ndarray) -> MotionStats:
    """Frozen / black / flicker of one clip from its frames as a uint8 [T, H, W] grey array (frames.sample_grey).

    diffs[t] = mean |f[t] - f[t-1]|; frozen = median(diffs) < FROZEN_DIFF; black = more than half of the frames
    have a mean luma under BLACK_LUMA; flicker = share of diffs above max(FLICKER_MIN, FLICKER_RATIO * median).
    Fewer than 2 frames is frozen (nothing moves)."""
    g = np.asarray(grey)
    if g.ndim != 3 or g.shape[1] < 1 or g.shape[2] < 1:
        raise ValueError("expected a [T, H, W] grey array")
    t = g.shape[0]
    if t == 0:
        return MotionStats(frozen=True, black=True, flicker=0.0, mean_diff=0.0)
    lumas = g.reshape(t, -1).mean(axis=1, dtype=np.float64)
    black = int((lumas < BLACK_LUMA).sum()) * 2 > t
    if t < 2:
        return MotionStats(frozen=True, black=black, flicker=0.0, mean_diff=0.0)
    diffs = np.array([np.abs(g[i].astype(np.int16) - g[i - 1].astype(np.int16)).mean(dtype=np.float64)
                      for i in range(1, t)])
    median = float(np.median(diffs))
    spikes = int((diffs > max(FLICKER_MIN, FLICKER_RATIO * median)).sum())
    return MotionStats(frozen=median < FROZEN_DIFF, black=black, flicker=spikes / len(diffs),
                       mean_diff=float(diffs.mean()))


# ------------------------------------------------------------------ colour statistics and transfer
@dataclass(frozen=True)
class ColorStats:
    mean: Triple  # per RGB channel, 0..255
    std: Triple


@dataclass(frozen=True)
class Gains:
    """Per RGB channel: out = clip(in * gain + offset, 0, 255) (ffmpeg lutrgb `val*g+o`)."""

    gain: Triple
    offset: Triple

    @property
    def is_identity(self) -> bool:
        return all(abs(g - 1.0) < 5e-4 for g in self.gain) and all(abs(o) < 5e-4 for o in self.offset)


IDENTITY: Final[Gains] = Gains((1.0, 1.0, 1.0), (0.0, 0.0, 0.0))


def _rgb_array(rgb: np.ndarray) -> np.ndarray:
    a = np.asarray(rgb)
    if a.ndim != 3 or a.shape[2] != 3 or a.shape[0] < 1 or a.shape[1] < 1:
        raise ValueError("expected an RGB HxWx3 array")
    return a


def color_stats(frames: Sequence[np.ndarray]) -> ColorStats:
    """Mean and std per RGB channel over every pixel of the given frames (HxWx3, 0..255)."""
    if len(frames) == 0:
        raise ValueError("need at least one frame")
    px = np.concatenate([_rgb_array(f).reshape(-1, 3).astype(np.float64) for f in frames])
    mean, std = px.mean(axis=0), px.std(axis=0)
    return ColorStats(mean=(float(mean[0]), float(mean[1]), float(mean[2])),
                      std=(float(std[0]), float(std[1]), float(std[2])))


def _clamp(x: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, x))


def color_gains(src: ColorStats, target: ColorStats, strength: float) -> Gains:
    """Move src's colour `strength` (0..1) of the way toward target's, per channel:
    mu_t = mu_s + k (mu_a - mu_s), sd_t = sd_s + k (sd_a - sd_s), gain = sd_t / sd_s (clamped to GAIN_MIN..GAIN_MAX),
    offset = mu_t - gain * mu_s (clamped to +-OFFSET_MAX). A channel with std < STD_EPS is left as it is."""
    k = _clamp(float(strength), 0.0, 1.0)
    gain, offset = [1.0, 1.0, 1.0], [0.0, 0.0, 0.0]
    for c in range(3):
        mu_s, sd_s, mu_a, sd_a = src.mean[c], src.std[c], target.mean[c], target.std[c]
        if not all(np.isfinite(v) for v in (mu_s, sd_s, mu_a, sd_a)):
            raise ValueError("colour stats must be finite")
        if sd_s < STD_EPS:
            continue
        mu_t = mu_s + k * (mu_a - mu_s)
        sd_t = sd_s + k * (sd_a - sd_s)
        g = _clamp(sd_t / sd_s, GAIN_MIN, GAIN_MAX)
        gain[c] = g
        offset[c] = _clamp(mu_t - g * mu_s, -OFFSET_MAX, OFFSET_MAX)
    return Gains((gain[0], gain[1], gain[2]), (offset[0], offset[1], offset[2]))


def apply_gains(rgb: np.ndarray, gains: Gains) -> np.ndarray:
    """The numpy twin of the ffmpeg lutrgb step (for measuring seams): truncate toward zero, clip to 0..255."""
    a = _rgb_array(rgb).astype(np.float64)
    out = a * np.asarray(gains.gain) + np.asarray(gains.offset)
    return np.clip(np.trunc(out), 0, 255).astype(np.uint8)


def stats_after(stats: ColorStats, gains: Gains) -> ColorStats:
    """The colour stats of a clip after its gains (ignoring the 0..255 clip)."""
    mean = tuple(gains.gain[c] * stats.mean[c] + gains.offset[c] for c in range(3))
    std = tuple(abs(gains.gain[c]) * stats.std[c] for c in range(3))
    return ColorStats(mean=(mean[0], mean[1], mean[2]), std=(std[0], std[1], std[2]))


def plan_gains(stats: Sequence[ColorStats], seqs: Sequence[int], joins: Sequence[str]) -> list[Gains]:
    """The colour gains of every clip: the first clip of each sequence is its anchor (identity); every other clip
    moves COLOR_IN_SEQ toward its sequence's anchor; a clip whose seam is `continue` (inside one sequence) reuses
    the previous clip's gains. No pull across sequences (a night sequence stays night)."""
    n = len(stats)
    if len(seqs) != n or len(joins) != n:
        raise ValueError("one seq and one join per clip")
    out: list[Gains] = []
    anchor: ColorStats | None = None
    for k in range(n):
        new_seq = k == 0 or seqs[k] != seqs[k - 1]
        if new_seq:
            anchor = stats[k]
            out.append(IDENTITY)
        elif joins[k] == "continue":
            out.append(out[k - 1])
        else:
            assert anchor is not None
            out.append(color_gains(stats[k], anchor, COLOR_IN_SEQ))
    return out


# ------------------------------------------------------------------ Lab and seams
_SRGB_TO_XYZ: Final[np.ndarray] = np.array([[0.4124564, 0.3575761, 0.1804375],
                                            [0.2126729, 0.7151522, 0.0721750],
                                            [0.0193339, 0.1191920, 0.9503041]])
_D65: Final[np.ndarray] = np.array([0.95047, 1.0, 1.08883])
_EPS: Final[float] = (6.0 / 29.0) ** 3


def rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """sRGB (..., 3) in 0..255 -> CIE Lab (D65), same shape, float64. White -> (100, 0, 0), black -> (0, 0, 0)."""
    a = np.asarray(rgb, dtype=np.float64)
    if a.shape[-1] != 3:
        raise ValueError("expected (..., 3) RGB values")
    c = np.clip(a / 255.0, 0.0, 1.0)
    lin = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    xyz = lin @ _SRGB_TO_XYZ.T / _D65
    f = np.where(xyz > _EPS, np.cbrt(xyz), xyz / (3 * (6.0 / 29.0) ** 2) + 4.0 / 29.0)
    lab = np.empty_like(f)
    lab[..., 0] = 116.0 * f[..., 1] - 16.0
    lab[..., 1] = 500.0 * (f[..., 0] - f[..., 1])
    lab[..., 2] = 200.0 * (f[..., 1] - f[..., 2])
    return lab


def mean_lab(rgb: np.ndarray) -> np.ndarray:
    """The mean Lab colour of one frame (every 2nd pixel each way: the mean barely moves, the cost quarters)."""
    a = _rgb_array(rgb)
    return rgb_to_lab(a[::2, ::2].reshape(-1, 3)).mean(axis=0)


def seam_delta_e(last_rgb: np.ndarray, first_rgb: np.ndarray) -> float:
    """CIE76 Delta-E between the mean Lab colour of the frame before a seam and the frame after it (pass both
    after apply_gains). About 2 is invisible, 10 a clear jump."""
    return float(np.linalg.norm(mean_lab(last_rgb) - mean_lab(first_rgb)))


# ------------------------------------------------------------------ faces
def reference_embedding(rgb: np.ndarray, faces: FaceAnalyzer) -> np.ndarray | None:
    """The normalized scoring embedding of the largest face in a keyframe, or None when it has no face."""
    face = primary_face(faces.detect(rgb))
    return None if face is None else faces.score_embedding_norm(rgb, face)


def face_score(frames: Sequence[np.ndarray], ref: np.ndarray | None, faces: FaceAnalyzer) -> float | None:
    """The median cosine of the sampled frames' largest face vs `ref` (this scene's keyframe face). The median, not
    the lowest: on the first real runs (2026-12-23, 2026-12-27) one frame with the head turned or a cup over the face
    scored 0.05-0.25 and sent good clips to the Ken Burns fallback. Frames without a face are skipped; no keyframe
    face or no face in any frame -> None (never a failure)."""
    if ref is None:
        return None
    found = [r.arcface for r in (score_image(f, [ref], faces) for f in frames) if r.arcface is not None]
    return float(np.median(found)) if found else None


def clip_verdict(motion: MotionStats, face: float | None) -> Verdict:
    """retry: frozen, black or a face below FACE_FAIL. weak: a face below FACE_WEAK or flicker above FLICKER_WEAK.
    Else ok."""
    if motion.frozen or motion.black or (face is not None and face < FACE_FAIL):
        return "retry"
    if (face is not None and face < FACE_WEAK) or motion.flicker > FLICKER_WEAK:
        return "weak"
    return "ok"


def cast_face_scores(frames: Sequence[np.ndarray], refs: Mapping[int, np.ndarray | None],
                     faces: FaceAnalyzer) -> dict[int, float | None]:
    """Story scripts (several people in one shot): for every expected cast member (index -> portrait embedding),
    the best cosine among ALL faces detected in a frame, then the median over the frames that have a face. A member
    without a portrait face, or no face in any frame, scores None. For the report and the weak flag only: the
    retry decision stays face_score against the scene's own keyframe (a two-shot keyframe already has both)."""
    wanted = {k: r for k, r in refs.items() if r is not None}
    best: dict[int, list[float]] = {k: [] for k in wanted}
    if wanted:
        for rgb in frames:
            embs = [faces.score_embedding_norm(rgb, f) for f in faces.detect(rgb)]
            if not embs:
                continue
            for k, ref in wanted.items():
                best[k].append(max(cosine(e, ref) for e in embs))
    return {k: (float(np.median(best[k])) if best.get(k) else None) for k in refs}


def identity_by_cast(scores: Sequence[Mapping[int, float | None]]) -> float | None:
    """A script's identity: the mean of every (scene, cast member) portrait score that exists (cast_face_scores of
    each scene). None when no scene scored a face. Replaces identity() (keyframe vs keyframe) for scripts, whose
    keyframes show different people."""
    found = [float(v) for s in scores for v in s.values() if v is not None]
    return float(np.mean(found)) if found else None


def identity(ref_embs: Sequence[np.ndarray | None]) -> float | None:
    """How alike the keyframe faces are: the mean cosine of every keyframe face vs the first keyframe that has a
    face (scene 1 in a normal story). None when fewer than two keyframes have a face."""
    embs = [e for e in ref_embs if e is not None]
    if len(embs) < 2:
        return None
    return float(np.mean([cosine(e, embs[0]) for e in embs[1:]]))


# ------------------------------------------------------------------ results, score, JSON
def _r3(x: float | None) -> float | None:
    return None if x is None else round(float(x), 3)


@dataclass(frozen=True)
class SceneResult:
    status: str  # one of STATUSES
    tries: int  # AI renders made for this scene (0 = AI skipped to protect the deadline)
    face: float | None
    flicker: float
    frozen: bool
    black: bool
    join: str  # the seam BEFORE this scene as actually made
    seam: float | None  # Delta-E after colour match; None for scene 1 and for partial writes

    def __post_init__(self) -> None:
        if self.status not in STATUSES:
            raise ValueError("unknown scene status")

    def to_json(self) -> dict[str, Any]:
        return {"status": self.status, "tries": int(self.tries), "face": _r3(self.face),
                "flicker": round(float(self.flicker), 3), "frozen": bool(self.frozen), "black": bool(self.black),
                "join": self.join, "seam": _r3(self.seam)}


_STATUS_POINTS: Final[Mapping[str, float]] = {"ok": 1.0, "weak": 0.5, "fallback": 0.0}


def story_score(scenes: Sequence[SceneResult]) -> int:
    """The story's coherency, 0..100: round(100 * (0.4 I + 0.3 P + 0.2 S + 0.1 F)) where
      I (identity) = mean over scenes of clamp((face - FACE_FAIL) / FACE_FAIL, 0, 1), i.e. 0 at a cosine of 0.30,
                     1 from 0.60 up; a scene without a face counts 1; a Ken Burns fallback counts 0 (a pan
                     over its own keyframe always "matches" it, so it earns no identity credit),
      P (passed)   = mean of ok 1, weak 0.5, fallback 0,
      S (seams)    = mean over seams that have a Delta-E of clamp(1 - seam / 30, 0, 1); no seams -> 1,
      F (steady)   = 1 - mean flicker,
    capped at 100 x the share of scenes that are AI clips (not fallbacks): a slideshow of fallbacks is never Fair.
    No scenes -> 0."""
    if not scenes:
        return 0
    i = float(np.mean([0.0 if s.status == "fallback" else
                       1.0 if s.face is None else _clamp((s.face - FACE_FAIL) / FACE_FAIL, 0.0, 1.0)
                       for s in scenes]))
    p = float(np.mean([_STATUS_POINTS[s.status] for s in scenes]))
    seams = [_clamp(1.0 - s.seam / SEAM_SCALE, 0.0, 1.0) for s in scenes if s.seam is not None]
    sm = float(np.mean(seams)) if seams else 1.0
    f = 1.0 - _clamp(float(np.mean([s.flicker for s in scenes])), 0.0, 1.0)
    ai_share = sum(1 for s in scenes if s.status != "fallback") / len(scenes)
    score = min(round(100 * (0.4 * i + 0.3 * p + 0.2 * sm + 0.1 * f)), round(100 * ai_share))
    return int(_clamp(score, 0, 100))


def coherency_json(scenes: Sequence[SceneResult], identity: float | None, *, final: bool) -> dict[str, Any]:
    """videos.coherency (camelCase, numbers only). `score` stays None until the final write."""
    return {"v": COHERENCY_VERSION, "score": story_score(scenes) if final else None, "identity": _r3(identity),
            "weak": sum(1 for s in scenes if s.status != "ok"), "scenes": [s.to_json() for s in scenes]}


# ------------------------------------------------------------------ story scripts (videos.kind "script")
LIPSYNC: Final[tuple[str, ...]] = ("synced", "plain", "none")  # synced; tried and kept plain; not tried


@dataclass(frozen=True)
class ScriptSceneResult:
    """One rendered script scene: its clip checks (result; a weak cast face already folded into its status), the
    lip-sync outcome, the segments it was rendered in and its cast face score (the speaker's, else the lowest)."""

    index: int  # 0-based scene index in videos.scenes
    result: SceneResult
    lipsync: str
    segments: int
    face: float | None

    def __post_init__(self) -> None:
        if self.lipsync not in LIPSYNC:
            raise ValueError("unknown lipsync state")

    def to_json(self) -> dict[str, Any]:
        r = self.result
        return {"index": int(self.index), "ok": r.status == "ok", "fallback": r.status == "fallback",
                "lipsync": self.lipsync, "segments": int(self.segments), "face": _r3(self.face),
                "status": r.status, "tries": int(r.tries)}


def script_coherency_json(scenes: Sequence[ScriptSceneResult], *, pictures: tuple[int, int],
                          voices: tuple[int, int], identity: float | None, cut: Mapping[str, int] | None,
                          final: bool) -> dict[str, Any]:
    """videos.coherency of a story script (the CONTRACT shape; numbers, booleans and fixed words only):
    {kind, v, pictures {done,total}, voices {done,total}, scenes [...], score, identity, weak, cut {line,lines}|null}.
    `score` (story_score over the scenes' clip results) stays None until the final write."""
    results = [s.result for s in scenes]
    return {"kind": "script", "v": COHERENCY_VERSION,
            "pictures": {"done": int(pictures[0]), "total": int(pictures[1])},
            "voices": {"done": int(voices[0]), "total": int(voices[1])},
            "scenes": [s.to_json() for s in scenes],
            "score": story_score(results) if final else None, "identity": _r3(identity),
            "weak": sum(1 for r in results if r.status != "ok"),
            "cut": None if cut is None else {"line": int(cut["line"]), "lines": int(cut["lines"])}}
