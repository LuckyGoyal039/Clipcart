"""Video engine registry. Entries load lazily (importlib), so kenburns never imports torch.

Swapping the engine is one line: CLIPCART_VIDEO_ENGINE=<name> (or --video-engine NAME).
A real model is added by one entry here, e.g. "ltx": "clipcart_core.video.ltx:LtxVideoEngine".
"""

from __future__ import annotations

import importlib
import os
from collections.abc import Mapping
from typing import Any

DEFAULT_ENGINE = "kenburns"
ENGINES: dict[str, str] = {
    "kenburns": "clipcart_core.video.kenburns:KenBurnsEngine",
    # TEST ONLY: LTX-Video on a Modal cloud GPU. Needs CLIPCART_REAL_MODELS=1 and the deployed app
    # ai_worker/real_models/rm_app.py; without them its check() fails (ENGINE_UNAVAILABLE).
    "ltx_modal": "clipcart_core.video.ltx_modal:LtxModalEngine",
    # LTX-Video 13B on Modal (class LtxVideo13B). Never the configured engine: a story video picks it by model
    # (ltx_13b) where the configured engine is ltx_modal (clipcart_worker.cloud.drain.safe_load_extra_video).
    "ltx13_modal": "clipcart_core.video.ltx_modal:LtxModal13Engine",
    # LTX-2.5 22B on Modal (class LtxVideo25), the same way: a story video's model ltx_2_5.
    "ltx25_modal": "clipcart_core.video.ltx_modal:LtxModal25Engine",
}


def engine_name(override: str | None = None, environ: Mapping[str, str] | None = None) -> str:
    """--video-engine beats CLIPCART_VIDEO_ENGINE, which beats "kenburns"."""
    env = os.environ if environ is None else environ
    return (override or env.get("CLIPCART_VIDEO_ENGINE") or DEFAULT_ENGINE).strip()


def load_engine(name: str) -> Any:
    """A new engine instance. An unknown name raises ValueError listing the known names."""
    target = ENGINES.get(name)
    if target is None:
        raise ValueError(f"unknown video engine {name!r}; known: {sorted(ENGINES)}")
    module, _, attr = target.partition(":")
    return getattr(importlib.import_module(module), attr)()
