"""Delete LoRA files nobody owns any more (run by the 30-minute sweep). Stdlib only.

Layout on the Volume (mounted at LORA_MOUNT): u/{userId}/c/{characterId}/{loraId}.safetensors, plus a
`{loraId}.safetensors.tmp/` directory while a training saves. When a character or an account is deleted the
database rows go at once (cascade); the face-derived file goes here, within one sweep period:
1. reload() the Volume (see files other containers committed)
2. walk u/*/c/*/*: delete a .safetensors whose loraId is not live (queued, training or ready), and a .tmp older
   than TRAIN_TIMEOUT_S (a training that died while saving)
3. remove directories left empty, then commit()
Names that do not match the layout are left alone and counted (never deleted by guesswork).
"""

from __future__ import annotations

import re
import shutil
import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from clipcart_worker.cloud.constants import TRAIN_TIMEOUT_S

_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
FILE_RE = re.compile(rf"^({_UUID})\.safetensors$")
TMP_RE = re.compile(rf"^({_UUID})\.safetensors\.tmp$")
USER_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CHAR_RE = re.compile(rf"^{_UUID}$")


def _rm(p: Path) -> None:
    if p.is_dir() and not p.is_symlink():
        shutil.rmtree(p, ignore_errors=True)
    else:
        p.unlink(missing_ok=True)


def _rmdir_if_empty(p: Path) -> bool:
    try:
        p.rmdir()
        return True
    except OSError:
        return False


def gc(root: Path, live_ids: Iterable[str], *, reload: Callable[[], Any] | None = None,
       commit: Callable[[], Any] | None = None, now: Callable[[], float] = time.time,
       max_tmp_age_s: float = TRAIN_TIMEOUT_S) -> dict[str, int]:
    """Returns counts: deleted, tmp_deleted, kept, skipped (malformed names), dirs_removed."""
    out = {"deleted": 0, "tmp_deleted": 0, "kept": 0, "skipped": 0, "dirs_removed": 0}
    live = {str(i).lower() for i in live_ids}
    if reload is not None:
        reload()
    users = Path(root) / "u"
    if not users.is_dir():
        if commit is not None:
            commit()
        return out
    t = now()
    changed = False
    for udir in sorted(users.iterdir()):
        if not udir.is_dir() or not USER_RE.match(udir.name) or not (udir / "c").is_dir():
            out["skipped"] += 1
            continue
        cdir_root = udir / "c"
        for cdir in sorted(cdir_root.iterdir()):
            if not cdir.is_dir() or not CHAR_RE.match(cdir.name):
                out["skipped"] += 1
                continue
            for f in sorted(cdir.iterdir()):
                m = FILE_RE.match(f.name)
                if m and f.is_file():
                    if m.group(1) in live:
                        out["kept"] += 1
                    else:
                        _rm(f)
                        out["deleted"] += 1
                        changed = True
                    continue
                m = TMP_RE.match(f.name)
                if m:
                    try:
                        age = t - f.stat().st_mtime
                    except OSError:
                        continue
                    if age > max_tmp_age_s:
                        _rm(f)
                        out["tmp_deleted"] += 1
                        changed = True
                    else:
                        out["kept"] += 1
                    continue
                out["skipped"] += 1
            if _rmdir_if_empty(cdir):
                out["dirs_removed"] += 1
                changed = True
        if _rmdir_if_empty(cdir_root) and _rmdir_if_empty(udir):
            out["dirs_removed"] += 2
            changed = True
    if commit is not None and changed:
        commit()
    return out
