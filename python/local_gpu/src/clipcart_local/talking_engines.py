"""Startup pieces for generate_talking, kept out of worker.py until the V2 freeze gate (V4 phase B wires them):

- load_talking_engines: a cheap import plus check() of the TTS and talking engines, BEFORE the GPU rule
  (which reads needs_gpu). Mirrors worker.load_video_engine.
- talking_needs_gpu: the talking part of the GPU rule. The placeholders need none, so a talking-only worker
  imports no torch, makes no CUDA check and takes no GPU lock.
- SCHEMA_CHECK_SQL / schema_ready: a V4 worker on a DB without the talking migration must exit
  (`schema_too_old`, EXIT_CONFIG) before its first claim, instead of failing jobs.

Phase B wiring in worker.main (see the V4 plan, section 6): with the default types a failure drops only
generate_talking (warning `talking_disabled`); with an explicit --types generate_talking it exits 3
(`talking_engine_unavailable`).
"""

from __future__ import annotations

from typing import Any

from clipcart_core.log import get_logger

log = get_logger(component="clipcart-local-worker")

SCHEMA_CHECK_SQL = "SELECT kind, voice, audio_duration_ms, tts_engine FROM videos LIMIT 0"


def load_talking_engines(tts_override: str | None = None, talking_override: str | None = None,
                         settings: Any = None) -> tuple[Any, Any, str | None]:
    """(tts, talker, None) when both load and pass check(), else (None, None, reason)."""
    from clipcart_core.talking import animate_registry, tts_registry
    from clipcart_core.video.api import VideoError

    # Settings gains tts_engine / talking_engine in phase B (config.OPTIONAL); until then the process env decides.
    tts_name = tts_registry.engine_name(tts_override, _env("CLIPCART_TTS_ENGINE", getattr(settings, "tts_engine", None)))
    talk_name = animate_registry.engine_name(
        talking_override, _env("CLIPCART_TALKING_ENGINE", getattr(settings, "talking_engine", None)))
    try:
        tts = tts_registry.load_engine(tts_name)
        tts.check()
        talker = animate_registry.load_engine(talk_name)
        talker.check()
    except ValueError as exc:
        return None, None, f"unknown_engine: {exc}"
    except VideoError as exc:
        return None, None, exc.reason
    log.info("talking_engines_ready", ttsEngine=f"{tts.name}@{tts.version}", engine=f"{talker.name}@{talker.version}",
             needsGpu=talking_needs_gpu(tts, talker))
    return tts, talker, None


def _env(key: str, value: str | None) -> dict[str, str] | None:
    return {key: value} if value else None


def talking_needs_gpu(tts: Any, talker: Any) -> bool:
    return bool(getattr(tts, "needs_gpu", False)) or bool(getattr(talker, "needs_gpu", False))


def schema_ready(conn: Any) -> bool:
    """True when the talking columns exist. Any error (missing column or table) means not ready."""
    try:
        conn.execute(SCHEMA_CHECK_SQL).fetchall()
    except Exception:  # noqa: BLE001 - a missing column is an UndefinedColumn; anything else is also "not ready"
        return False
    return True
