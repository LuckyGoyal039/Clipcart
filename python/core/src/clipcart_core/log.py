"""JSON logs to stderr (structlog). Never logs image bytes, embeddings or prompt text.

Each line has ts, level, msg and, where known, requestId, stage, durationMs.
"""

from __future__ import annotations

import hashlib
import sys
from typing import Any

import structlog

# Keys whose values are never written, whatever their type.
REDACTED_KEYS = frozenset(
    {
        "prompt",
        "negativePrompt",
        "negative_prompt",
        "reference",
        "image",
        "imageWebp",
        "embedding",
        "cond_emb_raw",
        "score_emb_norm",
    }
)
_REDACTED = "<redacted>"


class _StderrLogger:
    """Writes to whatever sys.stderr is at call time (so pytest capture and CLI redirection work)."""

    def msg(self, message: str) -> None:
        stream = sys.stderr
        try:
            stream.write(message + "\n")
            stream.flush()
        except (OSError, ValueError):  # closed or broken stderr must never break a job
            pass

    log = debug = info = warning = warn = error = critical = exception = fatal = msg


def _redact(_logger: Any, _name: str, event: dict[str, Any]) -> dict[str, Any]:
    for key in list(event):
        value = event[key]
        if key in REDACTED_KEYS:
            event[key] = _REDACTED
        elif isinstance(value, (bytes, bytearray, memoryview)):
            event[key] = _REDACTED
        elif type(value).__module__ == "numpy" and hasattr(value, "shape") and getattr(value, "size", 1) > 1:
            event[key] = _REDACTED
    return event


_configured = False


def configure_logging() -> None:
    global _configured
    if _configured:
        return
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True, key="ts"),
            _redact,
            structlog.processors.EventRenamer("msg"),
            structlog.processors.JSONRenderer(ensure_ascii=True, sort_keys=False, default=str),
        ],
        logger_factory=lambda *a: _StderrLogger(),
        wrapper_class=structlog.make_filtering_bound_logger(20),  # INFO
        cache_logger_on_first_use=False,
    )
    _configured = True


def get_logger(**initial: Any) -> Any:
    configure_logging()
    return structlog.get_logger().bind(**initial)


def prompt_fingerprint(prompt: str | None) -> dict[str, Any]:
    """What may be logged about a prompt: its length and a short hash, never the text."""
    if prompt is None:
        return {"promptLen": 0, "promptSha256": None}
    digest = hashlib.sha256(prompt.encode("utf-8", errors="surrogatepass")).hexdigest()
    return {"promptLen": len(prompt), "promptSha256": digest[:12]}
