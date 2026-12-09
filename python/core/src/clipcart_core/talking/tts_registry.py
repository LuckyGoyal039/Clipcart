"""TTS engine registry. Entries load lazily (importlib), so the parent never imports comtypes for `sapi`.

Swapping the voice engine is one line: CLIPCART_TTS_ENGINE=<name> (or --tts-engine NAME).
A real model is one more entry, e.g. "kokoro": "clipcart_core.talking.kokoro:KokoroTts".
"""

from __future__ import annotations

import importlib
import os
from collections.abc import Mapping
from typing import Any

DEFAULT_ENGINE = "sapi"
ENGINES: dict[str, str] = {
    "sapi": "clipcart_core.talking.sapi:SapiTts",
    "tones": "clipcart_core.talking.tones:TonesTts",
}


def engine_name(override: str | None = None, environ: Mapping[str, str] | None = None) -> str:
    """--tts-engine beats CLIPCART_TTS_ENGINE, which beats "sapi"."""
    env = os.environ if environ is None else environ
    return (override or env.get("CLIPCART_TTS_ENGINE") or DEFAULT_ENGINE).strip()


def load_engine(name: str) -> Any:
    """A new engine instance. An unknown name raises ValueError listing the known names."""
    target = ENGINES.get(name)
    if target is None:
        raise ValueError(f"unknown tts engine {name!r}; known: {sorted(ENGINES)}")
    module, _, attr = target.partition(":")
    return getattr(importlib.import_module(module), attr)()
