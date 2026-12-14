"""Story mode: 2-6 scenes (one still image + a motion line + a camera each) rendered by the video engine one by
one, then joined into one mp4 with short crossfades, with an optional voiceover laid over the whole story.

Pure helpers only (no I/O): the scene list parser, the length rules and the ffmpeg join command. The worker
(clipcart_local.story_job) renders the clips, runs the command and does everything around it.

Contract with the web app (apps/web/src/lib/story-schemas.ts, the 0017 migration CHECKs and docs/api/openapi.yaml;
a contract test checks them): MIN_SCENES, MAX_SCENES, CLIP_S, CROSSFADE_S, MOTION_MAX, VOICEOVER_MAX and
duration_s().

Argument rule (security): the join argv holds only numbers formatted by _fmt(), fixed filter names and paths inside
the run's tmp dir. The motion lines and the voiceover script never reach argv or logs.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from clipcart_core.video.api import CAMERAS

MIN_SCENES: Final[int] = 2
MAX_SCENES: Final[int] = 6
CLIP_S: Final[int] = 4  # every scene is one 4 s clip (an animate duration, its default)
CROSSFADE_S: Final[float] = 0.4  # each join overlaps the two clips by this much
MOTION_MAX: Final[int] = 200  # code points per scene's motion line
VOICEOVER_MAX: Final[int] = 500  # code points; == the story branch of the videos.prompt CHECK (stored in prompt)
MAX_DURATION_S: Final[int] = 40  # == the story branch of the videos duration_s CHECK (2..40)
MIN_DURATION_S: Final[int] = 2
AUDIO_RATE: Final[int] = 48000
VIDEO_MAXRATE: Final[str] = "6M"  # 40 s at 6 Mb/s stays well under the 50 MiB mp4 limit
VIDEO_BUFSIZE: Final[str] = "12M"

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")


@dataclass(frozen=True)
class Scene:
    """One scene as stored in videos.scenes (ids only, never a storage key: the worker reads the key from the
    live row, scoped to the video's user)."""

    generation_id: str
    image_id: str
    motion: str
    camera: str = "auto"


def _uuid(value: Any, what: str) -> str:
    if not isinstance(value, str) or not _UUID.match(value):
        raise ValueError(f"{what} must be a uuid")
    return value


def parse_scenes(raw: Any) -> list[Scene]:
    """videos.scenes -> scenes. Raises ValueError unless it is a list of MIN_SCENES..MAX_SCENES objects, each with
    uuid generationId and imageId, a motion of 1..MOTION_MAX code points and a known camera (default auto)."""
    if not isinstance(raw, list) or not MIN_SCENES <= len(raw) <= MAX_SCENES:
        raise ValueError(f"scenes must be a list of {MIN_SCENES}-{MAX_SCENES}")
    out = []
    for i, s in enumerate(raw):
        if not isinstance(s, Mapping):
            raise ValueError(f"scene {i + 1} must be an object")
        motion = s.get("motion")
        if not isinstance(motion, str) or not 1 <= len(motion) <= MOTION_MAX or not motion.strip():
            raise ValueError(f"scene {i + 1}: motion must be 1-{MOTION_MAX} characters")
        camera = s.get("camera", "auto")
        if not isinstance(camera, str) or camera not in CAMERAS:
            raise ValueError(f"scene {i + 1}: unknown camera")
        out.append(Scene(_uuid(s.get("generationId"), "generationId"), _uuid(s.get("imageId"), "imageId"), motion,
                         camera))
    return out


def story_seconds(n: int, clip_s: float = CLIP_S, fade_s: float = CROSSFADE_S) -> float:
    """The joined length of n clips of clip_s seconds: each of the n-1 joins overlaps two clips by fade_s."""
    return n * clip_s - (n - 1) * fade_s


def duration_s(n: int) -> int:
    """videos.duration_s of an n-scene story (the planned length rounded up): 2 scenes = 8 s, 6 scenes = 22 s."""
    return max(MIN_DURATION_S, min(MAX_DURATION_S, math.ceil(story_seconds(n) - 1e-9)))


def _fmt(x: float) -> str:
    """A non-negative number with at most 3 decimals and no exponent (the only numbers in the filter graph)."""
    if not math.isfinite(x) or x < 0:
        raise ValueError("filter numbers must be finite and >= 0")
    return f"{x:.3f}".rstrip("0").rstrip(".") or "0"


def offsets(durations_s: Sequence[float], fade_s: float = CROSSFADE_S) -> list[float]:
    """Where each crossfade starts on the output timeline: join k (1-based) starts at the sum of the first k clips
    minus k crossfades."""
    out, t = [], 0.0
    for k, d in enumerate(durations_s[:-1], start=1):
        t += float(d)
        out.append(round(t - k * fade_s, 3))
    return out


def joined_seconds(durations_s: Sequence[float], fade_s: float = CROSSFADE_S) -> float:
    return round(sum(float(d) for d in durations_s) - (len(durations_s) - 1) * fade_s, 3)


def encoder_args(encoder: str, fps: int) -> list[str]:
    """H.264 for motion (no stillimage tune), capped bitrate so the longest story stays under the size limit."""
    if encoder == "libx264":
        return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", VIDEO_MAXRATE, "-bufsize",
                VIDEO_BUFSIZE, "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]
    return ["-c:v", encoder, "-b:v", "4M", "-pix_fmt", "yuv420p", "-g", str(2 * fps)]


def join_args(clips: Sequence[Path], durations_s: Sequence[float], width: int, height: int, fps: int, out: Path, *,
              audio: Path | None = None, encoder: str = "libx264", fade_s: float = CROSSFADE_S) -> tuple[list[str], int]:
    """ffmpeg arguments (after the global options) that join `clips` in order with `fade_s` crossfades into one
    width x height, fps, yuv420p, faststart mp4, plus the frame count it writes.

    Every clip is scaled to the same size and frame rate first (xfade needs identical inputs). With `audio` (the
    voiceover wav) the track is resampled to 48 kHz mono AAC, padded with silence when it is shorter than the video
    and cut at the video's end when it is longer. Without it the mp4 has no audio stream."""
    n = len(clips)
    if n < 1 or n != len(durations_s):
        raise ValueError("one duration per clip")
    for v in (width, height, fps):
        if not isinstance(v, int) or isinstance(v, bool) or v <= 0:
            raise ValueError("width, height and fps must be positive ints")
    if any(float(d) <= fade_s for d in durations_s) and n > 1:
        raise ValueError("every clip must be longer than the crossfade")
    total = joined_seconds(durations_s, fade_s) if n > 1 else round(float(durations_s[0]), 3)
    frames = max(1, round(total * fps))
    parts = [f"[{i}:v]scale={width}:{height},setsar=1,fps={fps},format=yuv420p,settb=AVTB[v{i}]" for i in range(n)]
    last = "v0"
    for k, off in enumerate(offsets(durations_s, fade_s), start=1):
        parts.append(f"[{last}][v{k}]xfade=transition=fade:duration={_fmt(fade_s)}:offset={_fmt(off)}[x{k}]")
        last = f"x{k}"
    args: list[str] = []
    for c in clips:
        args += ["-i", str(c)]
    if audio is not None:
        args += ["-i", str(audio)]
        parts.append(f"[{n}:a]aresample={AUDIO_RATE},aformat=sample_rates={AUDIO_RATE}:channel_layouts=mono,apad,"
                     f"atrim=0:{_fmt(total)},asetpts=PTS-STARTPTS[a]")
    args += ["-filter_complex", ";".join(parts), "-map", f"[{last}]"]
    if audio is not None:
        args += ["-map", "[a]", "-c:a", "aac", "-b:a", "128k", "-ar", str(AUDIO_RATE), "-ac", "1"]
    else:
        args += ["-an"]
    args += ["-frames:v", str(frames), "-r", str(fps), *encoder_args(encoder, fps),
             "-movflags", "+faststart", "-map_metadata", "-1", str(out)]
    return args, frames
