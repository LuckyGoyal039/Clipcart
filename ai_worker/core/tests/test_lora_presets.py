"""M4 presets: config bounds, the web JSON equals the Python presets, every reserve fits the default budget."""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path

import pytest
from pydantic import ValidationError

from clipcart_core.lora import presets as p
from clipcart_core.lora.spec import BASE_OF, LORA_METHODS, LoraSpec, apply_trigger, validate_lora_request
from clipcart_core.errors import ErrorCode, JobError

WEB_JSON = Path(__file__).resolve().parents[3] / "apps" / "web" / "src" / "lib" / "lora-presets.json"
# The app default (apps/web/src/server/env.ts DAILY_BUDGET_USD .default(1)) and the worker default
# (clipcart_worker.cloud.constants.DEFAULT_DAILY_BUDGET_USD); worker/tests/cloud/test_cloud_train.py checks both.
DEFAULT_DAILY_BUDGET_USD = Decimal("1.00")


def good(**kw):
    base = dict(preset="quick", steps=10, resolution=64, rank=4, alpha=4, learning_rate=1e-4, warmup_steps=1, seed=1,
                soft_deadline_s=60)
    base.update(kw)
    return p.TrainConfig(**base)


@pytest.mark.parametrize(
    "bad",
    [
        {"steps": 0}, {"steps": p.MAX_TRAIN_STEPS + 1}, {"resolution": 640}, {"rank": 3}, {"rank": 64},
        {"alpha": 0}, {"learning_rate": 1e-2}, {"learning_rate": 1e-9}, {"warmup_steps": 11}, {"seed": -1},
        {"trigger_word": "OHWX"}, {"trigger_word": "ab"}, {"trigger_word": "ohwx person"}, {"soft_deadline_s": 0},
        {"base_model": "flux"}, {"extra": 1}, {"learning_rate": float("nan")},
    ],
)
def test_train_config_rejects_out_of_bounds(bad):
    with pytest.raises(ValidationError):
        good(**bad)


def test_train_config_json_round_trip_and_frozen():
    cfg = p.config_for("standard", 7)
    assert p.TrainConfig.from_json({**cfg.to_json(), "reserveUsd": "0.1"}) == cfg
    assert cfg.caption == p.CAPTION == "a photo of ohwx person"
    with pytest.raises(ValidationError):
        cfg.steps = 5  # type: ignore[misc]
    with pytest.raises(ValueError):
        p.config_for("huge", 1)


def test_presets_are_valid_configs_within_limits():
    for name in p.PRESET_NAMES:
        cfg = p.config_for(name, 0)
        assert cfg.steps <= p.MAX_TRAIN_STEPS and cfg.resolution in (768, 1024)
    assert set(p.PRESETS) == set(p.PRESET_NAMES) == {"quick", "standard"}


def test_web_json_equals_python_presets():
    data = json.loads(WEB_JSON.read_text(encoding="utf-8"))
    data.pop("$comment", None)
    assert data == p.presets_json()


def test_reserve_formula_by_hand_and_every_reserve_fits_the_default_budget():
    worst = Decimal("0.000275") + 4 * Decimal("0.0000131") + 16 * 2 * Decimal("0.00000222")
    assert p.worst_rate() == worst == Decimal("0.00039844")
    for name in p.PRESET_NAMES:
        secs = p.PRESETS[name]["soft_deadline_s"] + p.TRAIN_CLEANUP_S + p.BOOT_OVERHEAD_S
        assert p.reserve_usd(name) == (worst * secs).quantize(Decimal("0.000001"), rounding="ROUND_CEILING")
        # A default-config day can always start one training of either preset (nothing else spent yet).
        assert p.reserve_usd(name) < DEFAULT_DAILY_BUDGET_USD
        assert p.est_usd(name) < p.reserve_usd(name)
    # Standard leaves room for some generation spend on the same day at the $1.00 default. This is why its soft
    # deadline is 2000 s and not 2200 s (reserve $0.906, ~$0.09 left): docs/02-system-design.md section 5.
    assert DEFAULT_DAILY_BUDGET_USD - p.reserve_usd("standard") >= Decimal("0.15")


def test_soft_deadline_has_headroom_over_the_estimate():
    # The other side of the 2000 s trade-off: at least 20% over the estimate (standard: 2000 s vs ~1620 s).
    assert p.PRESETS["standard"]["soft_deadline_s"] == 2000
    for name in p.PRESET_NAMES:
        assert p.PRESETS[name]["soft_deadline_s"] >= 1.2 * p.est_seconds(name)


@pytest.mark.parametrize(
    ("prompt", "out"),
    [
        ("portrait in a park", "ohwx person, portrait in a park"),
        ("ohwx person smiling", "ohwx person smiling"),
        ("a photo of OHWX at night", "a photo of OHWX at night"),
        ("ohwxy on stage", "ohwx person, ohwxy on stage"),
        ("", "ohwx person, "),
    ],
)
def test_apply_trigger(prompt, out):
    assert apply_trigger(prompt, "ohwx") == out


def test_validate_lora_request_uses_the_base_method():
    assert LORA_METHODS == ("lora", "lora_instantid") and BASE_OF == {"lora": "prompt_only", "lora_instantid": "instantid"}
    for m, base in BASE_OF.items():
        req = validate_lora_request({"prompt": "p", "faceMethod": m, "settings": {"loraStrength": 1.2}})
        assert req.face_method == base and req.settings.lora_strength == 1.2
    with pytest.raises(JobError) as ei:
        validate_lora_request({"prompt": "p", "faceMethod": "instantid"})
    assert (ei.value.code, ei.value.reason) == (ErrorCode.VALIDATION_FAILED, "invalid_request")
    with pytest.raises(JobError) as ei:
        validate_lora_request({"prompt": "", "faceMethod": "lora"})
    assert ei.value.errors[0]["path"] == "prompt"


def test_lora_spec_checks_its_fields(tmp_path):
    LoraSpec("id", tmp_path / "x.safetensors", "ohwx", 0.9)
    for trig, strength in (("OHWX", 0.9), ("ohwx", 1.6), ("ohwx", -0.1)):
        with pytest.raises(ValueError):
            LoraSpec("id", tmp_path / "x.safetensors", trig, strength)
