"""A2 contract diff: LIMITS and ErrorCode must equal docs/api/openapi.yaml (pyyaml, dev only)."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
import yaml

from clipcart_core.errors import RESERVED_CODES, ErrorCode
from clipcart_core.images import MAX_REFERENCE_BYTES
from clipcart_core.request import LIMITS, GenerationRequest, GenerationSettings

OPENAPI = Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.yaml"


@pytest.fixture(scope="module")
def spec() -> dict:
    return yaml.safe_load(OPENAPI.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def schemas(spec) -> dict:
    return spec["components"]["schemas"]


def test_generation_settings_match(schemas):
    props = schemas["GenerationSettings"]["properties"]
    for key in ("steps", "guidanceScale", "identityStrength", "loraStrength"):
        lim = LIMITS[f"settings.{key}"]
        assert props[key]["minimum"] == lim["minimum"], key
        assert props[key]["maximum"] == lim["maximum"], key
        assert props[key]["default"] == lim["default"], key
    for key in ("width", "height"):
        assert props[key]["enum"] == LIMITS[f"settings.{key}"]["enum"]
        assert props[key]["default"] == LIMITS[f"settings.{key}"]["default"]
    assert props["steps"]["type"] == "integer" and props["guidanceScale"]["type"] == "number"
    assert set(props) == {"steps", "guidanceScale", "width", "height", "identityStrength", "loraStrength"}


def test_model_defaults_equal_contract_defaults(schemas):
    props = schemas["GenerationSettings"]["properties"]
    dumped = GenerationSettings().model_dump(by_alias=True)
    assert set(dumped) == set(props)
    for key, value in dumped.items():
        assert value == props[key]["default"], key


def test_create_generation_request_match(schemas):
    props = schemas["CreateGenerationRequest"]["properties"]
    assert props["prompt"]["minLength"] == LIMITS["prompt"]["minLength"]
    assert props["prompt"]["maxLength"] == LIMITS["prompt"]["maxLength"]
    assert props["negativePrompt"]["maxLength"] == LIMITS["negativePrompt"]["maxLength"]
    assert props["seed"]["minimum"] == LIMITS["seed"]["minimum"]
    assert props["seed"]["format"] == "int64" and LIMITS["seed"]["maximum"] == 2**63 - 1
    assert props["numImages"]["minimum"] == LIMITS["numImages"]["minimum"]
    assert props["numImages"]["maximum"] == LIMITS["numImages"]["maximum"]
    assert props["numImages"]["default"] == LIMITS["numImages"]["default"]
    assert schemas["BaseModel"]["enum"] == LIMITS["baseModel"]["enum"]
    assert schemas["FaceMethod"]["enum"] == LIMITS["faceMethod"]["enum"]
    assert set(LIMITS["faceMethod"]["allowed"]) <= set(schemas["FaceMethod"]["enum"])
    assert set(LIMITS["baseModel"]["allowed"]) <= set(schemas["BaseModel"]["enum"])
    lo, hi = props["numImages"]["minimum"], props["numImages"]["maximum"]
    assert set(LIMITS["numImages"]["allowed"]) <= set(range(lo, hi + 1))
    assert not any(m.startswith("lora") for m in LIMITS["faceMethod"]["allowed"])


def test_core_request_fields_are_contract_fields(schemas):
    """Every core field (by alias) exists in the contract; characterId is the only contract field M0 omits."""
    contract = set(schemas["CreateGenerationRequest"]["properties"])
    core = {f.alias for f in GenerationRequest.model_fields.values()}
    assert core <= contract
    assert contract - core == {"characterId"}


def test_reference_upload_limits(schemas):
    files = schemas["CreateUploadsRequest"]["properties"]["files"]["items"]["properties"]
    assert files["sizeBytes"]["maximum"] == LIMITS["reference"]["maxBytes"] == MAX_REFERENCE_BYTES
    assert files["contentType"]["enum"] == LIMITS["reference"]["contentTypes"]


def _contract_codes(spec) -> set[str]:
    schemas = spec["components"]["schemas"]
    codes = set(re.findall(r"\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bINTERNAL\b|\bTIMEOUT\b",
                           schemas["JobError"]["properties"]["code"]["description"]))
    for resp in spec["components"]["responses"].values():
        codes |= set(re.findall(r"`([A-Z][A-Z_]+)`", resp.get("description", "")))
        for media in (resp.get("content") or {}).values():
            example = media.get("example") or {}
            if isinstance(example, dict) and "code" in example:
                codes.add(example["code"])
    return codes


def test_every_error_code_is_a_contract_name(spec):
    codes = _contract_codes(spec)
    assert {"VALIDATION_FAILED", "INTERNAL", "GENERATION_DISABLED", "NO_FACE_IN_REFERENCE"} <= codes
    for code in ErrorCode:
        assert code.value in codes, f"{code.value} is not in docs/api/openapi.yaml"


def test_reserved_codes_are_contract_job_error_codes(spec):
    desc = spec["components"]["schemas"]["JobError"]["properties"]["code"]["description"]
    for code in RESERVED_CODES:
        assert code.value in desc


def test_generation_stage_names(spec):
    from clipcart_core import job

    stages = set(spec["components"]["schemas"]["GenerationStage"]["enum"])
    for name in (job.STAGE_LOADING_MODEL, job.STAGE_GENERATING, job.STAGE_SCORING, job.STAGE_DONE):
        assert name in stages


def test_money_pattern(spec):
    pattern = spec["components"]["schemas"]["Money"]["pattern"]
    from clipcart_core.pricing import cost_usd
    from decimal import Decimal

    for value in (cost_usd(Decimal("0.00033672"), 90), cost_usd(Decimal(0), 0)):
        assert re.fullmatch(pattern.strip("^$"), value)
