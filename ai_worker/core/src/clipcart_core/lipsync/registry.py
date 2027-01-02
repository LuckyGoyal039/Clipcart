"""Lip-sync engine registry. No setting of its own: the lip-sync engine follows the video engine
(CLIPCART_VIDEO_ENGINE): ltx_modal -> latentsync_modal (both on the real-models app), anything else -> none.

Entries load lazily (importlib), so "none" never imports Modal.
"""

from __future__ import annotations

import importlib
from collections.abc import Callable
from typing import Any, Final

from clipcart_core.lipsync.api import LipSyncResult

ENGINES: Final[dict[str, str]] = {
    "none": "clipcart_core.lipsync.registry:NoLipSync",
    # TEST ONLY like every real-model engine: needs CLIPCART_REAL_MODELS=1 and the deployed rm_app (class LipSync).
    "latentsync_modal": "clipcart_core.lipsync.latentsync_modal:LatentSyncModal",
}
BY_VIDEO_ENGINE: Final[dict[str, str]] = {"ltx_modal": "latentsync_modal", "ltx13_modal": "latentsync_modal",
                                             "ltx25_modal": "latentsync_modal"}


class NoLipSync:
    """Pass-through (CI, Ken Burns workers): the clip comes back unchanged, marked as no face found, so the
    script job records lipsync "none" and never pays for anything."""

    name = "none"

    def check(self) -> None:
        return None

    def sync(self, video_mp4: bytes, wav: bytes, *, speaker_embedding: list[float] | None, fps: int, seed: int,
             should_stop: Callable[[], bool], on_progress: Callable[[float], None] | None = None) -> LipSyncResult:
        return LipSyncResult(video_mp4=bytes(video_mp4), face_found=False, match=None)


def engine_for_video_engine(video_engine_name: str) -> str:
    """"ltx_modal" -> "latentsync_modal", else "none"."""
    return BY_VIDEO_ENGINE.get(str(video_engine_name or "").strip(), "none")


def load_engine(name: str) -> Any:
    """A new engine instance. An unknown name raises ValueError listing the known names."""
    target = ENGINES.get(name)
    if target is None:
        raise ValueError(f"unknown lip-sync engine {name!r}; known: {sorted(ENGINES)}")
    module, _, attr = target.partition(":")
    return getattr(importlib.import_module(module), attr)()
