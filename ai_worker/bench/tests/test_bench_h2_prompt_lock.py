"""Prompt set v1 and its LOCK (plan §2, §7 test_prompts_plan).

  §2  "ai_worker/bench/prompts/v1.json holds {version, negativePrompt, prompts:[{id, category, scene}]}:
       8 categories x 3 prompts = 24." / "prompts/LOCK.json pins the sha256 of v1. Any edit needs a v2."
  prompts.py docstring: "The lock hashes the CANONICAL JSON ..., so a git line-ending conversion on
       Windows does not break it, while any change of a word does."
"""

from __future__ import annotations

import json
import shutil

import pytest

from clipcart_bench import prompts as P


@pytest.fixture
def pdir(tmp_path):
    d = tmp_path / "prompts"
    shutil.copytree(P.PROMPTS_DIR, d)
    return d


def data_of(d):
    return json.loads((d / "v1.json").read_text(encoding="utf-8"))


def save(d, data, **kw):
    (d / "v1.json").write_text(json.dumps(data, **kw), encoding="utf-8")


def test_committed_v1_matches_lock_with_24_prompts_8_categories():
    ps = P.load_prompt_set("v1")
    assert len(ps.prompts) == 24 and len({p.id for p in ps.prompts}) == 24
    assert sorted({p.category for p in ps.prompts}) == sorted(P.CATEGORIES)
    lock = json.loads((P.PROMPTS_DIR / "LOCK.json").read_text())
    assert lock["v1"] == ps.sha256


@pytest.mark.parametrize("how", ["word", "trailing_space", "case", "negative", "category_swap", "id_rename"])
def test_any_content_edit_is_refused(pdir, how):
    d = data_of(pdir)
    if how == "word":
        d["prompts"][5]["scene"] = d["prompts"][5]["scene"].replace(" ", " very ", 1)
    elif how == "trailing_space":
        d["prompts"][0]["scene"] += " "
    elif how == "case":
        d["prompts"][0]["scene"] = d["prompts"][0]["scene"].upper()
    elif how == "negative":
        d["negativePrompt"] += ", blurry"
    elif how == "category_swap":
        a, b = d["prompts"][0], d["prompts"][-1]
        a["category"], b["category"] = b["category"], a["category"]
    elif how == "id_rename":
        d["prompts"][0]["id"] = d["prompts"][0]["id"] + "x"
    save(pdir, d, indent=2)
    with pytest.raises(P.PromptSetError, match="edited"):
        P.load_prompt_set("v1", pdir)


def test_reordering_prompts_is_refused(pdir):
    d = data_of(pdir)
    d["prompts"] = list(reversed(d["prompts"]))
    save(pdir, d)
    with pytest.raises(P.PromptSetError):
        P.load_prompt_set("v1", pdir)


@pytest.mark.parametrize("fmt", ["compact", "indent4", "crlf"])
def test_pure_formatting_changes_are_accepted(pdir, fmt):
    d = data_of(pdir)
    if fmt == "compact":
        save(pdir, d, separators=(",", ":"))
    elif fmt == "indent4":
        save(pdir, d, indent=4, sort_keys=True)
    elif fmt == "crlf":
        (pdir / "v1.json").write_bytes(json.dumps(d, indent=2).replace("\n", "\r\n").encode("utf-8"))
    assert P.load_prompt_set("v1", pdir).sha256 == P.load_prompt_set("v1").sha256


def test_missing_corrupt_or_entryless_lock_is_refused(pdir):
    (pdir / "LOCK.json").unlink()
    with pytest.raises(P.PromptSetError, match="LOCK"):
        P.load_prompt_set("v1", pdir)
    (pdir / "LOCK.json").write_text("{oops")
    with pytest.raises(P.PromptSetError, match="LOCK"):
        P.load_prompt_set("v1", pdir)
    (pdir / "LOCK.json").write_text(json.dumps({"v2": "sha256:x"}))
    with pytest.raises(P.PromptSetError, match="no entry for v1"):
        P.load_prompt_set("v1", pdir)
    (pdir / "LOCK.json").write_text(json.dumps(["v1"]))
    with pytest.raises(P.PromptSetError):
        P.load_prompt_set("v1", pdir)


def test_new_version_without_a_lock_entry_is_refused(pdir):
    d = data_of(pdir)
    d["version"] = "v2"
    (pdir / "v2.json").write_text(json.dumps(d), encoding="utf-8")
    with pytest.raises(P.PromptSetError, match="no entry for v2"):
        P.load_prompt_set("v2", pdir)


@pytest.mark.parametrize("how", ["extra_prompt", "extra_key", "dup_id", "version_field", "empty_scene", "missing_prompt"])
def test_structurally_invalid_sets_are_refused(pdir, how):
    d = data_of(pdir)
    if how == "extra_prompt":
        d["prompts"].append({"id": "closeup-9", "category": "closeup", "scene": "x"})
    elif how == "extra_key":
        d["prompts"][0]["weight"] = 2
    elif how == "dup_id":
        d["prompts"][1]["id"] = d["prompts"][0]["id"]
    elif how == "version_field":
        d["version"] = "v1.1"
    elif how == "empty_scene":
        d["prompts"][0]["scene"] = "   "
    elif how == "missing_prompt":
        d["prompts"].pop()
    save(pdir, d)
    with pytest.raises(P.PromptSetError):
        P.load_prompt_set("v1", pdir)
