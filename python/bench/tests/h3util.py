"""Helpers for hostile tester 3 (no product code is changed)."""

from __future__ import annotations

import functools
import json
import shutil
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import benchfakes as bf
import fakes
from clipcart_bench import store
from clipcart_bench import subjects as sj
from clipcart_bench.ledger import read_state, write_json_atomic

TAU = 0.30
TAU_SFACE = 0.20
YAWS = [0, 15, -15, 20, -20, 25, -25, 30, -30, 14, -14, 18, -18, 22]


# ------------------------------------------------------------------ fake renders
def renderer(identity: int, *, offset: int = 0, drift: dict | None = None, override: dict | None = None,
             noise: float = 0.45, log: dict | None = None):
    """render(slot, attempt): one fake diffusion pass. drift[(slot, attempt)] = other identity.
    override[slot] = callable(attempt) -> (bytes, render_id). log[sha256] = identity actually drawn."""
    drift = drift or {}
    override = override or {}

    @functools.lru_cache(maxsize=None)
    def render(slot: int, attempt: int) -> sj.PhotoSource:
        if slot in override:
            data, rid, ident = override[slot](attempt)
        else:
            ident = drift.get((slot, attempt), identity)
            r = offset + 100 * slot + attempt
            data = bf.fake_photo(ident, r, yaw=YAWS[slot % len(YAWS)], noise=noise)
            rid = f"seed:{7_000_000 + 1000 * identity + r}"
        if log is not None:
            log[sj.file_sha256(data)] = ident
        return sj.PhotoSource(data, rid, {"slot": slot, "attempt": attempt})

    return render


def faces():
    return bf.PoseFaces(fakes.FakeWorld())


# ------------------------------------------------------------------ private subjects
CONSENT_STATEMENT = "I agree that my photos are used by the ClipCart test bench as stated."


def write_consent(consent_dir: Path, code: str, scope: str, date: str = "2026-12-01") -> sj.ConsentRecord:
    consent_dir.mkdir(parents=True, exist_ok=True)
    p = consent_dir / f"{code}.json"
    p.write_text(json.dumps({"subjectCode": code, "scope": scope, "date": date, "statement": CONSENT_STATEMENT}))
    return sj.read_consent(p)


def make_private(home: Path, code: str = "S101", *, identity: int = 11, record_scope: str | None = "local",
                 claimed: str | None = None, kind: str = "consented", offset: int = 50,
                 set_name: str = "subjects-private") -> dict[str, Any]:
    """A private subject in <home>/subjects-private (as `subjects add` would leave it)."""
    root = home / "subjects-private"
    man, photo_root = root / f"{set_name}.json", root / set_name
    fc = faces()
    render = renderer(identity, offset=offset)
    res, photos, _ = sj.build_candidate(code, render, fc, TAU, sface=bf.FakeSFace(), tau_sface=TAU_SFACE)
    assert res.accepted, res.reasons
    data = {p.id: render(p.recipe["slot"], p.recipe["attempt"]).data for p in photos}
    extra: dict[str, Any] = {}
    scope = claimed
    if record_scope is not None:
        rec = write_consent(root / "consent", code, record_scope)
        extra = {"consentSha256": rec.sha256, "consentDate": rec.date}
        scope = claimed or rec.scope
    return store.freeze_subject(man, photo_root, code, kind=kind, scope=scope or "local",
                                descriptor="a person in a test", photos=photos, data=data, result=res,
                                extra=extra, set_name=set_name)


def set_private_entry(home: Path, code: str, **kw: Any) -> None:
    p = home / "subjects-private" / "subjects-private.json"
    man = json.loads(p.read_text())
    for s in man["subjects"]:
        if s["code"] == code:
            s.update(kw)
    p.write_text(json.dumps(man))


# ------------------------------------------------------------------ run dirs
def set_meta(run_dir: Path, code: str, **kw: Any) -> None:
    p = run_dir / "meta.json"
    meta = json.loads(p.read_text())
    meta["subjects"][code].update(kw)
    write_json_atomic(p, meta)


def as_quick(run_dir: Path, dirty: bool = False) -> None:
    st = read_state(run_dir)
    st["config"]["mode"] = "quick"
    st["config"]["git_dirty"] = dirty
    write_json_atomic(run_dir / "run.json", st)


def copy_home(src_home: Path, dst_home: Path) -> Path:
    shutil.copytree(src_home, dst_home)
    return dst_home


def all_text(d: Path) -> str:
    """Every text-ish file under d, concatenated (for leak checks)."""
    out = []
    for p in sorted(Path(d).rglob("*")):
        if p.is_file() and p.suffix in (".json", ".jsonl", ".txt", ".log", ".md", ""):
            out.append(p.read_text(encoding="utf-8", errors="replace"))
    return "\n".join(out)


# ------------------------------------------------------------------ fake DB / storage
class FakeCursor:
    def __init__(self, conn):
        self.conn = conn
        self.rowcount = 1

    def execute(self, sql, params=None):
        self.conn.log.append(("execute", sql, params))
        self.rowcount = self.conn.rowcount

    def executemany(self, sql, rows):
        self.conn.log.append(("executemany", sql, list(rows)))

    def fetchone(self):
        return self.conn.fetch


class FakeConn:
    def __init__(self, fetch=("id",), rowcount=1):
        self.log, self.transactions, self.fetch, self.rowcount = [], 0, fetch, rowcount

    @contextmanager
    def transaction(self):
        self.transactions += 1
        self.log.append(("begin",))
        yield
        self.log.append(("commit",))

    def cursor(self):
        return FakeCursor(self)

    def rows(self):
        return [r for x in self.log if x[0] == "executemany" for r in x[2]]


class StrictS3:
    """Only `put` exists: any read-back (egress) would raise AttributeError."""

    __slots__ = ("puts",)

    def __init__(self):
        self.puts = []

    def put(self, key, data, content_type):
        assert content_type == "image/webp" and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
        self.puts.append(key)
