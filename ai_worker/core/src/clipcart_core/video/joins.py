"""Story joins: the frame plan and the ffmpeg arguments that turn N rendered clips into one mp4 (pure, no
subprocess: the worker runs every argv through ffmpeg.run_ffmpeg).

Why this shape: one N-input xfade graph holds every clip in memory at once and grows with N. Here no ffmpeg call
ever has more than 2 video inputs, and memory stays flat up to 36 clips:
  1 normalise (one call per clip): trim the head/tail frames, fill-scale to the story size, 24 fps, the colour
    gains (lutrgb), then split into the pieces the seams need: head (the first 12 frames, only before a dissolve),
    body, tail (the last 12, only before a dissolve).
  2 dissolve (one call per dissolve seam): blend(tail of clip k-1, head of clip k) -> one 12-frame piece.
  3 final (one call): the concat demuxer reads [body_1, x_2?, body_2, ...] as ONE input, new timestamps, the
    voiceover, a bitrate from the real length (so 3 minutes stay under the 50 MiB limit; a script's 12 minutes
    under its 200 MiB), faststart. Story scripts (kind "script") use the same three steps at 25 fps.

Frame accounting (plan_clips, at 24 fps): every clip drops TRIM frames (6) at a cut/dissolve seam on either side
(also at the very start and end of the story); across a `continue` seam the next clip drops only its first frame
(it is a copy of the previous clip's last frame) and the previous clip keeps its tail. A dissolve takes DISSOLVE
frames (12) from each side and makes 12. A body under one second turns its dissolves into cuts.

Every intermediate piece is encoded the same way (same encoder, -bf 0, GOP, timescale), so the concat demuxer gets
uniform inputs. Filters used: trim, setpts, scale, crop, setsar, fps, format, lutrgb, split, blend, settb (all in
ffmpeg >= 5.1, the oldest build the worker images use).

Argument rule (security): argv holds only ints, numbers formatted by story._fmt/_sfmt, fixed filter names, the
encoder name chosen by ffmpeg.check_ffmpeg, and paths inside the run's tmp dir. The concat list holds bare file
names only (checked). No prompt, motion, place or script text ever reaches argv, the list file or logs.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from clipcart_core.video.api import MAX_VIDEO_BYTES
from clipcart_core.video.coherency import Gains
from clipcart_core.video.story import AUDIO_RATE, DISSOLVE_S, JOINS, MAX_DURATION_S, TRIM_S, _fmt, _sfmt

ENCODERS: Final[tuple[str, ...]] = ("libx264", "libopenh264")  # what ffmpeg.check_ffmpeg can return
# What the joins and frames.py need beyond the basics (scale, format, fps, setpts); the worker refuses the story
# with EngineUnavailable when ffmpeg.list_filters lacks one.
REQUIRED_FILTERS: Final[frozenset[str]] = frozenset({"blend", "lutrgb", "trim", "split", "crop", "settb", "select"})
PIECES: Final[tuple[str, ...]] = ("head", "body", "tail")
PIECE_CRF: Final[int] = 16  # near-lossless intermediates (they are decoded once more by the final encode)
PIECE_KBPS_FALLBACK: Final[int] = 8000  # libopenh264 has no CRF
TIMESCALE_PER_FPS: Final[int] = 512  # 12288 at 24 fps: the same mp4 timescale on every piece
FINAL_CRF: Final[int] = 23
MAX_KBPS: Final[int] = 6000
MIN_KBPS: Final[int] = 800
AUDIO_KBPS: Final[int] = 128
SIZE_HEADROOM: Final[float] = 0.85  # target 85 % of the byte limit (container overhead, VBV overshoot)

_SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\Z")


@dataclass(frozen=True)
class ClipPlan:
    """How one clip is cut. frames = decoded frames of the rendered clip; head_trim/tail_trim = frames dropped at
    each end; head_d/tail_d = frames that go into a dissolve (0 or the dissolve length); join = the seam BEFORE
    this clip as it will really be made (a dissolve over a too-short body reads "cut" here)."""

    frames: int
    head_trim: int
    tail_trim: int
    head_d: int
    tail_d: int
    join: str = "cut"

    @property
    def kept(self) -> int:
        """Frames left after the trims (head + body + tail)."""
        return self.frames - self.head_trim - self.tail_trim

    @property
    def body(self) -> int:
        return self.kept - self.head_d - self.tail_d

    @property
    def first_kept(self) -> int:
        """Index (in the rendered clip) of the first frame on the timeline: the frame after the seam before."""
        return self.head_trim

    @property
    def last_kept(self) -> int:
        """Index (in the rendered clip) of the last kept frame: the frame before the seam after."""
        return self.frames - 1 - self.tail_trim

    def pieces(self) -> tuple[str, ...]:
        """The pieces normalise_args writes for this clip, in timeline order."""
        return tuple(p for p, n in (("head", self.head_d), ("body", 1), ("tail", self.tail_d)) if n)


def _pos_int(name: str, v: object) -> int:
    if not isinstance(v, int) or isinstance(v, bool) or v <= 0:
        raise ValueError(f"{name} must be a positive int")
    return v


def seam_frames(fps: int) -> tuple[int, int]:
    """(trim, dissolve) in frames at this frame rate: (6, 12) at 24 fps."""
    _pos_int("fps", fps)
    return max(1, round(TRIM_S * fps)), max(2, round(DISSOLVE_S * fps))


def plan_clips(frames: Sequence[int], joins: Sequence[str], fps: int) -> list[ClipPlan]:
    """The cut plan of every clip. `joins[k]` is the seam before clip k (joins[0] must be "cut"); `frames[k]` its
    real decoded frame count. A clip whose body would be under one second (fps frames) turns the dissolves on both
    of its sides into cuts (ClipPlan.join says so). Raises ValueError when a clip is too short even for its
    trims."""
    _pos_int("fps", fps)
    n = len(frames)
    if n < 1 or len(joins) != n:
        raise ValueError("one join per clip")
    for f in frames:
        _pos_int("frames", f)
    js = list(joins)
    if any(j not in JOINS for j in js):
        raise ValueError("unknown join")
    if js[0] != "cut":
        raise ValueError("the first clip's join must be cut")
    trim, d = seam_frames(fps)

    def build() -> list[ClipPlan]:
        out = []
        for k in range(n):
            nxt = js[k + 1] if k + 1 < n else "cut"
            out.append(ClipPlan(frames=frames[k], head_trim=1 if js[k] == "continue" else trim,
                                tail_trim=0 if nxt == "continue" else trim,
                                head_d=d if js[k] == "dissolve" else 0, tail_d=d if nxt == "dissolve" else 0,
                                join=js[k]))
        return out

    plans = build()
    while True:
        short = [k for k, p in enumerate(plans) if p.body < fps and (p.head_d or p.tail_d)]
        if not short:
            break
        for k in short:
            if js[k] == "dissolve":
                js[k] = "cut"
            if k + 1 < n and js[k + 1] == "dissolve":
                js[k + 1] = "cut"
        plans = build()
    for k, p in enumerate(plans):
        if p.body < 1:
            raise ValueError(f"clip {k + 1} is too short for its seams")
    return plans


def total_frames(plans: Sequence[ClipPlan]) -> int:
    """Frames on the final timeline: every body plus one dissolve piece per dissolve seam."""
    return sum(p.body + p.head_d for p in plans)


def piece_outs(work_dir: Path, index: int, plan: ClipPlan) -> dict[str, Path]:
    """The output paths normalise_args needs for clip `index` (0-based): c007-head.mp4, c007-body.mp4, ..."""
    return {p: Path(work_dir) / f"c{index:03d}-{p}.mp4" for p in plan.pieces()}


def dissolve_out(work_dir: Path, index: int) -> Path:
    """The dissolve piece made at the seam before clip `index` (0-based)."""
    return Path(work_dir) / f"x{index:03d}.mp4"


def concat_order(plans: Sequence[ClipPlan], outs: Sequence[Mapping[str, Path]],
                 dissolves: Mapping[int, Path]) -> list[Path]:
    """The pieces of the final timeline in order: body_0, [dissolve_1], body_1, [dissolve_2], ..."""
    if len(outs) != len(plans):
        raise ValueError("one piece map per clip")
    order: list[Path] = []
    for k, p in enumerate(plans):
        if p.head_d:
            if k not in dissolves:
                raise ValueError(f"missing the dissolve before clip {k + 1}")
            order.append(dissolves[k])
        order.append(outs[k]["body"])
    return order


def concat_frames(plans: Sequence[ClipPlan]) -> list[int]:
    """The frame count of every piece in concat_order's order (a dissolve is head_d frames, a body is body frames):
    concat_list writes them as `duration` lines."""
    frames: list[int] = []
    for p in plans:
        if p.head_d:
            frames.append(p.head_d)
        frames.append(p.body)
    return frames


def _check_encoder(encoder: str) -> str:
    if encoder not in ENCODERS:
        raise ValueError("unsupported H.264 encoder")
    return encoder


def piece_encoder_args(encoder: str, fps: int) -> list[str]:
    """The intermediate encode, identical for every piece (the concat demuxer needs uniform inputs): no B-frames
    (no edit lists, no reordering), a 1 s GOP, one mp4 timescale. -use_editlist 0: the last frame has no
    duration, so an edit list would end one frame early and mark that frame "discard" (ffmpeg 7.1 then decodes 27
    of 28 frames and every join loses a frame)."""
    _check_encoder(encoder)
    _pos_int("fps", fps)
    rate = (["-preset", "veryfast", "-crf", str(PIECE_CRF)] if encoder == "libx264"
            else ["-b:v", f"{PIECE_KBPS_FALLBACK}k"])
    return ["-c:v", encoder, *rate, "-pix_fmt", "yuv420p", "-g", str(fps), "-bf", "0",
            "-video_track_timescale", str(TIMESCALE_PER_FPS * fps), "-use_editlist", "0", "-map_metadata", "-1"]


def _lut(gain: float, offset: float) -> str:
    """One lutrgb channel expression: `val*1.08-4.5` (numbers only)."""
    o = _sfmt(offset)
    return f"val*{_fmt(gain)}{o if o.startswith('-') else '+' + o}"


def normalise_args(src: Path, plan: ClipPlan, width: int, height: int, fps: int, gains: Gains,
                   outs: Mapping[str, Path], encoder: str) -> list[str]:
    """ffmpeg arguments (after the global options) for one clip: trim -> new timestamps -> fill-scale and crop to
    width x height -> fps -> colour gains (skipped when identity) -> yuv420p -> split into the head/body/tail
    pieces the plan needs (`outs` must hold exactly plan.pieces()), each restarted at t=0, video only (-an)."""
    for name, v in (("width", width), ("height", height), ("fps", fps)):
        _pos_int(name, v)
    if set(outs) != set(plan.pieces()):
        raise ValueError("outs must hold exactly the pieces of the plan")
    if plan.body < 1 or plan.head_trim < 0 or plan.tail_trim < 0:
        raise ValueError("bad clip plan")
    chain = [f"trim=start_frame={plan.head_trim}:end_frame={plan.frames - plan.tail_trim}",
             f"setpts=N/{fps}/TB",
             f"scale={width}:{height}:force_original_aspect_ratio=increase",
             # No fps filter: setpts=N/fps/TB already gives one frame per 1/fps, and fps= can drop the last frame
             # at end of stream on some ffmpeg builds (7.1 cut a 12-frame tail to 11).
             f"crop={width}:{height}", "setsar=1"]
    if not gains.is_identity:
        chain += ["format=rgb24",
                  "lutrgb=" + ":".join(f"{c}={_lut(gains.gain[i], gains.offset[i])}" for i, c in enumerate("rgb"))]
    chain.append("format=yuv420p")
    names = plan.pieces()
    spans = {"head": (0, plan.head_d), "body": (plan.head_d, plan.head_d + plan.body),
             "tail": (plan.head_d + plan.body, plan.kept)}
    graph = "[0:v]" + ",".join(chain)
    if len(names) == 1:
        graph += "[pbody]"
    else:
        graph += f",split={len(names)}" + "".join(f"[s{p}]" for p in names)
        for p in names:
            a, b = spans[p]
            graph += f";[s{p}]trim=start_frame={a}:end_frame={b},setpts=PTS-STARTPTS[p{p}]"
    args = ["-i", str(src), "-filter_complex", graph]
    for p in names:
        a, b = spans[p]
        args += ["-map", f"[p{p}]", "-an", "-frames:v", str(b - a), *piece_encoder_args(encoder, fps), str(outs[p])]
    return args


def dissolve_args(tail: Path, head: Path, out: Path, width: int, height: int, fps: int, d_frames: int,
                  encoder: str) -> list[str]:
    """ffmpeg arguments for one dissolve seam: the d_frames-frame tail of clip k-1 fades into the d_frames-frame
    head of clip k (a frame-by-frame blend whose weight moves from A to B) -> one d_frames-frame piece, encoded
    like the others. blend pairs frame i with frame i, so the piece has exactly d_frames frames on every ffmpeg
    build (xfade counted 11 or 12 depending on the version)."""
    for name, v in (("width", width), ("height", height), ("fps", fps), ("d_frames", d_frames)):
        _pos_int(name, v)
    prep = f"scale={width}:{height},setsar=1,format=yuv420p,setpts=PTS-STARTPTS"
    w = f"(N+1)/{d_frames + 1}"  # frame i of d: weight of B is (i+1)/(d+1), never fully A or fully B
    graph = (f"[0:v]{prep}[a];[1:v]{prep}[b];"
             f"[a][b]blend=all_expr=A*(1-{w})+B*{w}:shortest=1,format=yuv420p[v]")
    return ["-i", str(tail), "-i", str(head), "-filter_complex", graph, "-map", "[v]", "-an",
            "-frames:v", str(d_frames), *piece_encoder_args(encoder, fps), str(out)]


def concat_list(pieces: Sequence[Path], frames: Sequence[int] | None = None, fps: int | None = None) -> str:
    """The concat demuxer list: `file 'name.mp4'` lines with BARE file names (the list is written in the same
    directory as the pieces, so there are no drive letters, backslashes or quotes to escape, and no user text).
    Write it as bytes (`path.write_bytes(text.encode("ascii"))`) so Windows never turns the newlines into CRLF.
    Raises ValueError for pieces in different directories or names outside [A-Za-z0-9._-]."""
    if not pieces:
        raise ValueError("no pieces to join")
    parents = {Path(p).parent for p in pieces}
    if len(parents) != 1:
        raise ValueError("every piece must be in one directory")
    if frames is not None:
        # Each piece's exact length, so the next piece starts right after its last frame. Without it the demuxer
        # trusts the mp4's own duration, which misses the last frame's duration, and ffmpeg 7.1 then drops one frame
        # per join (two 28-frame pieces decoded as 54 frames). Rounded up to the microsecond: never an overlap.
        _pos_int("fps", fps)
        if len(frames) != len(pieces) or any(not isinstance(f, int) or isinstance(f, bool) or f < 1 for f in frames):
            raise ValueError("one positive frame count per piece")
    lines = ["ffconcat version 1.0"]
    for i, p in enumerate(pieces):
        name = Path(p).name
        if not _SAFE_NAME.match(name):
            raise ValueError("unsafe piece file name")
        lines.append(f"file '{name}'")
        if frames is not None:
            lines.append(f"duration {math.ceil(frames[i] * 1_000_000 / fps) / 1_000_000:.6f}")
    return "\n".join(lines) + "\n"


def video_kbps(seconds: float, max_bytes: int = MAX_VIDEO_BYTES) -> int:
    """The final video bitrate for a video of this length: 85 % of the byte limit (`max_bytes`: a story's 50 MiB by
    default, a script's 200 MiB) spread over the length, minus the 128 kb/s audio, capped at 6000 and floored at
    800 kb/s. Story: 10 s -> 6000, 60 s -> 5813, 180 s -> 1852. Script (200 MiB): 720 s -> 1852."""
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("seconds must be > 0")
    _pos_int("max_bytes", max_bytes)
    budget = math.floor(max_bytes * SIZE_HEADROOM * 8 / seconds / 1000) - AUDIO_KBPS
    return max(MIN_KBPS, min(MAX_KBPS, budget))


def final_encoder_args(encoder: str, fps: int, kbps: int) -> list[str]:
    _check_encoder(encoder)
    _pos_int("fps", fps)
    _pos_int("kbps", kbps)
    if encoder == "libx264":
        return ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(FINAL_CRF), "-maxrate", f"{kbps}k",
                "-bufsize", f"{kbps}k", "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p",
                "-g", str(2 * fps)]
    return ["-c:v", encoder, "-b:v", f"{kbps}k", "-maxrate", f"{kbps}k", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]


def final_args(list_file: Path, audio: Path | None, out: Path, frames: int, fps: int, kbps: int, encoder: str,
               grain: int = 0, *, max_s: int = MAX_DURATION_S) -> tuple[list[str], int]:
    """ffmpeg arguments for the final encode, plus the frame count it writes (capped at max_s * fps: a story's
    MAX_DURATION_S by default, a script's SCRIPT_MAX_S).

    One video input (the concat list, read with `-f concat -safe 0`), timestamps rebuilt as N/fps, a constant
    `-r fps`. With `audio` (the voiceover wav): 48 kHz mono AAC 128k, padded with silence when shorter than the
    video, cut at the video's end when longer. Without it the mp4 has no audio stream (-an); clip audio is never
    mapped. `grain` is kept only for the planned signature and must be 0 (no film grain, no grade: decision R9)."""
    _pos_int("frames", frames)
    _pos_int("fps", fps)
    _pos_int("max_s", max_s)
    if grain != 0:
        raise ValueError("film grain is off for stories")
    n = min(frames, max_s * fps)
    args = ["-f", "concat", "-safe", "0", "-i", str(list_file)]
    if audio is not None:
        args += ["-i", str(audio)]
    graph = f"[0:v]setpts=N/{fps}/TB,format=yuv420p[v]"
    if audio is not None:
        graph += (f";[1:a]aresample={AUDIO_RATE},aformat=sample_rates={AUDIO_RATE}:channel_layouts=mono,apad,"
                  f"atrim=0:{_fmt(n / fps)},asetpts=PTS-STARTPTS[a]")
    args += ["-filter_complex", graph, "-map", "[v]"]
    if audio is not None:
        args += ["-map", "[a]", "-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-ar", str(AUDIO_RATE), "-ac", "1"]
    else:
        args += ["-an"]
    args += ["-frames:v", str(n), "-r", str(fps), *final_encoder_args(encoder, fps, kbps),
             "-movflags", "+faststart", "-map_metadata", "-1", str(out)]
    return args, n
