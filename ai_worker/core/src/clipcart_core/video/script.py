"""Story scripts (videos.kind "script", "New video from a story"): the stored plan, the scene lengths and segments,
the 12-minute cut and the one audio timeline (pure: no I/O, no subprocess).

The web parses the story (apps/web/src/lib/script-parse.ts), plans the shots and stores ids only:
  videos.scenes          [{line, kind dialogue|action, speaker (cast index|null), text, direction, place (index),
                           shot single|wide, setup (index), cast (indices in the shot)}]
  videos.settings.script {v:1, aspect, style, places[], narrator {voice}|null, cast[{name, description, gender,
                           voice, image {kind:"generation_image",generationId,imageId} |
                           {kind:"character_photo",characterId,photoId}}], setups[{generationId, shot, place,
                           cast}], plannedCut {line, lines}|null}
The worker (clipcart_local.script_job) re-validates that shape here (parse_script) and renders every scene: its
setup's keyframe -> LTX segments of at most SEGMENT_FRAMES at SCRIPT_FPS -> lip-sync of the speaker -> one part;
then the story joins (clipcart_core.video.joins) and timeline_audio make the final mp4.

Scene length: a scene lasts as long as its speech plus LEAD_S before and TAIL_S after it, plus the trims that the
joins cut at both seams, and never less than SCRIPT_MIN_SCENE_S (scene_seconds). It is rendered as SEGMENT_FRAMES-sized
LTX segments (8k+1 frames each); a later segment starts on the previous one's last frame, whose copy is dropped
(segment_frames, scene_frames).

Contract with the web app (apps/web/src/lib/script-schemas.ts; a contract test checks them): SCRIPT_MAX_S,
SCRIPT_MAX_SCENES, SCRIPT_MAX_SETUPS, SCRIPT_MAX_CAST, SCRIPT_TEXT_MAX, SCRIPT_MAX_LINES, SCRIPT_LINE_MAX,
SCRIPT_DESC_MAX, SCRIPT_NAME_MAX, SCRIPT_MAX_VIDEO_BYTES, SCRIPT_FPS, SEGMENT_FRAMES, SCENE_PARALLEL, LEAD_S,
TAIL_S, SCRIPT_KEYFRAME_PACK, SCRIPT_CAST_PACK, SCRIPT_SCENE_TEXT_MAX, SCRIPT_STYLE_MAX, SCRIPT_MIN_SCENE_S,
SCRIPT_SEAM_S, SCRIPT_PAD_S, SHOTS, KINDS, GENDERS, ASPECTS, MODELS, SCRIPT_13B_MAX_S, SCRIPT_25_MAX_S.

Video models (settings.script.model, the form's dropdown; missing = ltx_2b): each has its own longest video
(MODEL_MAX_S) and video engine (MODEL_ENGINE: ltx_13b -> ltx13_modal, ltx_2_5 -> ltx25_modal, ltx_2b the
configured engine).

Privacy: the story text, names, descriptions and places never reach argv or logs; the prompt goes to the video
engine only.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import re
import wave
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

import numpy as np

from clipcart_core.talking.voices import NARRATOR_VOICE, VOICES
from clipcart_core.video.api import SCRIPT_MAX_VIDEO_BYTES  # noqa: F401  (part of this module's contract)
from clipcart_core.video.joins import REQUIRED_FILTERS as JOIN_FILTERS
from clipcart_core.video.joins import piece_encoder_args, seam_frames
from clipcart_core.video.story import AUDIO_RATE, SEAM_S, TRIM_S, compose

SCRIPT_MAX_S: Final[int] = 720  # == the script branch of the videos duration_s CHECK (2..720)
SCRIPT_MAX_SCENES: Final[int] = 160
MODELS: Final[tuple[str, ...]] = ("ltx_2b", "ltx_13b", "ltx_2_5")
DEFAULT_MODEL: Final[str] = "ltx_2b"
SCRIPT_13B_MAX_S: Final[int] = 60
SCRIPT_25_MAX_S: Final[int] = 60
MODEL_MAX_S: Final[dict[str, int]] = {"ltx_2b": SCRIPT_MAX_S, "ltx_13b": SCRIPT_13B_MAX_S, "ltx_2_5": SCRIPT_25_MAX_S}
# a model not here uses the configured engine
MODEL_ENGINE: Final[dict[str, str]] = {"ltx_13b": "ltx13_modal", "ltx_2_5": "ltx25_modal"}
SCRIPT_MAX_SETUPS: Final[int] = 36  # == story.MAX_SCENES: keyframes the GPU pool makes per video
SCRIPT_MAX_CAST: Final[int] = 8
SCRIPT_TEXT_MAX: Final[int] = 30000  # code points of the raw story (videos.prompt)
SCRIPT_MAX_LINES: Final[int] = 2000
SCRIPT_LINE_MAX: Final[int] = 200  # an action chunk, a place
SCRIPT_DESC_MAX: Final[int] = 200  # a character description, a direction
SCRIPT_NAME_MAX: Final[int] = 40
SCRIPT_SCENE_TEXT_MAX: Final[int] = 600  # one scene's stored text (the web splits longer lines at sentence ends)
SCRIPT_STYLE_MAX: Final[int] = 200
SCRIPT_FPS: Final[int] = 25
SEGMENT_FRAMES: Final[int] = 161  # one LTX call at most (8k+1)
SCENE_PARALLEL: Final[int] = 3  # scenes rendered at the same time by one script job
LEAD_S: Final[float] = 0.35  # silence before a scene's speech
TAIL_S: Final[float] = 0.45  # after it
SCRIPT_MIN_SCENE_S: Final[float] = 5.0  # a scene with little or no speech still lasts this long
SCRIPT_SEAM_S: Final[float] = SEAM_S  # a seam in the web's length estimate (0.5 s); real_cut counts real frames
SCRIPT_PAD_S: Final[float] = TRIM_S  # the trim the joins cut at each end of a scene (0.25 s)
SCRIPT_KEYFRAME_PACK: Final[str] = "video:scenes"
SCRIPT_CAST_PACK: Final[str] = "video:cast"
SHOTS: Final[tuple[str, ...]] = ("single", "wide")  # "two" may come later
KINDS: Final[tuple[str, ...]] = ("dialogue", "action")
GENDERS: Final[tuple[str, ...]] = ("female", "male", "neutral")
ASPECTS: Final[tuple[str, ...]] = ("landscape", "portrait", "square")
IMAGE_KINDS: Final[tuple[str, ...]] = ("generation_image", "character_photo")
SETTINGS_VERSION: Final[int] = 1
REQUIRED_FILTERS: Final[frozenset[str]] = JOIN_FILTERS | {"concat"}  # the joins' filters + the segment join
PART_STATUS: Final[dict[str, str]] = {"ok": "o", "weak": "w", "fallback": "f"}  # a part's name letter per status
PART_LIPSYNC: Final[dict[str, str]] = {"synced": "s", "plain": "p", "none": "n"}

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")


@dataclass(frozen=True)
class ImageRef:
    """A cast member's picture: a generation image (an AI portrait or any of the user's images) or an accepted
    character photo. Ids only: the worker reads the storage key from the live row, scoped to the video's user."""

    kind: str
    generation_id: str | None = None
    image_id: str | None = None
    character_id: str | None = None
    photo_id: str | None = None


