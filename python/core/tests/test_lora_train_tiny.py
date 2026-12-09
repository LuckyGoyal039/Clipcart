"""M4 trainer on the tiny-random CPU pipeline: 3 steps, rank 4, 64 px. No network, no weights, no GPU."""

from __future__ import annotations

import numpy as np
import pytest

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.lora.train import TrainCanceled, tmp_path_for, train_lora
from clipcart_core.timing import Deadline
from lora_helpers import tiny_config, tiny_images, train_components

pytestmark = [pytest.mark.tiny, pytest.mark.timeout(240)]


def _leftovers(out):
    return [p for p in out.parent.iterdir() if p.name.startswith(out.name)]


def test_trains_writes_a_loadable_lora_and_is_deterministic(tmp_path):
    from safetensors.torch import load_file

    steps: list[tuple[int, int]] = []
    out1 = tmp_path / "a.safetensors"
    r = train_lora(train_components(tmp_path / "c1"), tiny_images(), tiny_config(), out1,
                   on_step=lambda s, n, loss: steps.append((s, n)))
    assert steps == [(1, 3), (2, 3), (3, 3)]
    assert r.steps_done == 3 and np.isfinite(r.final_loss) and r.file_bytes == out1.stat().st_size > 0
    assert r.peak_vram_mb is None and r.s_per_step >= 0
    assert _leftovers(out1) == [out1] and not tmp_path_for(out1).exists()
    sd1 = load_file(str(out1))
    assert sd1 and all(k.startswith("unet.") and ".lora." in k for k in sd1)
    assert any(".to_q." in k for k in sd1) and any(".to_out.0." in k for k in sd1)

    out2 = tmp_path / "b.safetensors"
    train_lora(train_components(tmp_path / "c2"), tiny_images(), tiny_config(), out2)
    sd2 = load_file(str(out2))
    assert sd1.keys() == sd2.keys() and all(np.array_equal(sd1[k].numpy(), sd2[k].numpy()) for k in sd1)

    out3 = tmp_path / "c.safetensors"
    train_lora(train_components(tmp_path / "c3"), tiny_images(), tiny_config(seed=2), out3)
    sd3 = load_file(str(out3))
    assert any(not np.array_equal(sd1[k].numpy(), sd3[k].numpy()) for k in sd1)


def test_should_stop_raises_canceled_and_leaves_nothing(tmp_path):
    out = tmp_path / "x.safetensors"
    calls = []

    def stop():
        calls.append(1)
        return len(calls) >= 2

    with pytest.raises(TrainCanceled):
        train_lora(train_components(tmp_path / "c"), tiny_images(), tiny_config(steps=5), out, should_stop=stop)
    assert len(calls) == 2 and not out.exists() and _leftovers(out) == []


def test_expired_soft_deadline_is_timeout(tmp_path):
    now = [0.0]
    d = Deadline(100, clock=lambda: now[0])

    def on_step(s, n, loss):
        if s == 2:
            now[0] = 101.0

    out = tmp_path / "x.safetensors"
    with pytest.raises(JobError) as ei:
        train_lora(train_components(tmp_path / "c"), tiny_images(), tiny_config(steps=5), out, on_step=on_step,
                   deadline=d)
    e = ei.value
    assert (e.code, e.reason, e.stage) == (ErrorCode.TIMEOUT, "soft_deadline", "train")
    assert e.details == {"stepsDone": 2, "steps": 5}
    assert _leftovers(out) == []


def test_nan_loss_is_non_finite_loss(tmp_path):
    c = train_components(tmp_path / "c")
    c["unet"].conv_out.weight.data.fill_(float("nan"))
    out = tmp_path / "x.safetensors"
    with pytest.raises(JobError) as ei:
        train_lora(c, tiny_images(), tiny_config(), out)
    assert (ei.value.code, ei.value.reason) == (ErrorCode.INTERNAL, "non_finite_loss")
    assert ei.value.retire is False and ei.value.details == {"step": 1}
    assert _leftovers(out) == []


def test_no_images_and_wrong_size(tmp_path):
    with pytest.raises(JobError) as ei:
        train_lora(train_components(tmp_path / "c"), [], tiny_config(), tmp_path / "x.safetensors")
    assert (ei.value.code, ei.value.reason) == (ErrorCode.NOT_ENOUGH_PHOTOS, "photos_removed")
    with pytest.raises(ValueError):
        train_lora(train_components(tmp_path / "d"), tiny_images(res=32), tiny_config(), tmp_path / "y.safetensors")


def test_a_stale_tmp_dir_is_replaced(tmp_path):
    out = tmp_path / "x.safetensors"
    stale = tmp_path_for(out)
    stale.mkdir()
    (stale / "junk").write_bytes(b"x")
    train_lora(train_components(tmp_path / "c"), tiny_images(), tiny_config(steps=1, warmup_steps=0), out)
    assert out.is_file() and not stale.exists()
