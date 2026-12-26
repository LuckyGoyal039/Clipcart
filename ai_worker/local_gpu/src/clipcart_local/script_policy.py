"""Pure rules for story scripts (videos.kind "script", run by generate_story jobs): the time budget, the waits,
the backoff and the progress bar. No I/O.

A script job waits for its keyframes (made by the GPU pool) while it speaks every scene (one TTS call each, on the
main thread between the picture polls), cuts the story at SCRIPT_MAX_S once the speech is measured, renders the
scenes SCENE_PARALLEL at a time (LTX segments, checks, lip-sync, one stored part each), then joins them like a
story. Its deadline (script_deadline_s) grows with the scenes; the cloud media pool's MEDIA_JOB_MAX_S must cover
max_script_job_s() (a T1 test in ai_worker/worker checks the relation).

Progress (0-100, monotonic; one "preparing" stage for voices and pictures, their counters live in coherency):
  preparing 2..20 (voices + pictures done of their total), rendering 20..88 (the scenes' fractions), joining
  88..94 (stage rendering: pieces, then the final encode), uploading 95.
"""

from __future__ import annotations

import math
from typing import Final

from clipcart_core.video import script

PICTURES_WAIT_S: Final[float] = 2400.0  # the keyframes have this long to appear before the scenes fall back
PICTURE_POLL_S: Final[float] = 10.0  # one look at the keyframe rows (and a lock touch) this often
VOICES_BASE_S: Final[float] = 60.0
VOICE_PER_SCENE_S: Final[float] = 6.0  # one warm Kokoro call for a line (a few seconds), with slack
VOICE_CAP_S: Final[float] = 450.0  # one TTS call at most (kokoro_modal.REMOTE_CAP_S)
SCENE_SLOT_S: Final[float] = 240.0  # one scene per parallel slot: its LTX segments, checks, lip-sync and upload
JOIN_BASE_S: Final[float] = 120.0  # the final encode of up to 18000 frames and its probe
JOIN_PER_SCENE_S: Final[float] = 10.0  # per clip: the normalise pieces and its dissolve
POST_S: Final[int] = 120  # after the deadline: poster, upload and the finish transaction
KB_SCENE_S: Final[float] = 30.0  # a Ken Burns fallback scene plus its checks (kept back per slot still to come)
CHECK_S: Final[float] = 60.0  # one clip's checks (grey + RGB samples, faces) at most
MIN_AI_ATTEMPT_S: Final[float] = 90.0  # never start an AI render with less time than this left for it
MAX_TRIES: Final[int] = 3  # AI renders per scene: the first one plus 2 retries with a new seed
TOUCH_EVERY_S: Final[float] = 60.0  # the main thread refreshes the job lock at least this often (stale rule 900 s)
WAIT_S: Final[float] = 30.0  # the main thread wakes at least this often while scenes render
BACKOFF_S: Final[tuple[float, ...]] = (15.0, 30.0, 60.0, 120.0)  # Modal full (modal_limit) or queued too long
CPU_CHECKS: Final[int] = 2  # clip checks (ffmpeg decodes, face models) running at the same time

PREPARING: Final[int] = 2
PREPARING_END: Final[int] = 20
RENDER_START: Final[int] = 20
RENDER_END: Final[int] = 88
JOIN_END: Final[int] = 94
UPLOADING: Final[int] = 95
PIECES_SHARE: Final[float] = 0.6  # of the join band: the per-clip pieces; the final encode takes the rest


def _clamp01(f: float) -> float:
    return max(0.0, min(1.0, float(f)))


def retry_budget(n: int) -> int:
    """Extra AI renders the whole n-scene script may spend on new seeds (shared by the parallel scenes)."""
    return max(2, math.ceil(n / 4))


def join_budget_s(n: int) -> float:
    """The join of n scene clips: every clip's pieces and dissolve, then the final encode."""
    return JOIN_BASE_S + n * JOIN_PER_SCENE_S


def slots(n: int) -> int:
    """Rounds of SCENE_PARALLEL scenes needed for n scenes."""
    return math.ceil(max(0, int(n)) / script.SCENE_PARALLEL)


def script_deadline_s(n: int) -> float:
    """The soft deadline of an n-scene script: the keyframe wait, the voices, every round of parallel scenes and
    the join (160 scenes: 2400 + 1020 + 54 x 240 + 1720 = 18100 s)."""
    return PICTURES_WAIT_S + VOICES_BASE_S + n * VOICE_PER_SCENE_S + slots(n) * SCENE_SLOT_S + join_budget_s(n)


def max_script_job_s() -> int:
    """The longest a script job can run: the largest script, plus poster, upload and finish (18220 s). The cloud
    media pool's MEDIA_JOB_MAX_S must be at least this (and at least story_policy.max_story_job_s())."""
    return int(math.ceil(script_deadline_s(script.SCRIPT_MAX_SCENES))) + POST_S


def attempt_cap_s(remaining: float, scenes_left_after: int, n: int, video_deadline_s: float) -> float:
    """How long the next AI render may take: the worker's per-clip deadline, but never so long that the rounds of
    scenes still to come (as Ken Burns fallbacks, SCENE_PARALLEL at a time), this scene's own fallback and checks
    and the join no longer fit in the script's deadline."""
    rounds = slots(max(0, int(scenes_left_after))) + 1
    return min(float(video_deadline_s), float(remaining) - rounds * KB_SCENE_S - CHECK_S - join_budget_s(n))


def can_try_ai(remaining: float, scenes_left_after: int, n: int, video_deadline_s: float) -> bool:
    return attempt_cap_s(remaining, scenes_left_after, n, video_deadline_s) >= MIN_AI_ATTEMPT_S


def backoff_s(waits: int) -> float | None:
    """The wait before trying a full or queued remote call again (`waits` already made), None when out of waits."""
    return BACKOFF_S[waits] if 0 <= waits < len(BACKOFF_S) else None


def preparing_progress(done: int, total: int) -> int:
    """Voices and pictures: `done` of `total` (both counted together)."""
    f = done / total if total > 0 else 1.0
    return PREPARING + int((PREPARING_END - PREPARING) * _clamp01(f))


def render_progress(fractions: list[float]) -> int:
    """The scenes' own fractions (0..1 each; a finished scene is 1)."""
    n = len(fractions)
    f = sum(_clamp01(x) for x in fractions) / n if n else 1.0
    return RENDER_START + int((RENDER_END - RENDER_START) * _clamp01(f))


def joining_progress(f: float) -> int:
    return RENDER_END + int((JOIN_END - RENDER_END) * _clamp01(f))


def pieces_progress(done: int, n: int) -> int:
    """The join: `done` of the n clips cut into their pieces (story_job._join calls it)."""
    return joining_progress(PIECES_SHARE * (done / n if n > 0 else 1.0))


def final_progress(f: float) -> int:
    """The join: the final encode, `f` of the way through (story_job._join calls it)."""
    return joining_progress(PIECES_SHARE + (1.0 - PIECES_SHARE) * _clamp01(f))
