"""Story mode: 2-36 scenes (one still keyframe + a motion line + a camera each) rendered by the video engine one by
one, then joined into one mp4 of up to 3 minutes, with an optional voiceover laid over the whole story.

Scenes are grouped into sequences (`seq`: one place, one continuous stretch of the story). The seam BEFORE each
scene is one of JOINS:
  cut       a hard cut (the default inside a sequence)
  dissolve  a 0.5 s crossfade (the default between sequences)
  continue  one continuous take: the clip starts on the previous clip's last frame and ends on its own keyframe.
            Only inside a sequence; it degrades to a cut when the engine has no end frame, when the previous clip
            did not pass its checks, or when this clip falls back to Ken Burns (effective_join).

Pure helpers only (no I/O): the scene list and look parsers, the prompt rule, the join rules and the length rules.
The coherency checks live in clipcart_core.video.coherency, the join plan and ffmpeg arguments in
clipcart_core.video.joins, the frame sampling in clipcart_core.video.frames; the worker (clipcart_local.story_job)
renders the clips and runs everything.

Contract with the web app (apps/web/src/lib/story-schemas.ts, the 0020 migration CHECKs and docs/api/openapi.yaml;
a contract test checks them): MIN_SCENES, MAX_SCENES, CLIP_S, SEAM_S, MOTION_MAX, PLACE_MAX, LOOK_MAX,
VOICEOVER_MAX, MIN_DURATION_S, MAX_DURATION_S, JOINS, duration_s() and scene_prompt() (== keyframePrompt's order).

Argument rule (security): ffmpeg argv holds only numbers formatted by _fmt()/_sfmt(), fixed filter names and paths
inside the run's tmp dir. The motion lines, places, look and the voiceover script never reach argv or logs.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

from clipcart_core.video.api import CAMERAS

MIN_SCENES: Final[int] = 2
MAX_SCENES: Final[int] = 36
CLIP_S: Final[int] = 5  # every scene is one 5 s clip (LTX 121 frames, Ken Burns 120, at 24 fps)
SEAM_S: Final[float] = 0.5  # what each seam costs the timeline on average (planned-length formula only)
MOTION_MAX: Final[int] = 200  # code points per scene's motion line
PLACE_MAX: Final[int] = 200  # code points of a sequence's "@ place" line
LOOK_MAX: Final[int] = 200  # code points of look.style and of look.outfit, each
VOICEOVER_MAX: Final[int] = 2500  # code points; == the story branch of the videos.prompt CHECK (stored in prompt)
MIN_DURATION_S: Final[int] = 2
MAX_DURATION_S: Final[int] = 180  # == the story branch of the videos duration_s CHECK (2..180) == MAX_TALKING_S
JOINS: Final[tuple[str, ...]] = ("cut", "dissolve", "continue")
DISSOLVE_S: Final[float] = 0.5  # a dissolve blends the last 0.5 s of one clip into the first 0.5 s of the next
TRIM_S: Final[float] = 0.25  # cut off each clip's settling head and snapping tail (not across a continue)
AUDIO_RATE: Final[int] = 48000

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")


@dataclass(frozen=True)
class Scene:
    """One scene as stored in videos.scenes (ids only, never a storage key: the worker reads the key from the
    live row, scoped to the video's user). `join` is the seam BEFORE this scene; `place` is its sequence's @ line."""

    generation_id: str
    image_id: str
    motion: str
    camera: str = "auto"
    seq: int = 0
    join: str = "cut"
    place: str = ""


@dataclass(frozen=True)
class Look:
    """The story-wide look from videos.settings.look, appended to every keyframe and every clip prompt."""

    style: str = ""
    outfit: str = ""


def _uuid(value: Any, what: str) -> str:
    if not isinstance(value, str) or not _UUID.match(value):
        raise ValueError(f"{what} must be a uuid")
    return value


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def parse_scenes(raw: Any) -> list[Scene]:
    """videos.scenes -> scenes. Raises ValueError unless it is a list of MIN_SCENES..MAX_SCENES objects, each with
    uuid generationId and imageId, a motion of 1..MOTION_MAX code points and a known camera (default auto).

    The sequence fields, tolerant of rows written by the pre-long-story web (no seq/join/place):
      seq    int (bool refused); missing -> the previous scene's (0 for scene 1). Scene 1 is 0; each next scene
             steps by 0 or +1.
      join   one of JOINS; missing -> "cut" for scene 1, "dissolve" after it (the old crossfade). Scene 1 is "cut".
             A "continue" across a seq change is kept here; planned_joins() turns it into a dissolve.
      place  text of 0..PLACE_MAX code points; missing or null -> "".
    """
    if not isinstance(raw, list) or not MIN_SCENES <= len(raw) <= MAX_SCENES:
        raise ValueError(f"scenes must be a list of {MIN_SCENES}-{MAX_SCENES}")
    out: list[Scene] = []
    prev_seq = 0
    for i, s in enumerate(raw):
        n = i + 1
        if not isinstance(s, Mapping):
            raise ValueError(f"scene {n} must be an object")
        motion = s.get("motion")
        if not isinstance(motion, str) or not 1 <= len(motion) <= MOTION_MAX or not motion.strip():
            raise ValueError(f"scene {n}: motion must be 1-{MOTION_MAX} characters")
        camera = s.get("camera", "auto")
        if not isinstance(camera, str) or camera not in CAMERAS:
            raise ValueError(f"scene {n}: unknown camera")
        seq = s.get("seq", prev_seq)
        if not _is_int(seq):
            raise ValueError(f"scene {n}: seq must be an int")
        if i == 0 and seq != 0:
            raise ValueError("scene 1: seq must be 0")
        if i > 0 and seq - prev_seq not in (0, 1):
            raise ValueError(f"scene {n}: seq must step by 0 or 1")
        join = s.get("join", "cut" if i == 0 else "dissolve")
        if not isinstance(join, str) or join not in JOINS:
            raise ValueError(f"scene {n}: unknown join")
        if i == 0 and join != "cut":
            raise ValueError("scene 1: join must be cut")
        place = s.get("place")
        if place is None:
            place = ""
        if not isinstance(place, str) or len(place) > PLACE_MAX:
            raise ValueError(f"scene {n}: place must be 0-{PLACE_MAX} characters")
        out.append(Scene(_uuid(s.get("generationId"), "generationId"), _uuid(s.get("imageId"), "imageId"), motion,
                         camera, seq, join, place))
        prev_seq = seq
    return out


def parse_look(settings: Any) -> Look:
    """videos.settings -> Look. Never raises: anything that is not text of 0..LOOK_MAX code points reads as ""."""
    look = settings.get("look") if isinstance(settings, Mapping) else None
    if not isinstance(look, Mapping):
        return Look()

    def text(key: str) -> str:
        v = look.get(key)
        return v.strip() if isinstance(v, str) and len(v) <= LOOK_MAX else ""

    return Look(style=text("style"), outfit=text("outfit"))


def compose(parts: Sequence[str]) -> str:
    """The one prompt rule shared with the web's keyframePrompt: trim each part, drop the blank ones, join with
    ", "."""
    return ", ".join(p.strip() for p in parts if isinstance(p, str) and p.strip())


def scene_prompt(scene: Scene, look: Look) -> str:
    """The video-model prompt of one scene: motion, place, outfit, style (the keyframe prompt has the scene line
    where this has the motion, in the same order). ltx_modal.compose_prompt then appends the camera phrase."""
    return compose([scene.motion, scene.place, look.outfit, look.style])


def planned_joins(scenes: Sequence[Scene]) -> list[str]:
    """The seam before each scene as planned: scene 1 is always "cut"; a "continue" across a seq change (which the
    web refuses, but an edited row could hold) becomes a "dissolve"."""
    out: list[str] = []
    for k, s in enumerate(scenes):
        if k == 0:
            out.append("cut")
        elif s.join == "continue" and s.seq != scenes[k - 1].seq:
            out.append("dissolve")
        else:
            out.append(s.join)
    return out


def effective_join(planned: str, *, end_frame: bool, prev_ok: bool, this_fallback: bool) -> str:
    """The seam as really made. A planned "continue" becomes a "cut" when the engine cannot condition on an end
    frame, when the previous clip did not pass (no trustworthy last frame to start from), or when this clip is a
    Ken Burns fallback. "cut" and "dissolve" never change."""
    if planned not in JOINS:
        raise ValueError("unknown join")
    if planned == "continue" and (not end_frame or not prev_ok or this_fallback):
        return "cut"
    return planned


def story_seconds(n: int, clip_s: float = CLIP_S, seam_s: float = SEAM_S) -> float:
    """The planned length of n clips: each of the n-1 seams costs seam_s on average (the trims and dissolves)."""
    return n * clip_s - (n - 1) * seam_s


def duration_s(n: int) -> int:
    """videos.duration_s of an n-scene story (the planned length rounded up, 2..180): 2 scenes = 10 s, 6 = 28 s,
    12 = 55 s, 36 = 163 s. The real length replaces it when the story finishes."""
    return max(MIN_DURATION_S, min(MAX_DURATION_S, math.ceil(story_seconds(n) - 1e-9)))


def _fmt(x: float) -> str:
    """A non-negative number with at most 3 decimals and no exponent (the only numbers in the filter graph)."""
    if not math.isfinite(x) or x < 0:
        raise ValueError("filter numbers must be finite and >= 0")
    return f"{x:.3f}".rstrip("0").rstrip(".") or "0"


def _sfmt(x: float) -> str:
    """A signed number with at most 3 decimals and no exponent ("-12.5", "3", never "-0")."""
    if not math.isfinite(x):
        raise ValueError("filter numbers must be finite")
    s = _fmt(abs(x))
    return s if s == "0" or x >= 0 else f"-{s}"