@dataclass(frozen=True)
class CastMember:
    name: str
    description: str
    gender: str
    voice: str
    image: ImageRef


@dataclass(frozen=True)
class Setup:
    """One keyframe (a generation in the video's pack): every scene of this setup starts from its image."""

    generation_id: str
    shot: str
    place: int
    cast: tuple[int, ...]


@dataclass(frozen=True)
class ScriptScene:
    line: int  # 1-based line of the story it came from
    kind: str  # dialogue | action
    speaker: int | None  # cast index; None = the narrator / an off-screen voice
    text: str  # what is said (dialogue) or what happens (action)
    direction: str
    place: int
    shot: str
    setup: int
    cast: tuple[int, ...]  # cast indices in the shot


@dataclass(frozen=True)
class ScriptPlan:
    """videos.settings.script, parsed."""

    aspect: str
    style: str
    places: tuple[str, ...]
    narrator_voice: str | None
    cast: tuple[CastMember, ...]
    setups: tuple[Setup, ...]
    planned_cut: tuple[int, int] | None  # (line, lines)
    model: str = DEFAULT_MODEL

    @property
    def max_s(self) -> int:
        """The longest video of this plan's model (seconds)."""
        return MODEL_MAX_S[self.model]


# ------------------------------------------------------------------ parsing (videos.scenes + settings.script)
def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _uuid(v: Any, what: str) -> str:
    if not isinstance(v, str) or not _UUID.match(v):
        raise ValueError(f"{what} must be a uuid")
    return v


