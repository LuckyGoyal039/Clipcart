"""The command line with a fake runtime: smoke, resume, refusals, report, status."""

from __future__ import annotations

import json

import pytest

import benchfakes as bf
import fakes
from clipcart_bench import cli
from clipcart_bench import config as cfg


@pytest.fixture
def bench(monkeypatch, tmp_path, bench_set):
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
                         clip=bf.FakeClip(), run_job_fn=bf.shim_run_job(engine), methods=b.methods)
        made.append(rt)
        return rt

    class B:
        pass

    b = B()
    b.factory, b.state, b.made, b.home = factory, state, made, tmp_path / "home"
    b.methods = ("prompt_only", "instantid")  # the test shim runs both on any core
    b.main = lambda argv: cli.main(argv, factory=factory)
    return b


def last_json(capsys) -> dict:
    out = capsys.readouterr().out.strip().splitlines()
    return json.loads(out[-1])


def test_smoke_run_end_to_end_writes_both_summaries(bench, capsys):
    code = bench.main(["run", "--mode", "smoke", "--name", "smoke-1", "--no-warmup"])
    res = last_json(capsys)
    assert code == 0 and res["status"] == "done" and res["done"] == 4
    run = bench.home / "runs" / "smoke-1"
    pub = json.loads((run / "summary.json").read_text())
    loc = json.loads((run / "summary-local.json").read_text())
    assert pub["variant"] == "public" and loc["variant"] == "local"
    assert pub["threshold"]["provisional"] is True and "provisional_threshold" in pub["flags"]
    rows = {m["faceMethod"]: m for m in pub["leaderboard"]}
    assert rows["instantid"]["arcfaceMean"] > rows["prompt_only"]["arcfaceMean"]
    meta = json.loads((run / "meta.json").read_text())
    assert meta["subjects"]["S01"]["scope"] == "public-images" and meta["subjectMode"] == "F2"


def test_same_name_twice_is_refused_and_status_reports(bench, capsys):
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-2", "--no-warmup"]) == 0
    capsys.readouterr()
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-2"]) == 2
    assert "resume" in last_json(capsys)["message"]
    assert bench.main(["status", "smoke-2"]) == 0
    st = last_json(capsys)
    assert st["status"] == "done" and st["done"] == st["total"] == 4


def test_a_guard_pauses_with_exit_3_and_resume_finishes(bench, capsys):
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-3", "--no-warmup", "--max-images", "2"]) == 3
    res = last_json(capsys)
    assert res["status"] == "paused" and res["stopReason"] == "max_images" and res["resume"].endswith("smoke-3")
    assert bench.main(["resume", "smoke-3", "--no-warmup"]) == 0
    res = last_json(capsys)
    assert res["status"] == "done" and res["new"] == 2 and res["done"] == 4


def test_resume_after_a_new_commit_is_refused(bench, capsys, monkeypatch):
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-4", "--no-warmup", "--max-images", "2"]) == 3
    monkeypatch.setattr(cli.cfg, "git_state", lambda repo, runner=None: cfg.GitState("def456", False))
    assert bench.main(["resume", "smoke-4"]) == 2
    assert last_json(capsys)["error"] == "ConfigMismatch"


def test_quick_refuses_a_dirty_tree_and_a_missing_calibration(bench, capsys):
    bench.state["dirty"] = True
    assert bench.main(["run", "--mode", "quick", "--name", "quick-1"]) == 2
    assert "dirty" in last_json(capsys)["message"]
    bench.state["dirty"] = False
    assert bench.main(["run", "--mode", "quick", "--name", "quick-1"]) == 2
    assert "calibrate" in last_json(capsys)["message"]
    bench.state["dirty"] = True
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-dirty", "--no-warmup"]) == 0  # smoke allows it


def test_lora_and_unknown_subjects_are_refused(bench, capsys):
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-5", "--methods", "lora"]) == 2
    assert last_json(capsys)["error"] == "NotAvailableYet"
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-6", "--subjects", "S77"]) == 2
    assert "unknown subjects" in last_json(capsys)["message"]


def test_max_cost_preflight_refuses_before_any_image(bench, capsys, monkeypatch):
    from clipcart_bench import runner

    monkeypatch.setattr(runner.LocalExecutor, "__init__", _paid_init(runner.LocalExecutor.__init__))
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-7", "--max-cost", "0.01"]) == 2
    assert "worst-case cost" in last_json(capsys)["message"]
    assert not (bench.home / "runs" / "smoke-7" / "ledger.jsonl").exists()


def _paid_init(orig):
    def init(self, *a, **kw):
        orig(self, *a, **kw)
        self.est_cost_per_image_usd = 0.05

    return init


def test_unavailable_methods_are_skipped_in_smoke_and_refused_in_quick(bench, capsys, monkeypatch):
    from clipcart_bench import runner

    monkeypatch.setattr(runner, "available_methods", lambda: ("instantid",))
    bench.methods = None  # ask the (patched) core
    assert bench.main(["run", "--mode", "smoke", "--name", "smoke-8", "--no-warmup"]) == 0
    res = last_json(capsys)
    assert res["done"] == 2
    meta = json.loads((bench.home / "runs" / "smoke-8" / "meta.json").read_text())
    assert any("skipped ['prompt_only']" in n for n in meta["notes"])
    with pytest.raises(cli.Refused, match="merge track B"):
        cli.choose_methods("quick", ["prompt_only", "instantid"])


def test_report_rewrites_summaries(bench, capsys):
    bench.main(["run", "--mode", "smoke", "--name", "smoke-9", "--no-warmup"])
    capsys.readouterr()
    assert bench.main(["report", "smoke-9", "--b", "100"]) == 0
    assert last_json(capsys)["summary"].endswith("summary.json")


def test_dev_subject_is_smoke_only(bench, capsys):
    assert bench.main(["run", "--mode", "quick", "--name", "quick-dev", "--dev-subject"]) == 2
    assert "smoke-only" in last_json(capsys)["message"]


def test_help_lists_every_command(capsys):
    with pytest.raises(SystemExit):
        cli.main(["--help"])
    text = capsys.readouterr().out
    for c in ("fetch-models", "calibrate", "subjects", "run", "resume", "status", "report", "sync", "publish"):
        assert c in text
