"""The summary model and the openapi BenchmarkRun contract have exactly the same field names."""

from __future__ import annotations

import yaml

from clipcart_bench import summary as sm


def _schemas(repo_dir):
    doc = yaml.safe_load((repo_dir / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))
    return doc["components"]["schemas"]


def _aliases(model) -> set[str]:
    return {f.alias or name for name, f in model.model_fields.items()}


def test_benchmark_run_fields_match(repo_dir):
    s = _schemas(repo_dir)
    run = s["BenchmarkRun"]["allOf"]
    props = set(s["BenchmarkRunSummary"]["properties"]) | set(run[1]["properties"])
    assert props == _aliases(sm.BenchmarkRun)


def test_method_row_threshold_and_nested_fields_match(repo_dir):
    s = _schemas(repo_dir)
    assert set(s["BenchmarkMethodRow"]["properties"]) == _aliases(sm.MethodRow)
    extra = s["BenchmarkRun"]["allOf"][1]["properties"]
    assert set(extra["threshold"]["properties"]) == _aliases(sm.Threshold)
    assert set(extra["pairedDiff"]["items"]["properties"]) == _aliases(sm.PairedDiff)
    assert set(extra["byCategory"]["items"]["properties"]) == _aliases(sm.CategoryRow)
    assert set(extra["pools"]["items"]["properties"]) == _aliases(sm.PoolRow)
    assert set(extra["samples"]["items"]["properties"]) == _aliases(sm.Sample)


def test_facenet_is_gone_from_the_bench_contract(repo_dir):
    props = _schemas(repo_dir)["BenchmarkMethodRow"]["properties"]
    assert not any("facenet" in k.lower() for k in props) and "sfaceMean" in props