def _text(v: Any, what: str, lo: int, hi: int) -> str:
    if v is None and lo == 0:
        return ""
    if not isinstance(v, str) or not lo <= len(v) <= hi or (lo and not v.strip()):
        raise ValueError(f"{what} must be {lo}-{hi} characters")
    return v


def _index(v: Any, n: int, what: str) -> int:
    if not _is_int(v) or not 0 <= v < n:
        raise ValueError(f"{what} is out of range")
    return v


def _indices(v: Any, n: int, what: str) -> tuple[int, ...]:
    if not isinstance(v, list) or len(v) > SCRIPT_MAX_CAST:
        raise ValueError(f"{what} must be a list")
    out = tuple(_index(i, n, what) for i in v)
    if len(set(out)) != len(out):
        raise ValueError(f"{what} repeats a cast member")
    return out


def _image(raw: Any, what: str) -> ImageRef:
    if not isinstance(raw, Mapping):
        raise ValueError(f"{what}.image must be an object")
    kind = raw.get("kind")
    if kind == "generation_image":
        return ImageRef(kind, generation_id=_uuid(raw.get("generationId"), f"{what}.image.generationId"),
                        image_id=_uuid(raw.get("imageId"), f"{what}.image.imageId"))
    if kind == "character_photo":
        return ImageRef(kind, character_id=_uuid(raw.get("characterId"), f"{what}.image.characterId"),
                        photo_id=_uuid(raw.get("photoId"), f"{what}.image.photoId"))
    raise ValueError(f"{what}.image.kind is unknown")


