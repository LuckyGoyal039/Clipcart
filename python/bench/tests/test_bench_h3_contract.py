"""Hostile: the openapi BenchmarkRun contract against a REAL staged public summary (not just the
model's field names), and migration 0004's shape against the DDL in design doc §3 (copied from FINAL-PLAN §5).

Plan refs: §4 'summary.py pydantic models in the camelCase openapi BenchmarkRun shape'; §6 OpenAPI
changes; §7 test_runner_fake 'A summary pydantic dump has the same field names as the openapi
BenchmarkRun'; §5 DDL (replaces design §3 draft); docs/02-system-design.md §3.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path

import pytest
import yaml

import h3util as hu
from clipcart_bench import publish
from clipcart_bench import summary as sm

DESIGN = Path(__file__).resolve().parents[3] / "docs" / "02-system-design.md"  # its section 3 carries the plan's DDL


def _openapi(repo_dir):
    return yaml.safe_load((repo_dir / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))


def _resolve(doc, schema):
    while "$ref" in schema:
        node = doc
        for part in schema["$ref"].lstrip("#/").split("/"):
            node = node[part]
        schema = node
    if "allOf" in schema:
        merged = {"type": "object", "properties": {}}
        for sub in schema["allOf"]:
            merged["properties"].update(_resolve(doc, sub).get("properties", {}))
        return merged
    return schema


def validate(doc, schema, value, path="$", errors=None, exact_keys=True):
    """A small openapi-3.1 subset validator: $ref, allOf, type (incl. lists with null), enum,
    pattern, items, min/maxItems, properties (exact key sets), additionalProperties."""
    errors = [] if errors is None else errors
    s = _resolve(doc, schema)
    types = s.get("type")
    types = [types] if isinstance(types, str) else (types or [])
    py = {"string": str, "integer": int, "number": (int, float), "boolean": bool, "array": list,
          "object": dict, "null": type(None)}
    if types:
        ok = any(isinstance(value, py[t]) and not (t in ("integer", "number") and isinstance(value, bool))
                 for t in types)
        if not ok:
            errors.append(f"{path}: {value!r} is not {types}")
            return errors
    if "enum" in s and value not in s["enum"]:
        errors.append(f"{path}: {value!r} not in enum {s['enum']}")
    if "pattern" in s and isinstance(value, str) and not re.search(s["pattern"], value):
        errors.append(f"{path}: {value!r} does not match {s['pattern']}")
    if isinstance(value, list):
        if "minItems" in s and len(value) < s["minItems"]:
            errors.append(f"{path}: fewer than {s['minItems']} items")
        if "maxItems" in s and len(value) > s["maxItems"]:
            errors.append(f"{path}: more than {s['maxItems']} items")
        for i, v in enumerate(value):
            if "items" in s:
                validate(doc, s["items"], v, f"{path}[{i}]", errors, exact_keys)
    if isinstance(value, dict):
        props = s.get("properties")
        if props is not None:
            if exact_keys and set(value) != set(props):
                errors.append(f"{path}: keys differ: extra {sorted(set(value) - set(props))}, "
                              f"missing {sorted(set(props) - set(value))}")
            for k, v in value.items():
                if k in props:
                    validate(doc, props[k], v, f"{path}.{k}", errors, exact_keys)
        ap = s.get("additionalProperties")
        if isinstance(ap, dict):
            for k, v in value.items():
                validate(doc, ap, v, f"{path}.{k}", errors, exact_keys)
    return errors


@pytest.fixture
def staged(run3, tmp_path):
    hu.as_quick(run3)
    return publish.stage(run3, tmp_path)["summary"]


def test_a_staged_public_summary_validates_against_openapi_benchmark_run(staged, repo_dir):
    doc = _openapi(repo_dir)
    errs = validate(doc, {"$ref": "#/components/schemas/BenchmarkRun"}, staged)
    assert errs == [], "\n".join(errs[:20])


def test_the_published_summary_round_trips_through_the_pydantic_contract_model(staged):
    """summary.py is 'the run summary, in the camelCase shape of the openapi BenchmarkRun'. What publish
    actually writes (with samples, incl. the reference sample) must validate against that model."""
    m = sm.BenchmarkRun.model_validate(staged)
    assert m.model_dump(by_alias=True, mode="json") == staged


def test_openapi_keeps_mode_quick_full_and_the_public_wording(repo_dir):
    """§6: `mode` stays [quick, full]; run description 'synthetic or publicly consented subjects only';
    facenetMean becomes sfaceMean."""
    doc = _openapi(repo_dir)
    s = doc["components"]["schemas"]
    assert s["BenchmarkRunSummary"]["properties"]["mode"]["enum"] == ["quick", "full"]
    get = doc["paths"]["/api/v1/benchmarks/runs/{runId}"]["get"]
    assert "synthetic or publicly consented subjects only" in get["summary"]
    keys: set[str] = set()

    def walk(node):
        if isinstance(node, dict):
            keys.update(node.get("properties", {}) if isinstance(node.get("properties"), dict) else {})
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk({k: v for k, v in s.items() if k.startswith("Benchmark")})
    assert not [k for k in keys if "facenet" in k.lower()] and "sfaceMean" in keys
    assert get.get("security") == [] and doc["paths"]["/api/v1/benchmarks/runs"]["get"].get("security") == []


def test_every_plan_named_field_is_in_the_contract(repo_dir):
    """§6 lists the fields BenchmarkRun gains; each must exist in the openapi (and so in the model)."""
    s = _openapi(repo_dir)["components"]["schemas"]
    summ = set(s["BenchmarkRunSummary"]["properties"])
    assert {"promptSetVersion", "subjectSet", "costBasis", "gpuType", "ciWarning"} <= summ
    run = s["BenchmarkRun"]["allOf"][1]["properties"]
    assert {"arcface", "arcfaceCi95", "sface", "far", "tarCeiling", "nImpostor", "nIdentities", "warning"} <= set(
        run["threshold"]["properties"])
    row = set(s["BenchmarkMethodRow"]["properties"])
    assert {"identityPassRateNoCopy", "identityPassRateNoCopyCi95", "copiesReference", "refGap", "floor",
            "identityLift", "sfaceMean", "sfacePassRate", "failedCount", "n"} <= row
    rates = [k for k in row if k.endswith(("Rate", "Mean")) and not k.startswith("failure")]
    assert all(f"{k}Ci95" in row for k in rates), [k for k in rates if f"{k}Ci95" not in row]
    assert {"ceiling", "pairedDiff", "byCategory", "pools", "samples"} <= set(run)
    assert set(run["samples"]["items"]["properties"]) == {"faceMethod", "subjectCode", "promptId", "category", "seed",
                                                           "thumbUrl", "arcface", "pass"}


def test_summary_counts_agree_with_the_ledger(run3, staged):
    """§7 hostile target: 'a schema-valid but wrong summary, checked against n'."""
    recs = [json.loads(x) for x in (run3 / "ledger.jsonl").read_text().splitlines()]
    per_method = Counter(r["faceMethod"] for r in recs)
    board = {m["faceMethod"]: m for m in staged["leaderboard"]}
    assert {k: v["n"] for k, v in board.items()} == dict(per_method)
    assert staged["imageCount"] == len(recs) == sum(v["n"] for v in board.values())
    assert staged["subjectCount"] == len({r["subject"] for r in recs})
    for m, row in board.items():
        fails = sum(1 for r in recs if r["faceMethod"] == m and not r.get("identityPass"))
        assert row["identityPassRate"] == pytest.approx(1 - fails / row["n"], abs=1e-4)
        assert row["failedCount"] == sum(1 for r in recs if r["faceMethod"] == m and r["status"] == "failed")
    for cat in staged["byCategory"]:
        assert sum(r["n"] for r in cat["leaderboard"]) == sum(1 for r in recs if r["category"] == cat["category"])


# ------------------------------------------------------------------ migration 0004 vs plan §5
def _ddl_columns(sql: str, table: str) -> dict[str, str]:
    m = re.search(rf'CREATE TABLE "?{table}"? \((.*?)\n\);', sql, re.S)
    assert m, table
    body = m.group(1)
    cols = {}
    for part in re.split(r",\s*(?![^()]*\))", body):
        part = re.sub(r"--[^\n]*", "", part).strip()
        if not part or re.match(r"(CONSTRAINT|CHECK|UNIQUE|PRIMARY)\b", part):
            continue
        name = part.split()[0].strip('"')
        cols[name] = part
    return cols


def _norm(col: str) -> tuple[str, bool, str | None]:
    c = col.lower().replace('"', "")
    typ = re.split(r"\s+", c, maxsplit=1)[1]
    typ = re.split(r"\s(primary|not|default|references|check|unique)\b", typ)[0].strip()
    typ = {"timestamp with time zone": "timestamptz"}.get(typ, typ).replace(" ", "")
    notnull = "not null" in c or "primary key" in c
    d = re.search(r"default\s+('?[\w().-]+'?)", c)
    default = d.group(1).strip("'") if d else None
    return typ, notnull, default


def _plan_sql() -> str:
    text = DESIGN.read_text(encoding="utf-8")
    return text.split("-- Test bench (M5), migration 0004_eval_tables", 1)[1].split("```", 1)[0]


def _mig(repo_dir) -> str:
    return (repo_dir / "apps/web/src/db/migrations/0004_eval_tables.sql").read_text(encoding="utf-8")


@pytest.mark.parametrize("table", ["eval_runs", "eval_results"])
def test_migration_columns_types_nullability_and_defaults_match_the_plan(repo_dir, table):
    plan = {}
    for line in _plan_sql().split(f"CREATE TABLE {table} (", 1)[1].split("\n);", 1)[0].splitlines():
        line = re.sub(r"--.*", "", line).strip().rstrip(",")
        for part in re.split(r",\s+(?=[a-z_0-9]+ (?:uuid|text|boolean|jsonb|integer|numeric|timestamptz|real|bigint)\b)",
                             line):
            part = re.sub(r"--.*", "", part).strip()
            if part and not part.startswith(("CHECK", "UNIQUE")):
                plan[part.split()[0]] = part
    mig = _ddl_columns(_mig(repo_dir), table)
    assert set(mig) == set(plan), (sorted(set(mig) ^ set(plan)))
    diffs = {k: (_norm(plan[k]), _norm(mig[k])) for k in plan if _norm(plan[k]) != _norm(mig[k])}
    assert diffs == {}, diffs


def test_migration_constraints_match_the_plan(repo_dir):
    sql = _mig(repo_dir)
    flat = re.sub(r'"', "", re.sub(r"\s+", " ", sql))
    assert "CHECK (NOT eval_runs.published OR (eval_runs.mode <> 'smoke' AND eval_runs.status = 'done' AND " \
           "eval_runs.summary IS NOT NULL AND NOT eval_runs.git_dirty))" in flat
    assert "eval_runs.mode IN ('smoke','quick','full')" in flat
    assert "eval_runs.status IN ('running','paused','done','failed')" in flat
    assert "eval_results.subject_code ~ '^S[0-9]{2,3}$'" in flat
    assert "eval_results.subject_kind IN ('synthetic','consented')" in flat
    assert "eval_results.status IN ('succeeded','failed')" in flat
    assert "UNIQUE(run_id,subject_code,prompt_id,base_model,face_method,seed)" in flat
    assert re.search(r"FOREIGN KEY \(run_id\) REFERENCES (public\.)?eval_runs\(id\) ON DELETE cascade", flat)
    assert "CONSTRAINT eval_runs_name_unique UNIQUE(name)" in flat
    assert re.search(r"CREATE TRIGGER eval_runs_set_updated_at BEFORE UPDATE ON eval_runs FOR EACH ROW "
                     r"EXECUTE FUNCTION set_updated_at\(\)", flat)
    assert "eval_results_run_idx ON eval_results USING btree (run_id,face_method)" in flat


def test_migration_is_journalled_after_0003_and_is_the_only_eval_migration(repo_dir):
    """R12 / §5: migration 0004 after A's 0003; check _journal.json."""
    mig_dir = repo_dir / "apps/web/src/db/migrations"
    j = json.loads((mig_dir / "meta/_journal.json").read_text())
    tags = [e["tag"] for e in j["entries"]]
    assert tags.index("0004_eval_tables") == tags.index("0003_photo_analysis") + 1
    others = [p.name for p in mig_dir.glob("*.sql") if p.name != "0004_eval_tables.sql"
              and "eval_" in p.read_text(encoding="utf-8")]
    assert others == []
