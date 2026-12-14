"""TTS engine registry. Entries load lazily (importlib), so the parent never imports comtypes for `sapi`.

Swapping the voice engine is one line: CLIPCART_TTS_ENGINE=<name> (or --tts-engine NAME).

- tones         the default: a deterministic tone per word, pure Python, CPU. Tests, CI and the placeholder.
- sapi          the Windows desktop voices (Zira, David). DEV/TEST ONLY: it needs the owner's laptop, so it is
                never a default and never set in prod config.
- kokoro_modal  the cloud voice: Kokoro-82M on a Modal CPU container (clipcart_core.realtalk.kokoro_modal). Opt-in
                and never a default: it costs money and needs CLIPCART_REAL_MODELS=1, otherwise its check fails
                with real_models_disabled. The cloud-first work makes it the production voice.
"""

from __future__ import annotations

import importlib
import os
from collections.abc import Mapping
from typing import Any

DEFAULT_ENGINE = "tones"
ENGINES: dict[str, str] = {
    "tones": "clipcart_core.talking.tones:TonesTts",
    "sapi": "clipcart_core.talking.sapi:SapiTts",
    "kokoro_modal": "clipcart_core.realtalk.kokoro_modal:KokoroModalTts",
}


def engine_name(override: str | None = None, environ: Mapping[str, str] | None = None) -> str:
    """--tts-engine beats CLIPCART_TTS_ENGINE, which beats "tones"."""
    env = os.environ if environ is None else environ
    return (override or env.get("CLIPCART_TTS_ENGINE") or DEFAULT_ENGINE).strip()


def load_engine(name: str) -> Any:
    """A new engine instance. An unknown name raises ValueError listing the known names."""
    target = ENGINES.get(name)
    if target is None:
        raise ValueError(f"unknown tts engine {name!r}; known: {sorted(ENGINES)}")
    module, _, attr = target.partition(":")
    try:
        mod = importlib.import_module(module)
    except ModuleNotFoundError as exc:
        if exc.name is None or not module.startswith(exc.name):
            raise  # a real missing dependency inside an engine that is present
        raise ValueError(f"tts engine {name!r} is not part of this build ({module} is missing)") from None
    return getattr(mod, attr)()
