"""Small helpers shared by the bench tests (no weights, no GPU, no network)."""

from __future__ import annotations

from typing import Any

from clipcart_bench.config import MODE_SPECS, GenSettings, RunConfig
from clipcart_bench.plan import mode_prompt_ids
from clipcart_bench.prompts import load_prompt_set


def make_config(
    mode: str = "smoke",
    *,
    name: str = "test-run",
    subjects: tuple[str, ...] | None = None,
    methods: tuple[str, ...] = ("prompt_only", "instantid"),
    git_commit: str = "c0ffee",
    git_dirty: bool = False,
    **over: Any,
) -> RunConfig:
    spec = MODE_SPECS[mode]
    ps = load_prompt_set("v1")
    if subjects is None:
        subjects = tuple(f"S0{i + 1}" for i in range(spec.subjects or 6))
    fields: dict[str, Any] = dict(
        name=name,
        mode=mode,
        methods=methods,
        subject_codes=subjects,
        prompt_ids=mode_prompt_ids(mode, ps),
        seeds=spec.seeds,
        settings=GenSettings(width=spec.size, height=spec.size, steps=spec.steps, guidance_scale=spec.guidance,
                             identity_strength=spec.identity_strength),
        prompt_set_version=ps.version,
        prompt_set_sha256=ps.sha256,
        subject_set="subjects-test",
        subject_set_sha256="sha256:subjects",
        calibration_sha256="sha256:cal",
        analyzer_version="a1",
        model_revisions={"sdxl": "rev"},
        git_commit=git_commit,
        git_dirty=git_dirty,
    )
    fields.update(over)
    return RunConfig(**fields)
