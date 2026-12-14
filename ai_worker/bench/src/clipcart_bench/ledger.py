"""The run's local, append-only ledger: the single source of truth for what is done.

Order for every image: write the WebP to `<name>.tmp`, fsync, os.replace to its final name, THEN
append one JSON line to ledger.jsonl and fsync it. So:
  - a crash before the ledger line leaves at most an orphan image or .tmp; resume redoes that key
    (the image is simply written again);
  - a crash while writing the line leaves a torn last line without a newline; load() cuts it off
    and that key is redone;
  - a key is never written twice: resume skips every key already in the ledger, and load() refuses
    a ledger that somehow holds the same key twice.
The database and object storage are touched only by `sync`, after the run, never during it.
"""

from __future__ import annotations

import base64
import json
import os
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final

import numpy as np

LEDGER_FILE: Final[str] = "ledger.jsonl"
STATE_FILE: Final[str] = "run.json"
IMAGES_DIR: Final[str] = "images"
THUMBS_DIR: Final[str] = "thumbs"
_SAFE: Final[re.Pattern[str]] = re.compile(r"[^A-Za-z0-9_.-]")


class LedgerError(Exception):
    pass


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def image_name(key: str) -> str:
    return _SAFE.sub("_", key.replace("|", "__")) + ".webp"


def _fsync_dir(path: Path) -> None:
    if os.name == "nt":  # directories cannot be opened for fsync on Windows; os.replace is atomic there
        return
    fd = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    _fsync_dir(path.parent)


def write_json_atomic(path: Path, obj: Any) -> None:
    atomic_write(path, (json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=True) + "\n").encode("ascii"))


def encode_vec(v: np.ndarray | None) -> str | None:
    if v is None:
        return None
    return base64.b64encode(np.asarray(v, dtype=np.float16).tobytes()).decode("ascii")


def decode_vec(s: str | None) -> np.ndarray | None:
    if not s:
        return None
    return np.frombuffer(base64.b64decode(s), dtype=np.float16).astype(np.float32)


class Ledger:
    def __init__(self, run_dir: Path) -> None:
        self.dir = Path(run_dir)
        self.path = self.dir / LEDGER_FILE
        self.repaired = 0  # torn lines cut off by the last load()

    # ------------------------------------------------------------ reading
    def load(self) -> dict[str, dict[str, Any]]:
        if not self.path.exists():
            return {}
        raw = self.path.read_bytes()
        records: dict[str, dict[str, Any]] = {}
        good_end = 0
        pos = 0
        lines = raw.split(b"\n")
        for i, line in enumerate(lines):
            last = i == len(lines) - 1
            end = pos + len(line) + (0 if last else 1)
            if not line.strip():
                pos = end
                if not last:
                    good_end = end
                continue
            try:
                rec = json.loads(line.decode("utf-8"))
                if not isinstance(rec, dict) or not isinstance(rec.get("key"), str):
                    raise ValueError("not a ledger record")
                if last:
                    raise ValueError("no newline: torn write")
            except (ValueError, UnicodeDecodeError) as exc:
                if last:
                    break  # torn last line: cut off below, its key is redone
                raise LedgerError(f"{LEDGER_FILE} line {i + 1} is corrupt ({exc}); not a torn tail, refusing") from None
            if rec["key"] in records:
                raise LedgerError(f"{LEDGER_FILE} holds key {rec['key']} twice")
            records[rec["key"]] = rec
            good_end = end
            pos = end
        if good_end < len(raw):
            self.repaired += 1
            with open(self.path, "r+b") as f:
                f.truncate(good_end)
                f.flush()
                os.fsync(f.fileno())
        return records

    def clean_orphans(self) -> int:
        n = 0
        for d in (self.dir / IMAGES_DIR, self.dir / THUMBS_DIR, self.dir):
            if d.is_dir():
                for p in d.glob("*.tmp"):
                    p.unlink(missing_ok=True)
                    n += 1
        return n

    # ------------------------------------------------------------ writing
    def write_image(self, key: str, data: bytes, *, thumb: bool = False) -> str:
        sub = THUMBS_DIR if thumb else IMAGES_DIR
        rel = f"{sub}/{image_name(key)}"
        atomic_write(self.dir / rel, data)
        return rel

    def append(self, record: Mapping[str, Any]) -> None:
        if "key" not in record:
            raise LedgerError("record needs a key")
        line = json.dumps(dict(record), sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n"
        self.dir.mkdir(parents=True, exist_ok=True)
        with open(self.path, "ab") as f:
            f.write(line.encode("ascii"))
            f.flush()
            os.fsync(f.fileno())


# --------------------------------------------------------------------------- run state
def read_state(run_dir: Path) -> dict[str, Any] | None:
    p = Path(run_dir) / STATE_FILE
    if not p.exists():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise LedgerError(f"{STATE_FILE} is corrupt: {exc}") from None
    return data if isinstance(data, dict) else None


def write_state(run_dir: Path, state: Mapping[str, Any]) -> None:
    write_json_atomic(Path(run_dir) / STATE_FILE, dict(state))
