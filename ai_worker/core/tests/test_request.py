"""A2: request validation matrix (plan section 8) and the camelCase round trip."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.request import (
    RANDOM_SEED_BOUND,
    SEED_MAX,
    SIZES,
    GenerationRequest,
    resolve_seed,
    validate_request,
)


def ok(**kw) -> GenerationRequest:
    return validate_request({"prompt": "a portrait", **kw})


def bad(raw: dict) -> JobError:
    with pytest.raises(JobError) as ei:
        validate_request(raw)
    err = ei.value
    assert err.code is ErrorCode.VALIDATION_FAILED
    assert err.reason == "invalid_request"
    assert err.retryable is False
    assert err.errors, "errors[] must list the failing paths"
    return err


def bad_path(raw: dict) -> list[str]:
    return [e["path"] for e in bad(raw).errors]


def S(**kw) -> dict:
    return {"prompt": "a portrait", "settings": kw}


# ------------------------------------------------------------------ defaults and round trip
def test_defaults_match_contract():
    r = ok()
    assert r.base_model == "sdxl" and r.face_method == "instantid" and r.num_images == 1
    assert r.seed is None and r.negative_prompt is None
    s = r.settings
    assert (s.steps, s.guidance_scale, s.width, s.height, s.identity_strength, s.lora_strength) == (30, 5.0, 1024, 1024, 0.8, 0.9)


def test_camel_in_snake_core_camel_out_round_trip():
    raw = {
        "baseModel": "sdxl",
        "faceMethod": "instantid",
        "prompt": "a portrait",
        "negativePrompt": "blurry",
        "numImages": 1,
        "seed": 42,
        "settings": {"steps": 20, "guidanceScale": 7.5, "width": 832, "height": 1216, "identityStrength": 1.2, "loraStrength": 0.5},
    }
    r = validate_request(raw)
    assert r.negative_prompt == "blurry" and r.settings.guidance_scale == 7.5 and r.settings.identity_strength == 1.2
    out = r.to_camel()
    assert out == raw
    assert validate_request(out) == r


def test_snake_case_keys_are_rejected_on_input():
    assert bad_path({"prompt": "x", "negative_prompt": "y"}) == ["negative_prompt"]
    assert bad_path(S(guidance_scale=5)) == ["settings.guidance_scale"]


def test_unknown_keys_rejected():
    assert bad_path({"prompt": "x", "characterId": "abc"}) == ["characterId"]
    assert bad_path(S(foo=1)) == ["settings.foo"]


def test_not_a_mapping():
    err = bad(["prompt"])  # type: ignore[arg-type]
    assert err.errors[0]["path"] == ""
    assert bad_path({"prompt": "x", "settings": [1, 2]}) == ["settings"]
    assert bad_path({"prompt": "x", "settings": None}) == ["settings"]


def test_multiple_errors_are_all_listed():
    err = bad({"prompt": "", "seed": -1, "settings": {"steps": 0, "width": 1000}})
    assert sorted(e["path"] for e in err.errors) == ["prompt", "seed", "settings.steps", "settings.width"]
    assert err.message == "4 fields are invalid."


# ------------------------------------------------------------------ prompt
def test_prompt_length_in_code_points():
    assert ok(prompt="x" * 1000).prompt == "x" * 1000
    assert bad_path({"prompt": "x" * 1001}) == ["prompt"]
    assert ok(prompt="\U0001F600" * 1000).prompt  # emoji count as 1
    assert bad_path({"prompt": "\U0001F600" * 1001}) == ["prompt"]
    combining = "é"  # 2 code points
    assert ok(prompt=combining * 500)
    assert bad_path({"prompt": combining * 500 + "x"}) == ["prompt"]


@pytest.mark.parametrize("prompt", ["", " ", "\n\t ", "　" * 3])
def test_prompt_empty_or_whitespace(prompt):
    assert bad_path({"prompt": prompt}) == ["prompt"]


@pytest.mark.parametrize("ch", ["\x00", "\x01", "\x07", "\x1b", "\r", "\x1f", "\ud800", "\udfff"])
def test_prompt_control_chars_and_surrogates(ch):
    assert bad_path({"prompt": f"a{ch}b"}) == ["prompt"]


@pytest.mark.parametrize("prompt", ["line one\nline two", "tab\there", "مرحبا", "你好", "café \U0001F600"])
def test_prompt_unicode_accepted(prompt):
    assert ok(prompt=prompt).prompt == prompt


def test_prompt_missing_or_wrong_type():
    assert bad_path({}) == ["prompt"]
    assert bad_path({"prompt": 5}) == ["prompt"]
    assert bad_path({"prompt": None}) == ["prompt"]
    assert bad_path({"prompt": b"bytes"}) == ["prompt"]


# ------------------------------------------------------------------ negative prompt
def test_negative_prompt_limits():
    assert ok(negativePrompt="n" * 500).negative_prompt == "n" * 500
    assert bad_path({"prompt": "x", "negativePrompt": "n" * 501}) == ["negativePrompt"]
    assert ok(negativePrompt="").negative_prompt == ""
    assert ok(negativePrompt=None).negative_prompt is None
    assert bad_path({"prompt": "x", "negativePrompt": "a\x00"}) == ["negativePrompt"]
    assert bad_path({"prompt": "x", "negativePrompt": 3}) == ["negativePrompt"]


# ------------------------------------------------------------------ seed
@pytest.mark.parametrize("seed", [0, 1, 2**53, SEED_MAX])
def test_seed_valid(seed):
    assert ok(seed=seed).seed == seed


@pytest.mark.parametrize("seed", [-1, 2**63, 2**64, 3.5, 1.0, True, False, "abc", "1", float("nan"), float("inf")])
def test_seed_invalid(seed):
    assert bad_path({"prompt": "x", "seed": seed}) == ["seed"]


def test_resolve_seed():
    assert resolve_seed(7) == 7
    assert resolve_seed(SEED_MAX) == SEED_MAX
    seeds = {resolve_seed(None) for _ in range(200)}
    assert all(0 <= s < RANDOM_SEED_BOUND for s in seeds)
    assert len(seeds) > 190


# ------------------------------------------------------------------ settings
@pytest.mark.parametrize("steps", [1, 30, 50])
def test_steps_valid(steps):
    assert ok(settings={"steps": steps}).settings.steps == steps


@pytest.mark.parametrize("steps", [0, 51, -1, 30.5, 30.0, True, "30", None])
def test_steps_invalid(steps):
    assert bad_path(S(steps=steps)) == ["settings.steps"]


@pytest.mark.parametrize("g", [1, 1.0, 5, 7.25, 15, 15.0])
def test_guidance_valid(g):
    v = ok(settings={"guidanceScale": g}).settings.guidance_scale
    assert v == g and isinstance(v, float)


@pytest.mark.parametrize("g", [0.99, 15.01, 0, -1, float("nan"), float("inf"), -float("inf"), True, "5", 10**400])
def test_guidance_invalid(g):
    assert bad_path(S(guidanceScale=g)) == ["settings.guidanceScale"]


@pytest.mark.parametrize("dim", ["width", "height"])
@pytest.mark.parametrize("v", SIZES)
def test_sizes_valid(dim, v):
    assert getattr(ok(settings={dim: v}).settings, dim) == v


@pytest.mark.parametrize("dim", ["width", "height"])
@pytest.mark.parametrize("v", [1000, 2048, 1280, 512, 767, 1217, 0, 1024.0, True, "1024"])
def test_sizes_invalid(dim, v):
    assert bad_path(S(**{dim: v})) == [f"settings.{dim}"]


@pytest.mark.parametrize("key", ["identityStrength", "loraStrength"])
@pytest.mark.parametrize("v", [0, 0.0, 0.8, 1.5])
def test_strength_valid(key, v):
    r = ok(settings={key: v})
    got = r.settings.identity_strength if key == "identityStrength" else r.settings.lora_strength
    assert got == v and isinstance(got, float)


@pytest.mark.parametrize("key", ["identityStrength", "loraStrength"])
@pytest.mark.parametrize("v", [-0.1, 1.51, -1e-9, float("nan"), float("inf"), False, "0.8"])
def test_strength_invalid(key, v):
    assert bad_path(S(**{key: v})) == [f"settings.{key}"]


# ------------------------------------------------------------------ available options
@pytest.mark.parametrize("fm", ["prompt_only", "instantid"])
def test_face_method_available(fm):
    assert ok(faceMethod=fm).face_method == fm


@pytest.mark.parametrize("fm", ["lora", "lora_instantid", "foo", "", "PROMPT_ONLY"])
def test_face_method_not_available(fm):
    err = bad({"prompt": "x", "faceMethod": fm})
    assert err.errors == [{"path": "faceMethod", "message": "Available now: prompt_only, instantid"}]


@pytest.mark.parametrize("fm", [None, 1, True])
def test_face_method_wrong_type(fm):
    assert bad_path({"prompt": "x", "faceMethod": fm}) == ["faceMethod"]


@pytest.mark.parametrize("bm", ["z_image", "flux1_dev", "SDXL", ""])
def test_base_model_m0(bm):
    assert bad({"prompt": "x", "baseModel": bm}).errors[0]["message"] == "M0 supports sdxl only"


@pytest.mark.parametrize("n", [1, 2, 3, 4])
def test_num_images_valid(n):
    assert ok(numImages=n).num_images == n


@pytest.mark.parametrize("n", [0, 5, -1, 100])
def test_num_images_out_of_range(n):
    assert bad({"prompt": "x", "numImages": n}).errors == [{"path": "numImages", "message": "Must be between 1 and 4"}]


@pytest.mark.parametrize("n", [True, 1.0, "1"])
def test_num_images_strict_types(n):
    assert bad_path({"prompt": "x", "numImages": n}) == ["numImages"]


def test_model_is_frozen():
    r = ok()
    with pytest.raises(ValidationError):
        r.prompt = "changed"  # type: ignore[misc]


def test_identity_strength_zero_is_valid_and_not_prompt_only():
    r = ok(settings={"identityStrength": 0})
    assert r.face_method == "instantid" and r.settings.identity_strength == 0.0


def test_prompt_only_still_validates_identity_strength():
    """prompt_only ignores identityStrength, but it is still validated and stored."""
    assert ok(faceMethod="prompt_only", settings={"identityStrength": 1.5}).settings.identity_strength == 1.5
    assert bad_path({"prompt": "x", "faceMethod": "prompt_only", "settings": {"identityStrength": 1.6}}) == [
        "settings.identityStrength"
    ]


# ------------------------------------------------------------------ seed span (image i uses seed + i)
@pytest.mark.parametrize(("seed", "n"), [(SEED_MAX, 1), (SEED_MAX - 3, 4), (SEED_MAX - 1, 2), (0, 4)])
def test_seed_span_ok(seed, n):
    r = ok(seed=seed, numImages=n)
    assert (r.seed, r.num_images) == (seed, n)


@pytest.mark.parametrize(("seed", "n"), [(SEED_MAX, 2), (SEED_MAX - 2, 4), (SEED_MAX, 4)])
def test_seed_span_too_big(seed, n):
    err = bad({"prompt": "x", "seed": seed, "numImages": n})
    assert err.errors == [{"path": "seed", "message": f"Must be at most {SEED_MAX - n + 1} when numImages is {n}"}]
    assert err.message == "1 field is invalid."


def test_seed_span_not_checked_when_other_fields_fail():
    """The span check runs only on a valid model, so it never adds a second error or an empty path."""
    assert bad_path({"prompt": "x", "seed": SEED_MAX, "numImages": 5}) == ["numImages"]
    assert bad_path({"prompt": "", "seed": SEED_MAX, "numImages": 2}) == ["prompt"]


def test_resolve_seed_leaves_room_for_the_span():
    assert resolve_seed(7, 4) == 7
    assert resolve_seed(SEED_MAX, 1) == SEED_MAX
    for _ in range(200):
        s = resolve_seed(None, 4)
        assert 0 <= s and s + 3 < RANDOM_SEED_BOUND
