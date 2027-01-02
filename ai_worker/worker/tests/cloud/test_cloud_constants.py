"""T1: cloud constants agree with M0 config, the schema and the lock files; the cost math by hand."""

from __future__ import annotations

import ast
import re
import sys
import tomllib
from decimal import Decimal
from pathlib import Path

from clipcart_worker import config as m0
from clipcart_worker.cloud import constants as c
from clipcart_worker.cloud import costs

PYTHON_DIR = Path(__file__).resolve().parents[3]
SCHEMA_SQL = PYTHON_DIR.parent / "apps" / "web" / "src" / "db" / "migrations" / "0001_init_schema.sql"
LOCAL_LOCK = PYTHON_DIR / "local_gpu" / "uv.lock"


def _schema() -> str:
    return SCHEMA_SQL.read_text(encoding="utf-8")


def test_shared_values_equal_m0_config():
    # The cloud worker moved to an L4 with a 60 s scaledown (cloud-first); the M0 trial app keeps its A10.
    for name in ("APP_NAME", "VOLUME_NAME", "WEIGHTS_MOUNT", "CPU_REQUEST", "CPU_LIMIT", "MEMORY_MIB",
                 "SOFT_DEADLINE_S", "CONTAINER_ENV", "REQUIREMENTS_PATH"):
        assert getattr(c, name) == getattr(m0, name), name
    assert c.GPU == "L4" and c.SCALEDOWN_WINDOW_S == 60 and c.RETRIES == m0.RETRIES == 0


def test_pools_are_disjoint_and_prefixes_never_match_each_other():
    from clipcart_worker.cloud.queue_sql import like_prefix

    types = [t for p in c.POOLS for t in p.types]
    assert len(types) == len(set(types))
    assert set(types) == {"generate", "analyze_photos", "generate_video", "generate_talking", "face_compare",
                          "generate_story"}
    assert [p.function for p in c.POOLS] == ["run_gpu", "run_analyze", "run_media"]
    for a in c.POOLS:
        for b in c.POOLS:
            if a is not b:
                # LIKE 'modal:%' must never reset a 'modal-cpu:' job and the other way round
                assert not b.prefix.startswith(a.prefix), (a.prefix, b.prefix)
    assert like_prefix("modal:") == "modal:%" and not "modal-cpu:x".startswith("modal:")
    assert c.ANALYZE_POOL.gpu is None and c.ANALYZE_POOL.label == "cpu"
    assert c.ANALYZE_POOL.timeout_s >= c.ANALYZE_POOL.drain_stop_s + c.ANALYZE_POOL.job_max_s
    assert c.GPU_POOL.timeout_s == c.RUN_WORKER_TIMEOUT_S


def test_stage_names():
    assert c.ENVIRONMENTS == ("dev", "main") and c.PROD_ENVIRONMENT == "main" == c.WEIGHTS_ENVIRONMENT
    assert c.STAGE_OF_ENV == {"dev": "dev", "main": "prod"} and c.SECRET_NAME == "clipcart"


def test_timing_relations():
    assert c.DRAIN_STOP_S + c.JOB_MAX_S + 60 <= c.RUN_WORKER_TIMEOUT_S
    assert c.IMAGE_MAX_S > c.SOFT_DEADLINE_S
    assert c.JOB_MAX_S >= c.JOB_SETUP_S + c.MAX_IMAGES * c.IMAGE_MAX_S
    # a healthy multi-image job heartbeats (save_image) at least every HEARTBEAT_GAP_MAX_S, so the stale rule
    # never resets it even though the whole job may run longer than STALE_AFTER_S
    assert c.STALE_AFTER_S > c.HEARTBEAT_GAP_MAX_S >= c.JOB_SETUP_S + c.IMAGE_MAX_S
    assert c.RUN_WORKER_TIMEOUT_S <= 24 * 3600  # Modal's function timeout limit
    assert c.QUEUE_TIMEOUT_MIN == c.SWEEP_PERIOD_MIN == 30
    assert c.RUN_WORKER_MAX_CONTAINERS == 1
    assert c.BREAKER_WEIGHTS_S > c.BREAKER_S > 0
    assert c.SWEEP_TIMEOUT_S <= 120 and c.WAKE_TIMEOUT_S <= 30


def test_timeout_covers_the_largest_generation():
    """numImages is 1-4 (schema CHECK and core validation): a 4-image job claimed just before DRAIN_STOP_S, each
    image at its soft deadline, still ends inside the Modal timeout."""
    m = re.search(r'"generations_num_images_check" CHECK \("generations"\."num_images" BETWEEN 1 AND (\d+)\)', _schema())
    assert m, "num_images CHECK not found in 0001_init_schema.sql"
    assert int(m.group(1)) == c.MAX_IMAGES
    from clipcart_core import request

    assert request.LIMITS["numImages"]["maximum"] == c.MAX_IMAGES
    worst_job = c.JOB_SETUP_S + c.MAX_IMAGES * (c.SOFT_DEADLINE_S + 30)
    assert c.DRAIN_STOP_S + worst_job <= c.RUN_WORKER_TIMEOUT_S


def test_linger_covers_the_longest_retry_backoff():
    from clipcart_local import policy

    m = re.search(r'"max_attempts" smallint DEFAULT (\d+) NOT NULL', _schema())
    assert m, "max_attempts default not found in 0001_init_schema.sql"
    max_attempts = int(m.group(1))
    # decide_retry: a retry happens after attempt k < max_attempts with delay BACKOFF_BASE_S * 2**k
    longest = policy.BACKOFF_BASE_S * 2 ** (max_attempts - 1)
    assert c.LINGER_S >= longest
    assert policy.decide_retry(policy.storage_failure("x"), max_attempts - 1, max_attempts).delay.total_seconds() == longest