def parse_plan(settings: Any) -> ScriptPlan:
    """videos.settings -> ScriptPlan (settings.script). Raises ValueError on any shape, limit or index problem."""
    raw = settings.get("script") if isinstance(settings, Mapping) else None
    if not isinstance(raw, Mapping):
        raise ValueError("settings.script must be an object")
    if raw.get("v") != SETTINGS_VERSION or isinstance(raw.get("v"), bool):
        raise ValueError("unknown settings.script version")
    aspect = raw.get("aspect")
    if aspect not in ASPECTS:
        raise ValueError("unknown aspect")
    style = _text(raw.get("style"), "style", 0, SCRIPT_STYLE_MAX)
    places_raw = raw.get("places")
    if places_raw is None:
        places_raw = []
    if not isinstance(places_raw, list) or len(places_raw) > SCRIPT_MAX_SCENES:
        raise ValueError("places must be a list")
    places = tuple(_text(p, "place", 0, SCRIPT_LINE_MAX) for p in places_raw) or ("",)  # no @ line: one place
    narrator = raw.get("narrator")
    if narrator is None:
        narrator_voice = None
    elif isinstance(narrator, Mapping) and narrator.get("voice") in VOICES:
        narrator_voice = str(narrator["voice"])
    else:
        raise ValueError("narrator must be null or {voice}")
    cast_raw = raw.get("cast")
    if not isinstance(cast_raw, list) or len(cast_raw) > SCRIPT_MAX_CAST:
        raise ValueError(f"cast must be a list of 0-{SCRIPT_MAX_CAST}")
    cast = []
    for i, c in enumerate(cast_raw):
        what = f"cast {i + 1}"
        if not isinstance(c, Mapping):
            raise ValueError(f"{what} must be an object")
        gender, voice = c.get("gender"), c.get("voice")
        if gender not in GENDERS:
            raise ValueError(f"{what}: unknown gender")
        if voice not in VOICES:
            raise ValueError(f"{what}: unknown voice")
        cast.append(CastMember(_text(c.get("name"), f"{what} name", 1, SCRIPT_NAME_MAX),
                               _text(c.get("description"), f"{what} description", 0, SCRIPT_DESC_MAX),
                               str(gender), str(voice), _image(c.get("image"), what)))
    setups_raw = raw.get("setups")
    if not isinstance(setups_raw, list) or not 1 <= len(setups_raw) <= SCRIPT_MAX_SETUPS:
        raise ValueError(f"setups must be a list of 1-{SCRIPT_MAX_SETUPS}")
    setups = []
    for i, s in enumerate(setups_raw):
        what = f"setup {i + 1}"
        if not isinstance(s, Mapping):
            raise ValueError(f"{what} must be an object")
        if s.get("shot") not in SHOTS:
            raise ValueError(f"{what}: unknown shot")
        setups.append(Setup(_uuid(s.get("generationId"), f"{what} generationId"), str(s["shot"]),
                            _index(s.get("place"), len(places), f"{what} place"),
                            _indices(s.get("cast"), len(cast), f"{what} cast")))
    cut = raw.get("plannedCut")
    planned_cut = None
    if cut is not None:
        if not isinstance(cut, Mapping) or not all(_is_int(cut.get(k)) and cut.get(k) >= 1 for k in ("line", "lines")):
            raise ValueError("plannedCut must be null or {line, lines}")
        planned_cut = (int(cut["line"]), int(cut["lines"]))
    model = raw.get("model", DEFAULT_MODEL)
    if model not in MODELS:
        raise ValueError("unknown model")
    return ScriptPlan(str(aspect), style.strip(), places, narrator_voice, tuple(cast), tuple(setups), planned_cut,
                      str(model))


def parse_scenes(raw: Any, plan: ScriptPlan) -> list[ScriptScene]:
    """videos.scenes of a script -> scenes. Raises ValueError unless it is a list of 1..SCRIPT_MAX_SCENES objects
    whose indices all point into `plan` (speaker and cast into plan.cast, place into plan.places, setup into
    plan.setups), with a known kind and shot, a text of 1..SCRIPT_SCENE_TEXT_MAX code points and a direction of
    0..SCRIPT_DESC_MAX. Lines never go back."""
    if not isinstance(raw, list) or not 1 <= len(raw) <= SCRIPT_MAX_SCENES:
        raise ValueError(f"scenes must be a list of 1-{SCRIPT_MAX_SCENES}")
    out: list[ScriptScene] = []
    n_cast = len(plan.cast)
    prev_line = 1
    for i, s in enumerate(raw):
        what = f"scene {i + 1}"
        if not isinstance(s, Mapping):
            raise ValueError(f"{what} must be an object")
        line, kind, shot = s.get("line"), s.get("kind"), s.get("shot")
        if not _is_int(line) or not prev_line <= line <= SCRIPT_MAX_LINES:
            raise ValueError(f"{what}: bad line")
        if kind not in KINDS:
            raise ValueError(f"{what}: unknown kind")
        if shot not in SHOTS:
            raise ValueError(f"{what}: unknown shot")
        speaker = s.get("speaker")
        if speaker is not None:
            speaker = _index(speaker, n_cast, f"{what} speaker")
        text = _text(s.get("text"), f"{what} text", 1, SCRIPT_SCENE_TEXT_MAX)
        out.append(ScriptScene(int(line), str(kind), speaker, text,
                               _text(s.get("direction"), f"{what} direction", 0, SCRIPT_DESC_MAX).strip(),
                               _index(s.get("place"), len(plan.places), f"{what} place"), str(shot),
                               _index(s.get("setup"), len(plan.setups), f"{what} setup"),
                               _indices(s.get("cast"), n_cast, f"{what} cast")))
        prev_line = int(line)
    return out


