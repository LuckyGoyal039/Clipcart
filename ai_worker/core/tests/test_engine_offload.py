"""Low-VRAM offload option of SdxlInstantIdEngine (T0: a recording fake pipeline, no GPU needed).

The real offload paths run on the laptop GPU in ai_worker/local_gpu (see its README for timings);
here we pin the order of operations and the argument checks.
"""

from __future__ import annotations

from typing import Any

import pytest

from clipcart_core.engine import OFFLOAD_MODES, SdxlInstantIdEngine


class _Proj:
    def __init__(self, log: list[Any]) -> None:
        self.log = log

    def to(self, device: Any) -> _Proj:
        self.log.append(("image_proj_model.to", str(device)))
        return self


class _Unet:
    def __init__(self, log: list[Any]) -> None:
        self.log = log
        self.procs = {"a": "base"}

    @property
    def attn_processors(self) -> dict[str, Any]:
        self.log.append(("attn_processors", dict(self.procs)))
        return dict(self.procs)


class RecordingPipe:
    def __init__(self) -> None:
        self.log: list[Any] = []
        self.unet = _Unet(self.log)

    def to(self, device: Any) -> RecordingPipe:
        self.log.append(("to", str(device)))
        return self

    def load_ip_adapter_instantid(self, path: str) -> None:
        self.log.append(("load_ip_adapter_instantid",))
        self.unet.procs = {"a": "ip"}
        self.image_proj_model = _Proj(self.log)

    def set_progress_bar_config(self, **kw: Any) -> None:
        self.log.append(("set_progress_bar_config",))

    def enable_model_cpu_offload(self, device: Any = None) -> None:
        self.log.append(("enable_model_cpu_offload", str(device)))

    def enable_sequential_cpu_offload(self, device: Any = None) -> None:
        self.log.append(("enable_sequential_cpu_offload", str(device)))

    def enable_group_offload(self, **kw: Any) -> None:
        self.log.append(("enable_group_offload", {k: str(v) for k, v in kw.items()}))


def _names(log: list[Any]) -> list[str]:
    return [e[0] for e in log]


def test_offload_modes_are_the_documented_four():
    assert OFFLOAD_MODES == ("none", "model", "group", "sequential")


def test_none_keeps_the_m0_order():
    pipe = RecordingPipe()
    eng = SdxlInstantIdEngine.from_pipeline(pipe, "ip.bin", "cpu")
    assert _names(pipe.log) == ["to", "attn_processors", "load_ip_adapter_instantid", "set_progress_bar_config", "attn_processors"]
    assert eng.offload == "none"
    assert eng.base_attn_processors == {"a": "base"}  # snapshot taken before the IP adapter


@pytest.mark.parametrize(
    ("mode", "method"),
    [("model", "enable_model_cpu_offload"), ("group", "enable_group_offload"), ("sequential", "enable_sequential_cpu_offload")],
)
def test_offload_hooks_after_ip_adapter_and_projector_pinned(mode, method):
    pipe = RecordingPipe()
    eng = SdxlInstantIdEngine.from_pipeline(pipe, "ip.bin", "cuda", offload=mode)
    names = _names(pipe.log)
    assert "to" not in names  # the pipeline is never moved whole onto the 6 GB GPU
    # IP processors must exist before the hooks are installed, so they are offloaded with the UNet.
    assert names.index("load_ip_adapter_instantid") < names.index(method) < names.index("image_proj_model.to")
    assert ("image_proj_model.to", "cuda") in pipe.log
    assert eng.offload == mode
    assert eng.base_attn_processors == {"a": "base"}


def test_group_offload_arguments():
    pipe = RecordingPipe()
    SdxlInstantIdEngine.from_pipeline(pipe, "ip.bin", "cuda", offload="group")
    (kw,) = [e[1] for e in pipe.log if e[0] == "enable_group_offload"]
    assert kw == {"onload_device": "cuda", "offload_device": "cpu", "offload_type": "leaf_level", "use_stream": "True",
                  "low_cpu_mem_usage": "True"}


@pytest.mark.parametrize(("mode", "device"), [("bogus", "cuda"), ("model", "cpu"), ("group", "cpu"), ("", "cuda")])
def test_bad_offload_rejected_before_anything_runs(mode, device):
    pipe = RecordingPipe()
    with pytest.raises(ValueError):
        SdxlInstantIdEngine.from_pipeline(pipe, "ip.bin", device, offload=mode)
    assert pipe.log == []


def test_load_rejects_bad_offload_before_reading_weights(tmp_path):
    with pytest.raises(ValueError):
        SdxlInstantIdEngine.load(tmp_path / "nothing-here", "cpu", offload="model")
