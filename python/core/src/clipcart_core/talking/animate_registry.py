"""Talking engine registry. Entries load lazily (importlib), like the video and TTS registries.

Swapping the talking engine is one line: CLIPCART_TALKING_ENGINE=<name> (or --talking-engine NAME).

- audiopulse    the default: ffmpeg only, CPU (a slow zoom and a waveform strip).
- ditto_modal   the real talking head (Ditto) on Modal. Its engine lives in clipcart_core.realtalk (branch
                real-models-modal) and is wired during the cloud-first work; until then choosing it fails the
                startup check with a clear message.
"""

from __future__ import annotations

import importlib
import os
from collections.abc import Mapping
from typing import Any

DEFAULT_ENGINE = "audiopulse"
ENGINES: dict[str, str] = {
    "audiopulse": "clipcart_core.talking.audiopulse:AudioPulseEngine",
    "ditto_modal": "clipcart_core.realtalk.ditto_modal:DittoModalTalker",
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
    try:
        mod = importlib.import_module(module)
    except ModuleNotFoundError as exc:
        if exc.name is None or not module.startswith(exc.name):
            raise
        raise ValueError(f"talking engine {name!r} is not part of this build ({module} is missing)") from None
    return getattr(mod, attr)()
