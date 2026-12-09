"""The bench CLI wired to a fake runtime (shared by the CLI, sync and publish tests)."""

from __future__ import annotations

import benchfakes as bf
import fakes
from clipcart_bench import cli
from clipcart_bench import config as cfg


def make_bench(monkeypatch, tmp_path, bench_set):
    """The CLI with a fake runtime, a temp bench home, no calibration file and a clean git state."""
    monkeypatch.setenv("CLIPCART_BENCH_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(cli, "committed_paths", lambda: (bench_set.manifest, bench_set.photo_root))
    monkeypatch.setattr(cli, "CAL_FILE", tmp_path / "no-cal.json")
    state = {"dirty": False}
    monkeypatch.setattr(cli.cfg, "git_state", lambda repo, runner=None: cfg.GitState("abc123", state["dirty"]))
    made = []

    def factory(args, need_engine):
        world = fakes.FakeWorld()
        engine = bf.BenchFakeEngine(world)
        rt = cli.Runtime(engine=engine, faces=bf.PoseFaces(world), gpu_type="fake-gpu", sface=bf.FakeSFace(),
                         clip=bf.FakeClip(), run_job_fn=bf.cached_run_job(engine), methods=b.methods)
        made.append(rt)
        return rt

    class B:
        pass

    b = B()
    b.factory, b.state, b.made, b.home = factory, state, made, tmp_path / "home"
    b.methods = ("prompt_only", "instantid")  # the test shim runs both on any core
    b.main = lambda argv: cli.main(argv, factory=factory)
    return b
