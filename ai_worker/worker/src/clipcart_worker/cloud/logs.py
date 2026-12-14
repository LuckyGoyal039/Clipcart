"""One JSON line per event on stderr (stdlib only, so the light containers can use it).

Callers pass counts, ids and exception class names only: never a token, a URL or a request body.
"""

from __future__ import annotations

import json
import sys
import time
from typing import Any, TextIO


def emit(event: str, level: str = "info", stream: TextIO | None = None, **fields: Any) -> None:
    line = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "level": level, "event": event,
            "component": "clipcart-cloud-worker", **fields}
    try:
        print(json.dumps(line, default=str), file=stream or sys.stderr, flush=True)
    except Exception:  # noqa: BLE001 - logging never breaks the caller
        pass
