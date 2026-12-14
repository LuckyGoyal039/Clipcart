"""Pure rules for generate_talking jobs: the progress bar and the final duration. No I/O.

The stages are clipcart_core.talking.api.STAGES (V2's video stages plus `speaking`).
"""

from __future__ import annotations

import math
from typing import Final

# Overall progress (0-100, monotonic) when each stage starts; `speaking` spans 4..14 and `rendering` 16..90
# by the engine's fraction.
TALKING_STAGE_START: Final[dict[str, int]] = {
    "queued": 0,
    "preparing": 2,
    "speaking": 4,
    "loading_model": 15,
    "rendering": 16,
    "uploading": 92,
    "done": 100,
}
_SPANS: Final[dict[str, int]] = {"speaking": 10, "rendering": 74}
MAX_DURATION_S: Final[int] = 180  # == the talking branch of the videos duration_s CHECK


def talking_progress(stage: str, stage_progress: int = 0) -> int:
    """(stage, progress inside that stage 0-100) -> one 0-100 bar for videos.progress."""
    if stage not in TALKING_STAGE_START:
        raise ValueError(f"unknown talking stage {stage!r}")
    p = max(0, min(100, int(stage_progress)))
    return TALKING_STAGE_START[stage] + (_SPANS.get(stage, 0) * p) // 100


def duration_s(audio_ms: int) -> int:
    """videos.duration_s of a finished talking video: the audio length rounded up, 1..180."""
    return max(1, min(MAX_DURATION_S, math.ceil(int(audio_ms) / 1000)))
