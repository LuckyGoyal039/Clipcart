"""Pure rules for generate_story jobs: the time budget, the per-scene attempt caps, the progress bar and the final
duration. No I/O.

A story is MIN..MAX scenes (5 s clips) rendered one after another by the video engine (phase 1: render, check,
maybe a new seed, maybe a Ken Burns fallback), an optional voiceover, then the CPU-only join (phase 2: colour match,
trims, dissolves, one final encode). Its deadline grows with the scenes (story_deadline_s); the cloud media pool's
MEDIA_JOB_MAX_S is the longest story's deadline plus poster and upload (a T1 test checks the relation).

The story never times out because the AI engine is slow: before every AI attempt the job keeps back a Ken Burns
budget for every scene still to come (this one included, plus its checks) and the join (attempt_cap_s). When
that leaves less than MIN_AI_ATTEMPT_S, the scene skips the AI engine and becomes a Ken Burns fallback instead.

Progress (0-100, monotonic) as the web reads it (apps/web/src/lib/story-schemas.ts, same constants):
  preparing 2, speaking 4..9, scene k of n spans RENDER_START + (RENDER_END - RENDER_START) * (k-1)/n .. k/n
  (inside it: the first render 0..RENDER_SHARE, retries hold at RENDER_SHARE, the checks end at 1.0),
  joining RENDER_END..94 (stage rendering; the per-clip pieces first, then the final encode), uploading 95.
"""

from __future__ import annotations

import math
from typing import Final

from clipcart_core.video import story

# One scene's share of the budget: one warm 5 s LTX clip (about 20-40 s) plus its checks and a share of the
# retries; the first cold start is absorbed by the shared budget. Must stay under the stale rule (900 s).
STORY_SCENE_BUDGET_S: Final[float] = 150.0
STORY_VOICE_S: Final[float] = 450.0  # Kokoro for 2500 characters (about 170 s of speech), its remote cap
STORY_JOIN_BASE_S: Final[float] = 120.0  # the final encode of up to 4320 frames and its probe
STORY_JOIN_PER_SCENE_S: Final[float] = 15.0  # per clip: the normalise pieces and its dissolve
STORY_POST_S: Final[int] = 120  # after the deadline: poster, upload and the finish transaction
KB_SCENE_S: Final[float] = 20.0  # a Ken Burns fallback clip plus its checks, kept back for every scene still to come
MIN_AI_ATTEMPT_S: Final[float] = 90.0  # never start an AI render with less time than this left for it
MAX_TRIES: Final[int] = 3  # AI renders per scene: the first one plus 2 retries with a new seed
CHECK_S: Final[float] = 60.0  # one clip's checks (grey + RGB samples, faces) at most
SEED_STEP: Final[int] = 7919  # a retry's seed: (seed + k + SEED_STEP * attempt) mod 2^63

PREPARING: Final[int] = 2
SPEAKING_START: Final[int] = 4
SPEAKING_END: Final[int] = 9
RENDER_START: Final[int] = 10  # == STORY_RENDER_START in story-schemas.ts
RENDER_END: Final[int] = 90  # == STORY_RENDER_END in story-schemas.ts
JOIN_END: Final[int] = 94
UPLOADING: Final[int] = 95
RENDER_SHARE: Final[float] = 0.8  # of a scene's band: the render; the checks take the rest
PIECES_SHARE: Final[float] = 0.6  # of the join band: the per-clip pieces; the final encode takes the rest


def retry_budget(n: int) -> int:
    """Extra AI renders the whole n-scene story may spend on new seeds (caps the cost at about +25 %)."""
    return max(2, math.ceil(n / 4))


def join_budget_s(n: int) -> float:
    """Phase 2 of an n-scene story: every clip's pieces and dissolve, then the final encode."""
    return STORY_JOIN_BASE_S + n * STORY_JOIN_PER_SCENE_S


def story_deadline_s(n: int, voiceover: bool) -> float:
    """The soft deadline of a whole n-scene story: every scene's budget, the voice (if any) and the join."""
    return n * STORY_SCENE_BUDGET_S + (STORY_VOICE_S if voiceover else 0.0) + join_budget_s(n)


def max_story_job_s() -> int:
    """The longest a story job can run: the largest story with a voiceover, plus poster, upload and finish
    (36 x 150 + 450 + 660 + 120 = 6630 s)."""
    return int(math.ceil(story_deadline_s(story.MAX_SCENES, True))) + STORY_POST_S


def attempt_cap_s(remaining: float, scenes_left_after: int, n: int, video_deadline_s: float) -> float:
    """How long the next AI render may take: the worker's per-clip deadline, but never so long that the scenes
    still to come (as Ken Burns fallbacks), this scene's own fallback if the attempt fails at its cap (plus its
    checks) and the join would no longer fit in the story's deadline."""
    return min(float(video_deadline_s),
               float(remaining) - (max(0, int(scenes_left_after)) + 1) * KB_SCENE_S - CHECK_S - join_budget_s(n))


def can_try_ai(remaining: float, scenes_left_after: int, n: int, video_deadline_s: float) -> bool:
    return attempt_cap_s(remaining, scenes_left_after, n, video_deadline_s) >= MIN_AI_ATTEMPT_S


def scene_seed(seed: int, k: int, attempt: int) -> int:
    """Scene k's (0-based) seed for its attempt-th AI render (0-based): attempt 0 keeps the old seed + k."""
    return (int(seed) + int(k) + SEED_STEP * int(attempt)) % (2**63)


def _clamp01(f: float) -> float:
    return max(0.0, min(1.0, float(f)))


def speaking_progress(f: float) -> int:
    return SPEAKING_START + int((SPEAKING_END - SPEAKING_START) * _clamp01(f))


def scene_progress(k: int, n: int, f: float) -> int:
    """Scene k (1-based) of n, `f` of the way through its band."""
    if not 1 <= k <= n:
        raise ValueError("scene index out of range")
    return RENDER_START + int((RENDER_END - RENDER_START) * ((k - 1) + _clamp01(f)) / n)


def render_fraction(attempt: int, f: float) -> float:
    """Where inside its band a scene is while the engine renders: the first try walks 0..RENDER_SHARE, a retry
    holds at RENDER_SHARE (the bar never goes back)."""
    return RENDER_SHARE * _clamp01(f) if attempt <= 1 else RENDER_SHARE


def joining_progress(f: float) -> int:
    return RENDER_END + int((JOIN_END - RENDER_END) * _clamp01(f))


def pieces_progress(done: int, n: int) -> int:
    """Phase 2: `done` of the n clips cut into their pieces."""
    return joining_progress(PIECES_SHARE * (done / n if n > 0 else 1.0))


def final_progress(f: float) -> int:
    """Phase 2: the final encode, `f` of the way through."""
    return joining_progress(PIECES_SHARE + (1.0 - PIECES_SHARE) * _clamp01(f))


def duration_s(seconds: float, max_s: int = story.MAX_DURATION_S) -> int:
    """videos.duration_s of a finished video: the real length rounded up, within the CHECK's 2..max_s (a story's
    180 by default; a script passes SCRIPT_MAX_S, 720)."""
    return max(story.MIN_DURATION_S, min(int(max_s), math.ceil(float(seconds) - 1e-6)))