def parse_script(scenes: Any, settings: Any) -> tuple[list[ScriptScene], ScriptPlan]:
    plan = parse_plan(settings)
    return parse_scenes(scenes, plan), plan


# ------------------------------------------------------------------ who speaks, who is seen
def voice_of(scene: ScriptScene, plan: ScriptPlan) -> str | None:
    """The voice that speaks this scene, or None for a silent scene. Dialogue: the speaker's voice; an off-screen
    voice (no speaker) takes the narrator's, else NARRATOR_VOICE. Action: the narrator reads it when there is one."""
    if scene.kind == "dialogue":
        if scene.speaker is not None:
            return plan.cast[scene.speaker].voice
        return plan.narrator_voice or NARRATOR_VOICE
    return plan.narrator_voice


def on_screen_speaker(scene: ScriptScene) -> int | None:
    """The cast index whose lips must move: a dialogue scene whose speaker is in the shot."""
    if scene.kind == "dialogue" and scene.speaker is not None and scene.speaker in scene.cast:
        return scene.speaker
    return None


def scene_prompt(scene: ScriptScene, plan: ScriptPlan) -> str:
    """The video-model prompt of one scene: who is in the shot (their descriptions), what they do (talking with
    the direction, or the action line), the place and the style. Spoken words never go into it (a model would draw
    them as text)."""
    people = [plan.cast[i].description or "a person" for i in scene.cast]
    if scene.kind == "dialogue":
        doing = [scene.direction, "talking" if on_screen_speaker(scene) is not None else "listening"]
    else:
        doing = [scene.text, scene.direction]
    return compose([*people, *doing, plan.places[scene.place], plan.style, "natural subtle motion, cinematic"])


def keyframe_fallback(scene: ScriptScene, plan: ScriptPlan, ready: Mapping[int, Any]) -> tuple[str, int] | None:
    """Where a scene starts when its setup's keyframe failed or is missing (`ready`: setup index -> its image, for
    the setups that have one): a single shot -> that member's portrait; any other shot -> the last earlier ready
    setup in the same place, else the first cast member's portrait. ("setup", i) | ("portrait", i) | None."""
    setup = plan.setups[scene.setup]
    if setup.shot == "single" and setup.cast:
        return ("portrait", setup.cast[0])
    for i in range(scene.setup - 1, -1, -1):
        if i in ready and plan.setups[i].place == setup.place:
            return ("setup", i)
    return ("portrait", 0) if plan.cast else None


# ------------------------------------------------------------------ lengths, segments, the 12-minute cut
def trim_s(fps: int = SCRIPT_FPS) -> float:
    """What the joins really trim at each cut/dissolve seam, in seconds (6 frames = 0.24 s at 25 fps)."""
    return max(1, round(TRIM_S * fps)) / fps


def speech_offset_s(fps: int = SCRIPT_FPS) -> float:
    """Where a scene's speech starts, counted from its clip's frame 0: the head trim, then LEAD_S."""
    return trim_s(fps) + LEAD_S


def scene_seconds(speech_ms: int) -> float:
    """A scene's rendered length: LEAD + speech + TAIL plus a trim at both ends, at least SCRIPT_MIN_SCENE_S (the
    web's sceneSeconds with the measured speech instead of the 14-characters-a-second estimate)."""
    if not _is_int(speech_ms) or speech_ms < 0:
        raise ValueError("speech_ms must be an int >= 0")
    return max(SCRIPT_MIN_SCENE_S, LEAD_S + speech_ms / 1000 + TAIL_S + 2 * SCRIPT_PAD_S)


