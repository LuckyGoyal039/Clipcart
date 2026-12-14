"""Prompt-set versioning, modes and the run plan (pure, fast)."""

from __future__ import annotations

import json
import shutil
from collections import Counter
from pathlib import Path

import pytest

from benchutil import make_config
from clipcart_bench import config as cfg
from clipcart_bench.plan import build_plan, cells, method_order
from clipcart_bench.prompts import (
    CATEGORIES,
    PROMPTS_DIR,
    PromptSetError,
    canonical_sha256,
    load_prompt_set,
    render,
)


# ------------------------------------------------------------------ prompt set
def test_v1_has_8_categories_of_3_unique_prompts_and_matches_lock():
    ps = load_prompt_set("v1")
    assert len(ps.prompts) == 24
    assert len({p.id for p in ps.prompts}) == 24
    assert Counter(p.category for p in ps.prompts) == {c: 3 for c in CATEGORIES}
    lock = json.loads((PROMPTS_DIR / "LOCK.json").read_text(encoding="utf-8"))
    assert lock["v1"] == ps.sha256


def test_prompts_never_name_a_person():
    ps = load_prompt_set("v1")
    for p in ps.prompts:
        # no capitalised words except the first: a proper name would be capitalised
        words = p.scene.split()
        assert all(not w[0].isupper() for w in words[1:]), p.scene


@pytest.fixture
def prompt_copy(tmp_path: Path) -> Path:
    d = tmp_path / "prompts"
    shutil.copytree(PROMPTS_DIR, d)
    return d


def test_an_edited_prompt_file_is_refused(prompt_copy: Path):
    p = prompt_copy / "v1.json"
    data = json.loads(p.read_text(encoding="utf-8"))
    data["prompts"][0]["scene"] += " smiling"
    p.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(PromptSetError, match="was edited"):
        load_prompt_set("v1", prompt_copy)


def test_whitespace_and_line_endings_do_not_break_the_lock(prompt_copy: Path):
    p = prompt_copy / "v1.json"
    data = json.loads(p.read_text(encoding="utf-8"))
    p.write_bytes(json.dumps(data, indent=7).replace("\n", "\r\n").encode("utf-8"))
    assert load_prompt_set("v1", prompt_copy).sha256 == load_prompt_set("v1").sha256


def test_a_new_version_without_a_lock_entry_is_refused(prompt_copy: Path):
    data = json.loads((prompt_copy / "v1.json").read_text(encoding="utf-8"))
    data["version"] = "v2"
    (prompt_copy / "v2.json").write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(PromptSetError, match="no entry for v2"):
        load_prompt_set("v2", prompt_copy)
    lock = json.loads((prompt_copy / "LOCK.json").read_text(encoding="utf-8"))
    lock["v2"] = canonical_sha256(data)
    (prompt_copy / "LOCK.json").write_text(json.dumps(lock), encoding="utf-8")
    assert load_prompt_set("v2", prompt_copy).version == "v2"


@pytest.mark.parametrize(
    "mutate, match",
    [
        (lambda d: d["prompts"].append(dict(d["prompts"][0])), "unique"),
        (lambda d: d["prompts"].pop(), "has 2 prompts"),
        (lambda d: d["prompts"][0].update(category="nsfw"), "unknown category"),
        (lambda d: d["prompts"][0].update(extra=1), "exactly"),
        (lambda d: d.update(negativePrompt=" "), "negativePrompt"),
    ],
)
def test_malformed_sets_are_refused_before_the_lock(prompt_copy: Path, mutate, match):
    p = prompt_copy / "v1.json"
    data = json.loads(p.read_text(encoding="utf-8"))
    mutate(data)
    p.write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises(PromptSetError, match=match):
        load_prompt_set("v1", prompt_copy)


def test_every_method_gets_the_same_text_including_the_descriptor():
    ps = load_prompt_set("v1")
    d = "a woman in her 30s with short curly black hair"
    texts = {m: render(d, ps.prompts[0].scene) for m in ("prompt_only", "instantid")}
    assert len(set(texts.values())) == 1
    assert texts["instantid"].startswith(d + ", ")
    with pytest.raises(ValueError):
        render(" ", "x")


