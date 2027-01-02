"""A5: pricing (dated rates, Money strings), timing (injectable clock), log redaction."""

from __future__ import annotations

import json
from decimal import Decimal

import pytest

from clipcart_core import pricing
from clipcart_core.log import get_logger, prompt_fingerprint
from clipcart_core.timing import Deadline, SoftDeadline, StageTimer


def test_rates_are_the_dated_values():
    assert pricing.RATES_DATE == "2026-12-09"
    assert pricing.GPU_USD_S == {"A10": Decimal("0.000275"), "L4": Decimal("0.000206"), "L40S": Decimal("0.000542"),
                                 "H100": Decimal("0.001097")}
    assert pricing.CORE_USD_S == Decimal("0.0000131")
    assert pricing.GIB_USD_S == Decimal("0.00000222")


def test_expected_and_worst_rates():
    assert pricing.expected_rate("A10", 2, 16) == Decimal("0.00033672")
    assert pricing.worst_rate("A10", 4, 16) == Decimal("0.00039844")
    assert pricing.worst_rate(None, 4, 4) == Decimal("0.00007016")
    with pytest.raises(ValueError):
        pricing.expected_rate("A10G", 2, 16)
    with pytest.raises(ValueError):
        pricing.expected_rate("A10", -1, 16)
    with pytest.raises(ValueError):
        pricing.expected_rate("A10", float("nan"), 16)


def test_cost_usd_rounds_up_to_6dp():
    assert pricing.cost_usd(Decimal("0.00039844"), 690) == "0.274924"  # 0.2749236 rounded UP
    assert pricing.cost_usd(Decimal("0.00039844"), 930) == "0.370550"  # 0.3705492
    assert pricing.cost_usd(Decimal("0.00007016"), 2010) == "0.141022"  # 0.1410216
    assert pricing.cost_usd(Decimal(0), 100) == "0.000000"
    assert pricing.cost_usd(Decimal("0.000001"), Decimal("0.5")) == "0.000001"
    with pytest.raises(ValueError):
        pricing.cost_usd(Decimal("0.1"), -1)


def test_deadline_with_fake_clock():
    now = [100.0]
    d = Deadline(270, clock=lambda: now[0])
    assert not d.expired() and d.remaining() == 270
    d.check()
    now[0] = 369.999
    assert not d.expired()
    now[0] = 370.0
    assert d.expired() and d.remaining() == 0
    with pytest.raises(SoftDeadline):
        d.check()
    with pytest.raises(ValueError):
        Deadline(0)


def test_stage_timer_with_fake_clock():
    t = [0.0]
    timer = StageTimer(clock=lambda: t[0])
    with timer.stage("validate"):
        t[0] += 0.0034
    with timer.stage("generate"):
        t[0] += 1.25
    with pytest.raises(RuntimeError):
        with timer.stage("encode"):
            t[0] += 0.01
            raise RuntimeError("boom")
    assert timer.stages_ms == {"validate": 3, "generate": 1250, "encode": 10}
    assert timer.elapsed_ms() == 1263
    assert list(timer.stages_ms) == ["validate", "generate", "encode"]


def test_prompt_fingerprint():
    fp = prompt_fingerprint("secret prompt \U0001F600")
    assert fp["promptLen"] == 15 and len(fp["promptSha256"]) == 12
    assert prompt_fingerprint("a\ud800")["promptLen"] == 2  # lone surrogate never crashes logging


def test_log_lines_are_ascii_json_with_redaction(capsys):
    log = get_logger(requestId="req_x")
    log.info(
        "stage_done",
        stage="generate",
        durationMs=12,
        prompt="TOP SECRET PROMPT",
        negativePrompt="also secret",
        imageWebp=b"\x00\x01",
        blob=b"raw bytes",
        note="café",
    )
    err = capsys.readouterr().err.strip().splitlines()
    line = err[-1]
    assert line.isascii()
    rec = json.loads(line)
    assert rec["msg"] == "stage_done" and rec["level"] == "info" and rec["requestId"] == "req_x"
    assert rec["stage"] == "generate" and rec["durationMs"] == 12 and "ts" in rec
    assert "TOP SECRET" not in line and "also secret" not in line and "raw bytes" not in line
    assert rec["prompt"] == rec["imageWebp"] == rec["blob"] == "<redacted>"
    assert rec["note"] == "café"


def test_log_redacts_numpy_arrays(capsys):
    import numpy as np

    get_logger().info("emb", vector=np.arange(512, dtype=np.float32), scalar=np.float32(0.5))
    rec = json.loads(capsys.readouterr().err.strip().splitlines()[-1])
    assert rec["vector"] == "<redacted>"
