"""Talking engine registry. Entries load lazily (importlib), like the video and TTS registries.

Swapping the talking engine is one line: CLIPCART_TALKING_ENGINE=<name> (or --talking-engine NAME).
A real model is one more entry, e.g. "ditto": "clipcart_core.talking.ditto:DittoEngine".
"""

from __future__ import annotations

import importlib
import os
from collections.abc import Mapping
from typing import Any

DEFAULT_ENGINE = "audiopulse"
ENGINES: dict[str, str] = {
    "audiopulse": "clipcart_core.talking.audiopulse:AudioPulseEngine",
}


def engine_name(override: str | None = None, environ: Mapping[str, str] | None = None) -> str:
    """--talking-engine beats CLIPCART_TALKING_ENGINE, which beats "audiopulse"."""
    env = os.environ if environ is None else environ
    return (override or env.get("CLIPCART_TALKING_ENGINE") or DEFAULT_ENGINE).strip()


def load_engine(name: str) -> Any:
    """A new engine instance. An unknown name raises ValueError listing the known names."""
    target = ENGINES.get(name)
    if target is None:
        raise ValueError(f"unknown talking engine {name!r}; known: {sorted(ENGINES)}")
    module, _, attr = target.partition(":")
    return getattr(importlib.import_module(module), attr)()
