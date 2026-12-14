"""The subject/calibration maker places its pipeline with the engine's offload, "group" by default.
("model" offload spilled ~1 GiB into shared memory on the 6 GB laptop GPU: ~280 s per render.)
Fake pipe, no weights, no GPU."""

from __future__ import annotations

import inspect

import pytest

from clipcart_bench import cli
from clipcart_bench import subject_maker as mk


class FakePipe:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def enable_group_offload(self, **kw: object) -> None:
        self.calls.append(("group", kw))

    def enable_model_cpu_offload(self, **kw: object) -> None:
        self.calls.append(("model", kw))

    def enable_sequential_cpu_offload(self, **kw: object) -> None:
        self.calls.append(("sequential", kw))

    def to(self, device: str) -> None:
        self.calls.append(("to", {"device": device}))


def test_group_offload_is_the_default() -> None:
    assert mk.DEFAULT_OFFLOAD == "group"
    assert inspect.signature(mk.SdxlMaker).parameters["offload"].default == "group"
    pipe = FakePipe()
    mk.place_pipeline(pipe, "cuda")
    assert [c[0] for c in pipe.calls] == ["group"]
    assert str(pipe.calls[0][1]["onload_device"]) == "cuda"


@pytest.mark.parametrize("mode", ["model", "sequential", "none"])
def test_other_modes_are_honoured(mode: str) -> None:
    pipe = FakePipe()
    mk.place_pipeline(pipe, "cuda", mode)
    assert [c[0] for c in pipe.calls] == [{"none": "to"}.get(mode, mode)]


def test_unknown_mode_is_refused() -> None:
    with pytest.raises(ValueError):
        mk.place_pipeline(FakePipe(), "cuda", "fastest")


@pytest.mark.parametrize("argv", [["calibrate", "--make"], ["subjects", "pilot"], ["subjects", "build"]])
def test_maker_commands_default_to_group(argv: list[str]) -> None:
    assert cli.build_parser().parse_args(argv).offload == "group"