# ------------------------------------------------------------------ modes and plan
def test_smoke_has_4_items_closeup_and_profile_and_quick_has_128():
    smoke = make_config("smoke")
    assert smoke.n_images == 4 and len(build_plan(smoke)) == 4
    assert {i.cell.prompt_id.split("-")[0] for i in build_plan(smoke)} == {"closeup", "profile"}
    quick = make_config("quick")
    assert quick.n_images == 128 and len(build_plan(quick)) == 128
    assert len(set(i.key for i in build_plan(quick))) == 128
    assert quick.settings.steps == 16 and quick.settings.width == 768


def test_methods_alternate_per_cell_and_each_cell_is_complete():
    plan = build_plan(make_config("quick"))
    by_cell: dict[int, list[str]] = {}
    for it in plan:
        by_cell.setdefault(it.cell.index, []).append(it.method)
    firsts = Counter(v[0] for v in by_cell.values())
    assert firsts["prompt_only"] == firsts["instantid"] == 32
    assert all(sorted(v) == ["instantid", "prompt_only"] for v in by_cell.values())
    # cell-major: the items of one cell are adjacent
    idx = [it.cell.index for it in plan]
    assert idx == sorted(idx)
    assert method_order(("a", "b"), 0) == ("a", "b") and method_order(("a", "b"), 1) == ("b", "a")


def test_max_images_cuts_whole_cells_only():
    conf = make_config("quick")
    for limit in (0, 1, 2, 3, 7, 127):
        plan = build_plan(conf, max_images=limit)
        assert len(plan) == (limit // 2) * 2
        assert Counter(i.cell.index for i in plan) == {c: 2 for c in set(i.cell.index for i in plan)}


def test_a_cut_run_still_covers_every_subject():
    conf = make_config("quick")
    plan = build_plan(conf, max_images=8)
    assert {i.cell.subject for i in plan} == set(conf.subject_codes)


def test_cells_are_deterministic():
    a, b = cells(make_config("quick")), cells(make_config("quick"))
    assert a == b


# ------------------------------------------------------------------ config hash
def test_config_hash_changes_with_anything_that_changes_a_number():
    base = make_config("quick")
    h = base.config_sha256()
    assert h == make_config("quick").config_sha256()
    for over in (
        {"git_commit": "beef"},
        {"prompt_set_sha256": "sha256:other"},
        {"subject_set_sha256": "sha256:x"},
        {"calibration_sha256": "sha256:y"},
        {"analyzer_version": "a2"},
        {"model_revisions": {"sdxl": "other"}},
        {"seeds": (1001,)},
        {"overrides": {"steps": 12}},
    ):
        assert make_config("quick", **over).config_sha256() != h, over
    # notes are not part of the hash
    assert make_config("quick", notes=("hello",)).config_sha256() == h


def test_lora_is_not_available_and_unknown_methods_are_refused():
    with pytest.raises(cfg.NotAvailableYet):
        cfg.check_methods(["instantid", "lora"])
    with pytest.raises(ValueError):
        cfg.check_methods(["ipadapter"])
    with pytest.raises(ValueError):
        cfg.check_methods(["instantid", "instantid"])
    assert cfg.check_methods(["prompt_only", "instantid"]) == ("prompt_only", "instantid")


def test_run_names_are_safe():
    for bad in ("", "A-run", "../x", "a b", "x" * 70, "-run"):
        with pytest.raises(ValueError):
            cfg.check_run_name(bad)
    assert cfg.check_run_name("quick-2026-12-08") == "quick-2026-12-08"


def test_git_state_reads_commit_and_dirty_and_fails_safe():
    calls = {"rev-parse": "abc123\n", "status": " M x.py\n"}
    st = cfg.git_state(Path("."), runner=lambda a: calls[a[0]])
    assert st == cfg.GitState("abc123", True)

    def boom(a):
        raise OSError("no git")

    assert cfg.git_state(Path("."), runner=boom) == cfg.GitState("unknown", True)


def test_bench_home_respects_env(monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPCART_BENCH_HOME", str(tmp_path))
    assert cfg.run_dir("smoke-1") == tmp_path / "runs" / "smoke-1"
