"""Only-expand guard for Drizzle migrations (apps/web/src/db/migrations). Stdlib only, no network.

Why: the release pipeline (.github/workflows/release.yml) migrates the production DB BEFORE the new code goes
live, so for a few minutes the OLD code runs on the NEW schema. That is only safe when a migration adds things
(tables, nullable or defaulted columns, indexes, wider constraints) and never takes away or changes what the old
code uses. The rules, the rename recipe and the escape hatch: docs/runbooks/release.md

Checks:
  1. Every migration NOT in BASELINE (0000-0010 shipped before this guard) must only expand the schema.
     A comment line `-- contract-ok: <reason>` waives every rule for that file (a planned contract release).
     A comment line `-- data-ok: <reason>` waives only the UPDATE rule (a backfill).
  2. Baselined files never change (a shipped migration is never edited; write a new one).
  3. meta/_journal.json lists exactly the .sql files, with `when` strictly rising (drizzle skips a migration whose
     `when` is older than the last applied one).

Usage: python scripts/ci/migration_guard.py [--dir apps/web/src/db/migrations]
Exit 0 when clean, 1 with one line per problem.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DEFAULT_DIR = REPO / "apps" / "web" / "src" / "db" / "migrations"

# Shipped before the guard existed: not re-checked, but they must never change (sha256 of the LF-normalized text).
BASELINE: dict[str, str] = {
    "0000_enable_pgvector": "c5eb97caed21cf4d865a941134c12b1738340763e1fd078b4b6e608c9c60cc0c",
    "0001_init_schema": "7d7e5b283a8d07f4d73820c1d7c72a2e63d49ca1d81279a2dc9f7b85e239a534",
    "0002_updated_at_triggers": "769185b1943a2d7011675257a96d2bee29f892c30274af6981732880a296e8b8",
    "0003_photo_analysis": "e700006f1cb2fa0bc65a9bcec12bf17ce1c77303eab50748973c2dc04b7be393",
    "0004_eval_tables": "37c05f3970822e5b3b2dc4f821737daa9345ca4b007767ace938b79f9e191908",
    "0005_worker_heartbeats": "a2201e35f7064371d821b80da908914af0ef29d57d71b9403706fc43e214d127",
    "0007_videos": "017e1700df59172beb0642cdbabc5234d927fd9dda26fa9146f214676fc78b77",
    "0008_talking_videos": "257e5b5cf28f7df93d222393d778c310ac371651a7e6f5b335e0841d50e4f129",
    "0009_loras": "fa9473ede0d4d5d5698911ca98db5f663fb341c6c8e19ba1b749ffd84b3748db",
    "0010_usage_media_kinds": "7e4d61e08d16486e1a892482ba29a6ee2ba4b215f6671410ed23054cda455c9e",
}

CONTRACT_OK = re.compile(r"^\s*--\s*contract-ok:[ \t]*\S", re.IGNORECASE | re.MULTILINE)
DATA_OK = re.compile(r"^\s*--\s*data-ok:[ \t]*\S", re.IGNORECASE | re.MULTILINE)

_I = re.IGNORECASE
# (rule, pattern) on SQL with comments and string literals blanked out.
CONTRACT_RULES: list[tuple[str, re.Pattern[str]]] = [
    ("DROP TABLE", re.compile(r"\bDROP\s+TABLE\b", _I)),
    ("DROP COLUMN", re.compile(r"\bDROP\s+COLUMN\b", _I)),
    ("DROP of a type, view, schema, sequence, domain or extension",
     re.compile(r"\bDROP\s+(?:SCHEMA|TYPE|VIEW|MATERIALIZED\s+VIEW|SEQUENCE|EXTENSION|DOMAIN)\b", _I)),
    ("RENAME", re.compile(r"\bRENAME\b", _I)),
    ("TRUNCATE", re.compile(r"\bTRUNCATE\b", _I)),
    ("DELETE FROM", re.compile(r"\bDELETE\s+FROM\b", _I)),
    ("ALTER COLUMN ... TYPE", re.compile(r"\bALTER\s+(?:COLUMN\s+)?(?:\"[^\"]+\"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b", _I)),
    ("SET NOT NULL on an existing column (old code may still write NULL)", re.compile(r"\bSET\s+NOT\s+NULL\b", _I)),
    ("DROP DEFAULT (old code may rely on the default)", re.compile(r"\bDROP\s+DEFAULT\b", _I)),
]
UPDATE = re.compile(r"\bUPDATE\s+(?:ONLY\s+)?(?:\"[^\"]+\"|[\w.]+)(?:\.(?:\"[^\"]+\"|\w+))?(?:\s+(?:AS\s+)?\w+)?\s+SET\b", _I)
DROP_CONSTRAINT = re.compile(r"\bDROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?(\"[^\"]+\"|\w+)", _I)
ADD_CONSTRAINT = re.compile(r"\bADD\s+CONSTRAINT\s+(\"[^\"]+\"|\w+)", _I)
ALTER_TABLE = re.compile(r"^\s*ALTER\s+TABLE\b", _I)
BARE_DROP = re.compile(r"\bDROP\s+(?!CONSTRAINT\b|COLUMN\b|DEFAULT\b|NOT\s+NULL\b|IDENTITY\b|EXPRESSION\b)(\"[^\"]+\"|\w+)", _I)
ADD_COLUMN = re.compile(r"\bADD\s+COLUMN\b", _I)
NEXT_ACTION = re.compile(r",\s*(?:ADD|DROP|ALTER|SET|RENAME|VALIDATE|ENABLE|DISABLE)\b", _I)


@dataclass(frozen=True)
class Finding:
    line: int
    rule: str
    waived: bool = False


def blank_comments_and_strings(sql: str) -> str:
    """Same length and line breaks as `sql`, with -- and /* */ comments and '...' / "..." literals blanked.
    Double-quoted identifiers are kept (the rules match names like "jobs"); dollar-quoted bodies (DO $$ ... $$)
    stay visible, because they hold real statements."""
    out = list(sql)
    i, n = 0, len(sql)

    def blank(a: int, b: int) -> None:
        for k in range(a, b):
            if out[k] != "\n":
                out[k] = " "

    while i < n:
        c = sql[i]
        if sql.startswith("--", i):
            j = sql.find("\n", i)
            j = n if j < 0 else j
            blank(i, j)
            i = j
        elif sql.startswith("/*", i):
            j = sql.find("*/", i + 2)
            j = n if j < 0 else j + 2
            blank(i, j)
            i = j
        elif c == "'":
            j = i + 1
            while j < n:
                if sql[j] == "'" and j + 1 < n and sql[j + 1] == "'":
                    j += 2
                elif sql[j] == "'":
                    break
                else:
                    j += 1
            blank(i, min(j + 1, n))
            i = j + 1
        elif c == '"':
            j = sql.find('"', i + 1)
            i = n if j < 0 else j + 1
        else:
            i += 1
    return "".join(out)


def _name(raw: str) -> str:
    return raw.strip('"').lower()


def check_sql(sql: str) -> list[Finding]:
    """Every expand-only rule a migration's text breaks. Waived findings carry waived=True."""
    clean = blank_comments_and_strings(sql)
    contract_ok = bool(CONTRACT_OK.search(sql))
    data_ok = bool(DATA_OK.search(sql))
    found: list[Finding] = []

    def line_of(pos: int) -> int:
        return clean.count("\n", 0, pos) + 1

    def add(pos: int, rule: str, waived: bool) -> None:
        found.append(Finding(line_of(pos), rule, waived))

    for rule, pattern in CONTRACT_RULES:
        for m in pattern.finditer(clean):
            add(m.start(), rule, contract_ok)
    for m in UPDATE.finditer(clean):
        add(m.start(), "UPDATE (a backfill needs `-- data-ok: <reason>`)", contract_ok or data_ok)

    # DROP CONSTRAINT is fine only as a swap: the same name is added back in this file (constraint widening).
    added = {_name(m.group(1)) for m in ADD_CONSTRAINT.finditer(clean)}
    for m in DROP_CONSTRAINT.finditer(clean):
        if _name(m.group(1)) not in added:
            add(m.start(), f"DROP CONSTRAINT {m.group(1)} without ADD CONSTRAINT of the same name", contract_ok)

    # Statement-level rules. Splitting on ';' also splits DO $$ ... $$ bodies, which is what we want here.
    pos = 0
    for stmt in clean.split(";"):
        if ALTER_TABLE.match(stmt):
            for m in BARE_DROP.finditer(stmt):  # `ALTER TABLE t DROP c` drops a column without saying COLUMN
                add(pos + m.start(), "DROP COLUMN", contract_ok)
        for m in ADD_COLUMN.finditer(stmt):
            nxt = NEXT_ACTION.search(stmt, m.end())
            clause = stmt[m.end(): nxt.start() if nxt else len(stmt)]
            if re.search(r"\bNOT\s+NULL\b", clause, _I) and not re.search(r"\bDEFAULT\b", clause, _I):
                add(pos + m.start(), "ADD COLUMN ... NOT NULL without DEFAULT (old code's inserts would fail)", contract_ok)
        pos += len(stmt) + 1

    return sorted(found, key=lambda f: (f.line, f.rule))


