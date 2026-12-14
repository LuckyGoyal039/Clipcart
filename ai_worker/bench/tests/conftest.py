"""Bench fixtures: a frozen fake subject set (built once per session) and a fresh fake runtime.

The root conftest (ai_worker/conftest.py) already installs the socket guard, the offline env and an
EMPTY models dir, so nothing here can download or load real weights.
"""

from __future__ import annotations

import functools
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

import benchcli
import benchfakes as bf
import fakes
from benchutil import make_config
from clipcart_bench import store
from clipcart_bench import subjects as sj
from clipcart_bench.prompts import load_prompt_set
from clipcart_bench.runner import Guards, LocalExecutor, Runner
from clipcart_bench.scorers import OutputScorer

TAU = 0.30
TAU_SFACE = 0.20
YAWS = [0, 15, -15, 20, -20, 25, -25, 30, -30, 14, -14, 18, -18, 22]


@dataclass
class BenchSet:
    manifest: Path
    photo_root: Path
    cache: Path


def _render(identity: int):
    @functools.lru_cache(maxsize=None)
    def render(slot: int, attempt: int) -> sj.PhotoSource:
        r = 100 * slot + attempt
        return sj.PhotoSource(bf.fake_photo(identity, r, yaw=YAWS[slot]), f"seed:{7_000_000 + 1000 * identity + r}",
                              {"slot": slot, "attempt": attempt, "seed": 7_000_000 + 1000 * identity + r})
    return render


@pytest.fixture(scope="session")
def bench_set(tmp_path_factory: pytest.TempPathFactory) -> BenchSet:
    root = tmp_path_factory.mktemp("subjects")
    manifest = root / "subjects-test.json"
    faces = bf.PoseFaces(fakes.FakeWorld())
    sface = bf.FakeSFace()
    for i, code in enumerate(("S01", "S02", "S03"), start=1):
        render = _render(i)
        res, photos, _ = sj.build_candidate(code, render, faces, TAU, sface=sface, tau_sface=TAU_SFACE)
        assert res.accepted, res.reasons
        data = {p.id: render(p.recipe["slot"], p.recipe["attempt"]).data for p in photos}
        store.freeze_subject(manifest, root, code, kind="synthetic", scope="public-images",
                             descriptor=f"a test person number {i}", photos=photos, data=data, result=res)
    return BenchSet(manifest, root, root / "cache")


@dataclass
class Env:
    world: Any
    faces: Any
    engine: Any
    subjects: list
    prompts: Any
    scorer: OutputScorer
    executor: LocalExecutor

    def runner(self, config, run_dir: Path, *, guards: Guards = Guards(), executor=None, warm_up: bool = False,
               **kw: Any) -> Runner:
        return Runner(config, run_dir, subjects=self.subjects, prompts=self.prompts, executor=executor or self.executor,
                      scorer=self.scorer, guards=guards, warm_up=warm_up, out=kw.pop("out", _Null()), **kw)


class _Null:
    def write(self, s: str) -> int:
        return len(s)

    def flush(self) -> None:
        pass


def make_env(bench_set: BenchSet) -> Env:
    world = fakes.FakeWorld()
    faces = bf.PoseFaces(world)
    engine = bf.BenchFakeEngine(world)
    sface = bf.FakeSFace()
    subjects = store.load_subjects(bench_set.manifest, bench_set.photo_root, faces, TAU, sface=sface,
                                   cache_root=bench_set.cache)
    scorer = OutputScorer(faces, TAU, sface=sface, tau_sface=TAU_SFACE, clip=bf.FakeClip())
    executor = LocalExecutor(engine, faces, run_job_fn=bf.cached_run_job(engine), gpu_type="fake-cpu")
    return Env(world, faces, engine, subjects, load_prompt_set("v1"), scorer, executor)


@pytest.fixture
def env(bench_set: BenchSet) -> Env:
    return make_env(bench_set)


@pytest.fixture
def small_config():
    """2 subjects x 2 prompts x 1 seed x 2 methods = 8 images (768 px, 8 steps)."""

    def make(**over: Any):
        base = dict(subjects=("S01", "S02"), prompt_ids=("closeup-1", "profile-1"), seeds=(1001,))
        base.update(over)
        return make_config("smoke", **base)

    return make


@pytest.fixture
def bench(monkeypatch, tmp_path, bench_set):
    return benchcli.make_bench(monkeypatch, tmp_path, bench_set)


# ------------------------------------------------------------------ a finished fake run (hostile tester 3's tests)
@pytest.fixture(scope="session")
def h3_run3_template(tmp_path_factory, bench_set):
    """3 synthetic subjects x closeup/profile x seed 1001 x 2 methods = 12 images, made once."""
    import io
    from contextlib import redirect_stderr, redirect_stdout

    tmp = tmp_path_factory.mktemp("h3run3")
    out, errs = io.StringIO(), io.StringIO()
    with pytest.MonkeyPatch.context() as mp, redirect_stdout(out), redirect_stderr(errs):
        b = benchcli.make_bench(mp, tmp, bench_set)
        code = b.main(["run", "--mode", "smoke", "--name", "e2e-bench-h3", "--no-warmup",
                       "--subjects", "S01", "S02", "S03"])
    assert code == 0, errs.getvalue()
    return {"dir": b.home / "runs" / "e2e-bench-h3", "stdout": out.getvalue(), "stderr": errs.getvalue()}


@pytest.fixture
def run3(h3_run3_template, tmp_path):
    import shutil

    d = tmp_path / "e2e-bench-h3"
    shutil.copytree(h3_run3_template["dir"], d)
    return d
