"""scripts/ci/migration_guard.py: new migrations may only expand the schema (offline, no DB)."""

from __future__ import annotations

import importlib.util
import json
import shutil
import sys
from pathlib import Path

import pytest

import clihelp

GUARD_PATH = clihelp.PYTHON_DIR.parent / "scripts" / "ci" / "migration_guard.py"
_spec = importlib.util.spec_from_file_location("migration_guard", GUARD_PATH)
guard = importlib.util.module_from_spec(_spec)
sys.modules["migration_guard"] = guard  # dataclasses look the module up while the file runs
_spec.loader.exec_module(guard)

REAL_DIR = clihelp.PYTHON_DIR.parent / "apps" / "web" / "src" / "db" / "migrations"


def rules(sql: str) -> list[str]:
    return [f.rule for f in guard.check_sql(sql) if not f.waived]


def test_the_repo_migrations_pass_and_0000_to_0010_are_baselined():
    errors, _ = guard.check_dir(REAL_DIR)
    assert errors == []
    assert {f"{i:04d}" for i in (0, 1, 2, 3, 4, 5, 7, 8, 9, 10)} == {t[:4] for t in guard.BASELINE}


@pytest.mark.parametrize(
    "sql",
    [
        'DROP TABLE "videos";',
        'ALTER TABLE "videos" DROP COLUMN "fps";',
        'ALTER TABLE "videos" DROP "fps";',
        'ALTER TABLE "videos" RENAME COLUMN "fps" TO "frame_rate";',
        'ALTER TABLE "videos" RENAME TO "clips";',
        "TRUNCATE jobs;",
        "DELETE FROM jobs WHERE type = 'x';",
        'ALTER TABLE "jobs" ALTER COLUMN "attempts" TYPE bigint;',
        'ALTER TABLE "jobs" ALTER COLUMN "attempts" SET DATA TYPE bigint;',
        'ALTER TABLE "jobs" ALTER COLUMN "note" SET NOT NULL;',
        'ALTER TABLE "jobs" ALTER COLUMN "note" DROP DEFAULT;',
        'ALTER TABLE "jobs" ADD COLUMN "note" text NOT NULL;',
        'ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";',
        "DROP TYPE job_kind;",
        'UPDATE "generations" g SET "lora_id" = NULL;',
        'UPDATE public.jobs SET status = \'x\';',
        "DO $$ BEGIN DELETE FROM jobs; END $$;",
    ],
)
def test_contracting_statements_fail(sql: str):
    assert rules(sql), sql


@pytest.mark.parametrize(
    "sql",
    [
        'CREATE TABLE "clips" ("id" uuid PRIMARY KEY, "name" text NOT NULL);',
        'ALTER TABLE "jobs" ADD COLUMN "note" text;',
        'ALTER TABLE "jobs" ADD COLUMN "tries" integer DEFAULT 0 NOT NULL;',
        'ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "tries" integer NOT NULL DEFAULT 0, ADD COLUMN "x" text;',
        'ALTER TABLE "jobs" ALTER COLUMN "note" DROP NOT NULL;',
        'ALTER TABLE "jobs" ALTER COLUMN "note" SET DEFAULT \'\';',
        # Constraint widening: drop and add back the same name.
        'ALTER TABLE "jobs" DROP CONSTRAINT IF EXISTS "jobs_type_check";--> statement-breakpoint\n'
        'ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("jobs"."type" IN (\'a\',\'b\'));',
        # The words in FK actions, triggers, comments and strings are not statements.
        'ALTER TABLE "a" ADD CONSTRAINT "a_fk" FOREIGN KEY ("u") REFERENCES "user"("id") ON DELETE cascade ON UPDATE no action;',
        "CREATE TRIGGER t BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();",
        "-- we do not DROP TABLE or RENAME anything here\nCREATE INDEX i ON jobs (id);",
        "/* DELETE FROM jobs */ CREATE INDEX i ON jobs (id);",
        "INSERT INTO notes (body) VALUES ('please DROP TABLE x; TRUNCATE y');",
        "CREATE INDEX IF NOT EXISTS i ON jobs (created_at);",
        "DROP INDEX IF EXISTS old_idx;",
    ],
)
def test_expanding_statements_pass(sql: str):
    assert rules(sql) == [], sql


