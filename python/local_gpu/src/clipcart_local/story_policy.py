"""Pure rules for generate_story jobs: the time budget, the progress bar and the final duration. No I/O.

A story is MIN..MAX scenes rendered one after another by the video engine, an optional voiceover, then one ffmpeg
join. Its deadline grows with the scenes (story_deadline_s); the cloud media pool's MEDIA_JOB_MAX_S is the longest
story's deadline plus poster and upload (a T1 test checks the relation).

Progress (0-100, monotonic) as the web reads it (apps/web/src/lib/story-schemas.ts storySceneOf, same constants):
  preparing 2, speaking 4..9, scene k of n spans RENDER_START + (RENDER_END - RENDER_START) * (k-1)/n .. k/n,
  joining RENDER_END..94 (stage rendering), uploading 95.
"""

from __future__ import annotations

import math
from typing import Final

from clipcart_core.video import story

# One scene's share of the budget: a 4 s clip (Ken Burns: about a second; ltx_modal: about 1-2 min warm, more on a
# cold start, which the shared budget absorbs). A single clip may use up to the worker's video deadline (600 s) as
# long as the whole story still fits.
STORY_CLIP_BUDGET_S: Final[float] = 300.0
STORY_VOICE_S: Final[float] = 120.0  # the voiceover (Kokoro's remote timeout is 120 s)
STORY_JOIN_S: Final[float] = 120.0  # the join (ffmpeg xfade + encode of up to 22 s) and its probe
STORY_POST_S: Final[int] = 120  # after the deadline: poster, upload and the finish transaction

PREPARING: Final[int] = 2
SPEAKING_START: Final[int] = 4
SPEAKING_END: Final[int] = 9
RENDER_START: Final[int] = 10  # == STORY_RENDER_START in story-schemas.ts
RENDER_END: Final[int] = 90  # == STORY_RENDER_END in story-schemas.ts
JOIN_END: Final[int] = 94
UPLOADING: Final[int] = 95


def story_deadline_s(n: int, voiceover: bool) -> float:
    """The soft deadline of a whole n-scene story: every scene's budget, the voice (if any) and the join."""
    return n * STORY_CLIP_BUDGET_S + (STORY_VOICE_S if voiceover else 0.0) + STORY_JOIN_S


def max_story_job_s() -> int:
    """The longest a story job can run: the largest story with a voiceover, plus poster, upload and finish."""
    return int(math.ceil(story_deadline_s(story.MAX_SCENES, True))) + STORY_POST_S


def _clamp01(f: float) -> float:
    return max(0.0, min(1.0, float(f)))


def speaking_progress(f: float) -> int:
    return SPEAKING_START + int((SPEAKING_END - SPEAKING_START) * _clamp01(f))


def scene_progress(k: int, n: int, f: float) -> int:
    """Scene k (1-based) of n, `f` of the way through its clip."""
    if not 1 <= k <= n:
        raise ValueError("scene index out of range")
    return RENDER_START + int((RENDER_END - RENDER_START) * ((k - 1) + _clamp01(f)) / n)


def joining_progress(f: float) -> int:
    return RENDER_END + int((JOIN_END - RENDER_END) * _clamp01(f))


def duration_s(seconds: float) -> int:
    """videos.duration_s of a finished story: the real length rounded up, within the CHECK's 2..40."""
    return max(story.MIN_DURATION_S, min(story.MAX_DURATION_S, math.ceil(float(seconds) - 1e-6)))