def segment_frames(speech_ms: int, fps: int = SCRIPT_FPS) -> list[int]:
    """The LTX segments of one scene: as few as possible, all of the same 8k+1 length (<= SEGMENT_FRAMES), so that
    their frames minus the copied first frame of every later segment cover scene_seconds."""
    need = math.ceil(scene_seconds(speech_ms) * fps - 1e-9)
    n = max(1, math.ceil((need - 1) / (SEGMENT_FRAMES - 1)))
    new = math.ceil((need - 1) / n)  # frames each segment adds after its first one
    per = 8 * math.ceil(new / 8) + 1
    return [min(per, SEGMENT_FRAMES)] * n


def scene_frames(speech_ms: int, fps: int = SCRIPT_FPS) -> int:
    """The frames of a whole scene once its segments are joined (each later segment's first frame dropped)."""
    segs = segment_frames(speech_ms, fps)
    return sum(segs) - (len(segs) - 1)


def real_cut(frames: Sequence[int], fps: int = SCRIPT_FPS, max_s: int = SCRIPT_MAX_S) -> int:
    """How many scenes fit in max_s once their speech is measured: walk the scenes adding the frames each keeps on
    the joined timeline (its frames minus the joins' trim at both ends, exactly as joins.plan_clips cuts them; a
    dissolve only makes the timeline shorter) and stop before the first that would pass max_s x fps frames. At least
    one scene."""
    trim, _ = seam_frames(fps)
    total = 0
    for k, f in enumerate(frames):
        total += f - 2 * trim
        if total > max_s * fps:
            return max(1, k)
    return len(frames)


def planned_joins(scenes: Sequence[ScriptScene]) -> list[str]:
    """The seam before each scene: a cut inside a place, a dissolve where the place changes, never a continue
    (each scene has its own clip; scene 1 is a cut)."""
    return ["cut" if k == 0 or s.place == scenes[k - 1].place else "dissolve" for k, s in enumerate(scenes)]


def segments_args(paths: Sequence[Any], frames: Sequence[int], fps: int, out: Any,
                  encoder: str) -> tuple[list[str], int]:
    """ffmpeg arguments (after the global options) that join one scene's LTX segments into one clip, plus its frame
    count: every later segment drops its first frame (a copy of the previous segment's last one), timestamps are
    rebuilt as N/fps, encoded like the join's pieces (joins.piece_encoder_args). Argv holds only ints, fixed filter
    names and the tmp paths."""
    if len(paths) < 2 or len(frames) != len(paths):
        raise ValueError("need two or more segments, one frame count each")
    for f in frames:
        if not _is_int(f) or f < 2:
            raise ValueError("segment frames must be ints >= 2")
    if not _is_int(fps) or fps <= 0:
        raise ValueError("fps must be a positive int")
    total = sum(frames) - (len(frames) - 1)
    chains = [f"[{i}:v]{'trim=start_frame=1,' if i else ''}setpts=PTS-STARTPTS[s{i}]" for i in range(len(paths))]
    graph = ";".join(chains) + ";" + "".join(f"[s{i}]" for i in range(len(paths))) + (
        f"concat=n={len(paths)}:v=1:a=0,setpts=N/{fps}/TB,format=yuv420p[v]")
    args: list[str] = []
    for p in paths:
        args += ["-i", str(p)]
    args += ["-filter_complex", graph, "-map", "[v]", "-an", "-frames:v", str(total),
             *piece_encoder_args(encoder, fps), str(out)]
    return args, total