def test_contract_ok_waives_everything_and_data_ok_only_update():
    drop = 'ALTER TABLE "videos" DROP COLUMN "fps";'
    upd = 'UPDATE "videos" SET "fps" = 24 WHERE "fps" IS NULL;'
    assert rules("-- contract-ok: fps unused since release 12\n" + drop) == []
    assert rules("-- data-ok: backfill fps for old rows\n" + upd) == []
    assert rules("-- data-ok: backfill\n" + drop) == ["DROP COLUMN"]
    assert rules("-- contract-ok:\n" + drop) == ["DROP COLUMN"], "a reason is required"
    waived = guard.check_sql("-- contract-ok: planned\n" + drop)
    assert waived and all(f.waived for f in waived)


def test_findings_carry_the_line_number():
    sql = "CREATE INDEX i ON jobs (id);\n\nALTER TABLE jobs\n  DROP COLUMN note;\n"
    assert [(f.line, f.rule) for f in guard.check_sql(sql)] == [(4, "DROP COLUMN")]


def _copy(tmp_path: Path) -> Path:
    d = tmp_path / "migrations"
    shutil.copytree(REAL_DIR, d)
    return d


def _add(d: Path, tag: str, sql: str, when: int | None = None) -> None:
    (d / f"{tag}.sql").write_text(sql, encoding="utf-8")
    journal = json.loads((d / "meta" / "_journal.json").read_text(encoding="utf-8"))
    last = journal["entries"][-1]
    journal["entries"].append({**last, "idx": last["idx"] + 1, "tag": tag, "when": when or last["when"] + 1})
    (d / "meta" / "_journal.json").write_text(json.dumps(journal), encoding="utf-8")


def test_a_new_contracting_migration_fails_the_folder(tmp_path: Path):
    d = _copy(tmp_path)
    _add(d, "0011_bad", 'ALTER TABLE "videos" DROP COLUMN "fps";')
    errors, _ = guard.check_dir(d)
    assert errors and errors[0].startswith("0011_bad.sql:1: DROP COLUMN")
    assert guard.main(["--dir", str(d)]) == 1


def test_a_new_expanding_migration_passes(tmp_path: Path):
    d = _copy(tmp_path)
    _add(d, "0011_good", 'ALTER TABLE "videos" ADD COLUMN "fps" integer;')
    assert guard.check_dir(d) == ([], [])
    assert guard.main(["--dir", str(d)]) == 0


def test_shipped_migrations_never_change(tmp_path: Path):
    d = _copy(tmp_path)
    f = d / "0005_worker_heartbeats.sql"
    f.write_text(f.read_text(encoding="utf-8") + "\n-- edited\n", encoding="utf-8")
    errors, _ = guard.check_dir(d)
    assert errors == ["0005_worker_heartbeats.sql:1: a shipped migration was edited; put the change in a NEW migration"]


def test_crlf_checkout_does_not_count_as_an_edit(tmp_path: Path):
    d = _copy(tmp_path)
    f = d / "0005_worker_heartbeats.sql"
    f.write_bytes(f.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
    assert guard.check_dir(d)[0] == []


def test_journal_must_match_files_and_rise(tmp_path: Path):
    d = _copy(tmp_path)
    (d / "0011_orphan.sql").write_text("CREATE INDEX i ON jobs (id);", encoding="utf-8")
    assert any("0011_orphan.sql:1: not in meta/_journal.json" in e for e in guard.check_dir(d)[0])

    d2 = _copy(tmp_path / "b")
    _add(d2, "0011_old", "CREATE INDEX i ON jobs (id);", when=1)
    assert any("drizzle skips it" in e for e in guard.check_dir(d2)[0])
