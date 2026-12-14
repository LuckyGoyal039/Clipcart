"""M4 sweep steps (stale / overdue / orphan trainings, spawn) and the LoRA file GC, on fakes and a temp dir."""

from __future__ import annotations

import os
import uuid

import pytest
from cloud_helpers import FakeSpawn
from test_cloud_sweep import sweep_deps
from test_cloud_wake import Env
from train_mem import MemTrain

from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import lora_gc
from clipcart_worker.cloud import sweep as sweep_mod

USER = "user_1"
CHAR = "11111111-1111-4111-8111-111111111111"


class SweepTrain(MemTrain):
    def __init__(self) -> None:
        super().__init__()
        self.stale = ["j-stale"]
        self.overdue = ["j-old"]
        self.orphans = ["j-orphan"]
        self.live: set[str] = set()
        self.calls: list[str] = []

    def reset_stale(self):
        self.calls.append("reset")
        return list(self.stale)

    def fail_overdue(self, minutes):
        self.calls.append(f"overdue:{minutes}")
        return list(self.overdue)

    def fail_orphans(self):
        self.calls.append("orphans")
        return list(self.orphans)

    def live_lora_ids(self):
        self.calls.append("live")
        return set(self.live)


def lora_file(root, lid, *, user=USER, char=CHAR, tmp=False, age=0.0):
    d = root / "u" / user / "c" / char
    d.mkdir(parents=True, exist_ok=True)
    p = d / (f"{lid}.safetensors.tmp" if tmp else f"{lid}.safetensors")
    if tmp:
        p.mkdir()
        (p / "pytorch_lora_weights.safetensors").write_bytes(b"x")
    else:
        p.write_bytes(b"x")
    if age:
        t = p.stat().st_mtime - age
        os.utime(p, (t, t))
    return p


def deps_with_train(e: Env, repo: SweepTrain, root, *, spawn=None, reloads=None, commits=None):
    d = sweep_deps(e)
    d.train = sweep_mod.TrainSweep(lambda: repo, spawn or FakeSpawn(), lora_root=root,
                                   reload=(lambda: reloads.append(1)) if reloads is not None else None,
                                   commit=(lambda: commits.append(1)) if commits is not None else None)
    return d


def test_train_steps_run_and_report_under_their_own_key(tmp_path):
    e = Env()
    repo = SweepTrain()
    repo.add()  # a waiting training: the sweep spawns train_worker
    spawn = FakeSpawn()
    out = sweep_mod.sweep(deps_with_train(e, repo, tmp_path, spawn=spawn))
    t = out["train"]
    assert (t["reset"], t["overdue"], t["orphans"]) == (1, 1, 1) and t["errors"] == {}
    assert repo.calls[:3] == ["reset", f"overdue:{c.TRAIN_QUEUE_TIMEOUT_MIN}", "orphans"]
    assert t["spawned"] is True and t["reason"] == "ok" and spawn.calls == 1
    # the generate part is exactly as before
    assert out["errors"] == {} and out["spawned"] == {"gpu": "no_runnable"} and e.spawn.calls == 0


def test_without_train_deps_the_output_has_no_train_key():
    out = sweep_mod.sweep(sweep_deps(Env()))
    assert "train" not in out


@pytest.mark.parametrize("step", ["reset_stale", "fail_overdue", "fail_orphans", "live_lora_ids"])
def test_each_train_step_failing_does_not_stop_the_others(tmp_path, step):
    e = Env()
    repo = SweepTrain()
    setattr(repo, step, lambda *a: (_ for _ in ()).throw(RuntimeError("x")))
    lid = str(uuid.uuid4())
    f = lora_file(tmp_path, lid)
    t = sweep_mod.sweep(deps_with_train(e, repo, tmp_path))["train"]
    key = {"reset_stale": "reset", "fail_overdue": "overdue", "fail_orphans": "orphans", "live_lora_ids": "live"}[step]
    assert t["errors"] == {key: "RuntimeError"}
    if step == "live_lora_ids":
        assert t["gc"] is None and f.exists()  # never GC without the live list
    else:
        assert t["gc"]["deleted"] == 1 and not f.exists()


def test_train_connect_failure_spawns_nothing(tmp_path):
    e = Env()
    d = sweep_deps(e)
    spawn = FakeSpawn()
    d.train = sweep_mod.TrainSweep(lambda: (_ for _ in ()).throw(OSError("down")), spawn, lora_root=tmp_path)
    t = sweep_mod.sweep(d)["train"]
    assert t["errors"]["connect"] == "OSError" and t["reason"] == "db_error" and spawn.calls == 0
    assert t["gc"] is None


# ---------------------------------------------------------------------------- GC
def test_gc_keeps_live_and_young_files_deletes_orphans_and_old_tmp(tmp_path):
    live, dead, young_tmp, old_tmp = (str(uuid.uuid4()) for _ in range(4))
    keep = lora_file(tmp_path, live)
    gone = lora_file(tmp_path, dead)
    young = lora_file(tmp_path, young_tmp, tmp=True)
    old = lora_file(tmp_path, old_tmp, tmp=True, age=c.TRAIN_TIMEOUT_S + 10)
    other_char = str(uuid.uuid4())
    lonely = lora_file(tmp_path, str(uuid.uuid4()), char="22222222-2222-4222-8222-222222222222")
    reloads, commits = [], []
    out = lora_gc.gc(tmp_path, {live, young_tmp.upper()}, reload=lambda: reloads.append(1),
                     commit=lambda: commits.append(1))
    assert keep.exists() and young.exists()
    assert not gone.exists() and not old.exists() and not lonely.exists()
    assert not lonely.parent.exists()  # the empty character dir is removed
    assert out["deleted"] == 2 and out["tmp_deleted"] == 1 and out["kept"] == 2
    assert reloads == [1] and commits == [1]
    assert other_char


def test_gc_survives_malformed_names_and_never_deletes_them(tmp_path):
    odd = [tmp_path / "u" / "bad user!" / "c" / CHAR / "x.safetensors",
           tmp_path / "u" / USER / "c" / "not-a-uuid" / f"{uuid.uuid4()}.safetensors",
           tmp_path / "u" / USER / "c" / CHAR / "notes.txt",
           tmp_path / "u" / USER / "c" / CHAR / "ABC.safetensors"]
    for p in odd:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")
    (tmp_path / "u" / "stray-file").write_bytes(b"x")
    out = lora_gc.gc(tmp_path, set())
    assert all(p.exists() for p in odd) and out["deleted"] == 0 and out["skipped"] >= 4


def test_gc_on_an_empty_volume_and_whole_user_removal(tmp_path):
    assert lora_gc.gc(tmp_path, set())["deleted"] == 0
    f = lora_file(tmp_path, str(uuid.uuid4()))
    commits = []
    out = lora_gc.gc(tmp_path, set(), commit=lambda: commits.append(1))
    assert out["deleted"] == 1 and not f.exists() and not (tmp_path / "u" / USER).exists()
    assert commits == [1]
    assert lora_gc.gc(tmp_path, set(), commit=lambda: commits.append(1))["deleted"] == 0 and commits == [1]
