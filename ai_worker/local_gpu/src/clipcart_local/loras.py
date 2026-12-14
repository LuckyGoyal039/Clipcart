"""Which LoRA file a `lora` / `lora_instantid` generation uses. Light: stdlib only (+ clipcart_core.lora.spec
imported lazily).

- NoLoraStore (the laptop default): LoRA files live on the Modal Volume only, so a LoRA job on the laptop fails
  final with LORA_FILE_MISSING/lora_not_on_this_worker (no retry, no GPU work).
- DirLoraStore (the cloud worker): reads the loras row, checks it, and maps loras.volume_path onto the mounted
  Volume. A missing file gets ONE Volume reload and a second look (a training that finished on another container
  is only visible after a reload), then fails final.

Rejected (all final): no row, status not `ready`, a LoRA of another character, a path that does not match
VOLUME_PATH_RE, a resolved path outside the mount.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Final, Protocol

VOLUME_PATH_RE: Final[re.Pattern[str]] = re.compile(
    r"^u/[A-Za-z0-9_-]{1,64}/c/[0-9a-f-]{36}/[0-9a-f-]{36}\.safetensors$"
)

LORA_ROW_SQL: Final[str] = """
SELECT id, status, trigger_word, volume_path, character_id FROM loras WHERE id = %s
"""


def volume_path(user_id: str, character_id: Any, lora_id: Any) -> str:
    """Where a LoRA lives on the Volume (relative to the mount). Same layout as the S3 keys: delete by prefix."""
    return f"u/{user_id}/c/{character_id}/{lora_id}.safetensors"


class LoraStore(Protocol):
    def resolve(self, gen: Mapping[str, Any], strength: float) -> Any:
        """A clipcart_core.lora.spec.LoraSpec for this generation, or raise JobError (final)."""
        ...


def _err(code: str, reason: str, message: str) -> Exception:
    from clipcart_core.errors import JobError

    return JobError(code, reason, message, stage="lora")


def _missing(message: str = "The trained LoRA file is missing. Train the LoRA again.") -> Exception:
    return _err("LORA_FILE_MISSING", "lora_file_missing", message)


class NoLoraStore:
    """The laptop: never has LoRA files."""

    def resolve(self, gen: Mapping[str, Any], strength: float) -> Any:
        raise _err("LORA_FILE_MISSING", "lora_not_on_this_worker",
                   "LoRA generations run on the cloud GPU only. Use InstantID here.")


class DirLoraStore:
    """LoRA files under `root` (the Volume mount). `fetch(lora_id)` returns the loras row or None."""

    def __init__(self, root: Path, fetch: Callable[[str], Mapping[str, Any] | None],
                 reload: Callable[[], Any] | None = None) -> None:
        self.root = Path(root)
        self.fetch = fetch
        self.reload = reload

    def resolve(self, gen: Mapping[str, Any], strength: float) -> Any:
        from clipcart_core.lora.spec import LoraSpec

        lora_id = gen.get("lora_id")
        if not lora_id:
            raise _missing("This generation has no LoRA. Train one, then generate again.")
        row = self.fetch(str(lora_id))
        if row is None:
            raise _missing("The LoRA of this generation was deleted.")
        if str(row.get("status")) != "ready":
            raise _missing("The LoRA of this generation is not ready.")
        if str(row.get("character_id")) != str(gen.get("character_id")):
            raise _missing("The LoRA belongs to another character.")
        rel = str(row.get("volume_path") or "")
        if not VOLUME_PATH_RE.match(rel):
            raise _missing("The LoRA file path is not valid.")
        root = self.root.resolve()
        path = (root / rel).resolve()
        if not path.is_relative_to(root):
            raise _missing("The LoRA file path is not valid.")
        if not path.is_file() and self.reload is not None:
            try:
                self.reload()
            except Exception:  # noqa: BLE001 - a failed reload just means the second look fails too
                pass
        if not path.is_file():
            raise _missing()
        try:
            return LoraSpec(str(row["id"]), path, str(row.get("trigger_word") or ""), float(strength))
        except ValueError:
            raise _err("VALIDATION_FAILED", "lora_file_invalid", "The LoRA settings are not valid.") from None