def _digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def check_dir(directory: Path, baseline: dict[str, str] = BASELINE) -> tuple[list[str], list[str]]:
    """(errors, warnings) for a migrations folder. Each message starts with `<file>:<line>:`."""
    errors: list[str] = []
    warnings: list[str] = []
    files = {p.stem: p for p in sorted(directory.glob("*.sql"))}

    for tag, digest in baseline.items():
        path = files.get(tag)
        if path is None:
            errors.append(f"{tag}.sql:1: a shipped migration was deleted (migrations are forward-only)")
        elif _digest(path) != digest:
            errors.append(f"{path.name}:1: a shipped migration was edited; put the change in a NEW migration")

    for tag, path in files.items():
        if tag in baseline:
            continue
        for f in check_sql(path.read_text(encoding="utf-8")):
            msg = f"{path.name}:{f.line}: {f.rule}"
            if f.waived:
                warnings.append(msg + " (waived by contract-ok / data-ok)")
            else:
                errors.append(msg + " - not expand-only; see docs/runbooks/release.md")

    journal_path = directory / "meta" / "_journal.json"
    if not journal_path.is_file():
        errors.append("meta/_journal.json:1: missing")
        return errors, warnings
    entries = sorted(json.loads(journal_path.read_text(encoding="utf-8"))["entries"], key=lambda e: e["idx"])
    tags = [e["tag"] for e in entries]
    for tag in sorted(set(files) - set(tags)):
        errors.append(f"{tag}.sql:1: not in meta/_journal.json (drizzle would never apply it)")
    for tag in sorted(set(tags) - set(files)):
        errors.append(f"meta/_journal.json:1: lists {tag} but {tag}.sql does not exist")
    for prev, cur in zip(entries, entries[1:]):
        if cur["when"] <= prev["when"]:
            errors.append(
                f"meta/_journal.json:1: {cur['tag']} has `when` {cur['when']} <= {prev['tag']}'s {prev['when']}; "
                "drizzle skips it on a DB that already has the later one"
            )
    return errors, warnings


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--dir", type=Path, default=DEFAULT_DIR)
    args = ap.parse_args(argv)
    errors, warnings = check_dir(args.dir)
    gha = os.environ.get("GITHUB_ACTIONS") == "true"
    try:
        rel = args.dir.resolve().relative_to(REPO).as_posix()
    except ValueError:
        rel = args.dir.as_posix()
    for kind, msgs in (("warning", warnings), ("error", errors)):
        for msg in msgs:
            name, line, text = msg.split(":", 2)
            print(f"::{kind} file={rel}/{name},line={line}::{text.strip()}" if gha else f"{kind}: {rel}/{msg}")
    if errors:
        print(f"{len(errors)} problem(s). Expand/contract rules: docs/runbooks/release.md")
        return 1
    print(f"migrations OK ({len(list(args.dir.glob('*.sql')))} files, {len(BASELINE)} baselined)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
