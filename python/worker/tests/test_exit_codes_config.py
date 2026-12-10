"""Exit-code table (plan 7.4) and config math (plan 10)."""

from __future__ import annotations

from decimal import Decimal

import pytest

from clipcart_core.errors import REASONS, JobError, reason_spec
from clipcart_worker import config as cfg
from clipcart_worker.exit_codes import EXIT_CANCELED, EXIT_SUCCEEDED, EXIT_TABLE, RESERVED_EXITS, exit_for, row_for

PLAN_TABLE = {
    10: ("VALIDATION_FAILED", "invalid_request", False),
    11: ("VALIDATION_FAILED", "invalid_reference", False),
    12: ("VALIDATION_FAILED", "output_path_unusable", False),
    13: ("NO_FACE_IN_REFERENCE", "no_usable_face", False),
    14: ("GENERATION_DISABLED", "paid_gate_closed", False),
    15: ("GENERATION_DISABLED", "spend_not_confirmed", False),
    20: ("GPU_OUT_OF_MEMORY", "cuda_oom", True),
    21: ("TIMEOUT", "soft_deadline", True),
    22: ("TIMEOUT", "platform_timeout", True),
    23: ("TIMEOUT", "client_deadline", True),
    24: ("WORKER_CRASHED", "container_lost", False),
    30: ("INTERNAL", "weights_missing", False),
    31: ("INTERNAL", "model_load_failed", False),
    32: ("INTERNAL", "cuda_error", False),
    33: ("INTERNAL", "non_finite_output", False),
    34: ("INTERNAL", "unexpected_remote", False),
    35: ("INTERNAL", "bad_remote_result", False),
    36: ("INTERNAL", "modal_auth", False),
    37: ("INTERNAL", "modal_unreachable", False),
    38: ("INTERNAL", "modal_error", False),
    39: ("INTERNAL", "output_write_failed", False),
    40: ("INTERNAL", "unexpected_local", False),
    50: ("LORA_FILE_MISSING", "lora_file_missing", False),
    51: ("LORA_FILE_MISSING", "lora_not_on_this_worker", False),
    52: ("VALIDATION_FAILED", "lora_file_invalid", False),
    53: ("VALIDATION_FAILED", "lora_needs_full_gpu", False),
    54: ("NOT_ENOUGH_PHOTOS", "photos_removed", False),
    55: ("INTERNAL", "non_finite_loss", False),
    56: ("INTERNAL", "lora_unload_failed", False),
}


def test_table_equals_plan():
    assert {r.exit: (r.code.value, r.reason, r.retryable) for r in EXIT_TABLE} == PLAN_TABLE
    assert EXIT_SUCCEEDED == 0 and EXIT_CANCELED == 41


def test_bijection_and_reserved_exits():
    exits = [r.exit for r in EXIT_TABLE]
    keys = [(r.code, r.reason) for r in EXIT_TABLE]
    assert len(set(exits)) == len(exits)
    assert len(set(keys)) == len(keys)
    all_exits = set(exits) | {EXIT_SUCCEEDED, EXIT_CANCELED}
    assert len(all_exits) == len(exits) + 2
    for e in all_exits:
        assert e not in RESERVED_EXITS and e < 128 and e not in {1, 2, 120, 126, 127}


def test_every_reason_has_exactly_one_exit():
    assert {(s.code, s.reason) for s in REASONS} == {(r.code, r.reason) for r in EXIT_TABLE}


def test_retryable_flag_matches_job_error():
    for row in EXIT_TABLE:
        err = JobError(row.code, row.reason, "m", stage="s")
        assert err.retryable == row.retryable == reason_spec(row.code, row.reason).retryable
        assert exit_for(err.code, err.reason) == row.exit
        assert row_for(err.code.value, err.reason) is row


def test_no_exit_mixes_retryable_and_final():
    by_exit: dict[int, set[bool]] = {}
    for r in EXIT_TABLE:
        by_exit.setdefault(r.exit, set()).add(r.retryable)
    assert all(len(v) == 1 for v in by_exit.values())


def test_internal_never_retryable_and_crash_final():
    for r in EXIT_TABLE:
        if r.code.value == "INTERNAL":
            assert r.retryable is False
    assert row_for("WORKER_CRASHED", "container_lost").retryable is False


def test_unknown_pair_maps_to_unexpected_local():
    assert exit_for("INTERNAL", "nope") == 40
    assert exit_for("NOT_A_CODE", "x") == 40


# ------------------------------------------------------------------ config math (plan 10)
def test_deadline_ordering():
    assert cfg.CLIENT_DEADLINE_S == 660 and cfg.CLIENT_DEADLINE_S >= cfg.STARTUP_TIMEOUT_S + cfg.TIMEOUT_S
    assert cfg.SOFT_DEADLINE_S < cfg.TIMEOUT_S
    assert cfg.SMOKE_SESSION_CAP_S >= cfg.CLIENT_DEADLINE_S
    assert cfg.SETUP_CLIENT_DEADLINE_S == 1980 >= cfg.FETCH_TIMEOUT_S + cfg.FETCH_STARTUP_TIMEOUT_S


def test_container_guards():
    assert cfg.MAX_CONTAINERS == 1 and cfg.RETRIES == 0
    assert type(cfg.MEMORY_MIB) is int and type(cfg.FETCH_MEMORY_MIB) is int  # request only, never a tuple
    assert cfg.GPU == "A10"
    assert cfg.CPU_REQUEST < cfg.CPU_LIMIT
    assert cfg.APP_NAME == "clipcart-worker" and cfg.VOLUME_NAME == "clipcart-weights"
    assert cfg.CONTAINER_ENV == {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"}


def test_rates_from_config():
    assert cfg.generator_expected_rate() == Decimal("0.00033672")
    assert cfg.generator_worst_rate() == Decimal("0.00039844")
    assert cfg.fetch_worst_rate() == Decimal("0.00007016")


@pytest.mark.parametrize(
    ("name", "value"),
    [("generate", "0.274924"), ("smoke", "0.370550"), ("setup-weights", "0.241022")],
)
def test_printed_worst_cases_equal_formula(name, value):
    assert cfg.WORST_CASE_USD[name] == value


def test_worst_case_formulas():
    assert cfg.generate_worst_case_usd() == Decimal("0.00039844") * 690
    assert cfg.smoke_worst_case_usd() == Decimal("0.00039844") * 930
    assert cfg.setup_weights_worst_case_usd() == Decimal("0.00007016") * 2010


def test_every_round_fits_the_cap():
    builder = cfg.builder_round_worst_case_usd()
    tester = cfg.tester_round_worst_case_usd()
    assert builder == pytest.approx(Decimal("1.4370"), abs=Decimal("0.001"))
    assert tester == pytest.approx(Decimal("1.1955"), abs=Decimal("0.001"))
    assert builder <= cfg.ROUND_CAP_USD and tester <= cfg.ROUND_CAP_USD
    assert cfg.ROUND_CAP_USD == Decimal("2.00")