def part_hash(spec: Mapping[str, Any]) -> str:
    """16 hex digits that name one scene's rendered part (resume after a retry): a sha256 of everything that
    shapes the clip (scene, keyframe image id, seed, voice, text, frames, engine versions). The text is hashed,
    never stored or logged."""
    blob = json.dumps(spec, sort_keys=True, ensure_ascii=True, separators=(",", ":"), default=str)
    return hashlib.sha256(blob.encode("ascii")).hexdigest()[:16]


# ------------------------------------------------------------------ audio
def read_wav(data: bytes) -> tuple[np.ndarray, int]:
    """A 16-bit PCM wav (mono or stereo) -> (mono float32 samples in -1..1, sample rate). Raises ValueError."""
    try:
        with wave.open(io.BytesIO(data), "rb") as w:
            ch, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
            pcm = w.readframes(w.getnframes())
    except (wave.Error, EOFError) as exc:
        raise ValueError("not a wav") from exc
    if width != 2 or ch not in (1, 2) or rate <= 0:
        raise ValueError("expected 16-bit PCM mono or stereo")
    a = np.frombuffer(pcm[: len(pcm) // (2 * ch) * 2 * ch], dtype="<i2").astype(np.float32) / 32768.0
    return (a.reshape(-1, ch).mean(axis=1) if ch == 2 else a), rate


def resample(samples: np.ndarray, rate: int, to: int = AUDIO_RATE) -> np.ndarray:
    """Linear resampling (speech only: plenty for a voice track)."""
    if rate == to or samples.size == 0:
        return samples.astype(np.float32)
    n = max(1, round(samples.size * to / rate))
    x = np.arange(n, dtype=np.float64) * (rate / to)
    return np.interp(x, np.arange(samples.size), samples).astype(np.float32)


def wav_bytes(samples: np.ndarray, rate: int) -> bytes:
    """Mono float samples (-1..1) -> a 16-bit PCM wav."""
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(pcm)
    return buf.getvalue()


def padded(samples: np.ndarray, rate: int, offset_s: float, total_s: float) -> np.ndarray:
    """The speech placed `offset_s` into a silent track of total_s (the lip-sync input: same length as the clip,
    the speech exactly where the final timeline will play it). Speech past the end is cut."""
    n = max(1, round(total_s * rate))
    out = np.zeros(n, dtype=np.float32)
    start = min(n, max(0, round(offset_s * rate)))
    part = samples[: n - start]
    out[start:start + part.size] = part
    return out


def clip_starts(plans: Sequence[Any]) -> list[int]:
    """Where each clip's frame 0 lands on the final timeline (frames; the first is negative: its head is trimmed).
    The timeline is body_0, [dissolve_1], body_1, ...; a clip's first kept frame starts its dissolve piece, or its
    body when there is none (joins.plan_clips)."""
    out, pos = [], 0
    for p in plans:
        out.append(pos - p.head_trim)
        pos += p.head_d + p.body
    return out


def timeline_audio(plans: Sequence[Any], placements: Sequence[np.ndarray | None], fps: int, total_frames: int,
                   offset_s: float, rate: int = AUDIO_RATE) -> np.ndarray:
    """The one voice track of a script (mono float32 at `rate`, exactly total_frames / fps long): each clip's
    speech (already at `rate`; None = silent) starts offset_s after that clip's frame 0 (clip_starts). Overlaps
    are summed and clipped (LEAD + TAIL is longer than a dissolve, so they do not happen in practice). Never goes
    through check_wav: 12 minutes at 48 kHz is far over its 16 MiB rule."""
    if len(placements) != len(plans):
        raise ValueError("one placement per clip")
    n = round(total_frames / fps * rate)
    out = np.zeros(n, dtype=np.float32)
    for start, speech in zip(clip_starts(plans), placements, strict=True):
        if speech is None or speech.size == 0:
            continue
        at = round((start / fps + offset_s) * rate)
        lo, hi = max(0, at), min(n, at + speech.size)
        if hi > lo:
            out[lo:hi] += speech[lo - at:hi - at]
    return np.clip(out, -1.0, 1.0)