def test_ledger_kind_is_allowed_by_the_usage_events_check():
    m = re.search(r'"usage_events_kind_check" CHECK \("usage_events"\."kind" IN \(([^)]*)\)\)', _schema())
    assert m, "usage_events kind CHECK not found"
    kinds = re.findall(r"'([a-z_]+)'", m.group(1))
    assert c.LEDGER_KIND in kinds and c.LEDGER_KIND == "generate"


def test_pins_equal_local_gpu_lock():
    lock = tomllib.loads(LOCAL_LOCK.read_text(encoding="utf-8"))
    versions = {p["name"]: p["version"] for p in lock["package"]}
    for pin in c.GPU_EXTRA_PINS:
        name, _, version = pin.partition("==")
        assert versions.get(name) == version, pin
    assert set(c.LIGHT_PINS) <= set(c.GPU_EXTRA_PINS)


def test_paths_on_the_laptop():
    assert c.REQUIREMENTS_PATH.is_file()
    assert c.LOCAL_PKG_DIR.is_dir() and (c.LOCAL_PKG_DIR / "worker.py").is_file()
    assert (c.PYTHON_DIR / "pyproject.toml").is_file()


def test_constants_imports_only_stdlib():
    tree = ast.parse(Path(c.__file__).read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            mods = [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            mods = [node.module or ""]
        else:
            continue
        for m in mods:
            assert m.split(".")[0] in sys.stdlib_module_names or m == "__future__", m


def test_cost_functions_by_hand():
    mem = Decimal(16384) / Decimal(1024)
    expected = Decimal("0.000206") + Decimal("2.0") * Decimal("0.0000131") + mem * Decimal("0.00000222")
    worst = Decimal("0.000206") + Decimal("4.0") * Decimal("0.0000131") + mem * 2 * Decimal("0.00000222")
    assert costs.rate() == expected == Decimal("0.00026772")
    assert costs.worst_rate() == worst == Decimal("0.00032944")
    assert costs.worst_call_usd() == worst * (2520 + 60)
    cpu = Decimal("2.0") * Decimal("0.0000131") + Decimal(4) * Decimal("0.00000222")
    cpu_worst = Decimal("2.0") * Decimal("0.0000131") + Decimal(4) * 2 * Decimal("0.00000222")
    media_worst = Decimal("2.0") * Decimal("0.0000131") + Decimal(8) * 2 * Decimal("0.00000222")  # 8 GiB
    assert costs.rate(c.ANALYZE_POOL) == cpu == Decimal("0.00003508")
    spec = c.REMOTE_ENGINES["ltx25_modal"]  # the dearest single remote call: LTX-2.5 on an H100, 1680 s cap + tail
    assert costs.remote_call_worst_usd(spec) == max(costs.remote_call_worst_usd(s) for s in c.REMOTE_ENGINES.values())
    assert costs.remote_call_worst_usd(spec) == Decimal("2.494395")
    assert costs.remote_call_worst_usd(c.REMOTE_ENGINES["ltx13_modal"]) == Decimal("0.839588")
    # media: a 160-scene story video (12 minutes) in each of its three containers; the remote part: one dearest
    # call per scene a story video renders at the same time (SCENE_PARALLEL = 3)
    pools = worst * (1260 + 60) + cpu_worst * (300 + 30) + media_worst * (c.MEDIA_JOB_MAX_S + 30) * 3
    assert costs.worst_budget_overshoot_usd() == (pools + costs.remote_cost_of(1680 + 60, spec) * 3
                                                  + costs.train_worst_call_usd())
    assert Decimal("0.84") < costs.worst_call_usd() < Decimal("0.86")
    # 0.4349 GPU + 0.0145 analyze + 3.3792 media + 3 x 2.4944 LTX-2.5 + 1.1057 training = 12.4174
    assert Decimal("12.35") < costs.worst_budget_overshoot_usd() < Decimal("12.45")
    spec = c.REMOTE_ENGINES["ltx_modal"]
    assert costs.remote_rate(spec) == Decimal("0.000206") + 4 * Decimal("0.0000131") + 32 * Decimal("0.00000222")


def test_cost_of_rounds_up_and_never_negative():
    assert costs.cost_of(0) == Decimal("0.000000")
    assert costs.cost_of(-5) == Decimal("0.000000")
    assert costs.cost_of(1) == Decimal("0.000268")  # 0.00026772 rounded up
    assert costs.seconds_3dp(1.0001) == Decimal("1.001")
    assert costs.cost_of(100) == (Decimal("0.00026772") * 100).quantize(Decimal("0.000001"))
    lines = costs.lines()
    assert any("worst single call" in ln for ln in lines) and any("overshoot" in ln for ln in lines)


def test_every_pool_ledger_kind_is_allowed_after_migration_0010():
    sql = (SCHEMA_SQL.parent / "0010_usage_media_kinds.sql").read_text(encoding="utf-8")
    m = re.search(r'CHECK \("usage_events"\."kind" IN \(([^)]*)\)\)', sql)
    assert m, "usage_events kind CHECK not found in 0010"
    kinds = set(re.findall(r"'([a-z_]+)'", m.group(1)))
    assert {p.ledger_kind for p in c.POOLS} <= kinds
    assert {"generate", "train_lora", "analyze_photos", "bench"} <= kinds  # widening only
