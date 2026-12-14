"""The core and worker functions the bench calls keep the signatures it relies on."""

from __future__ import annotations

import inspect

import pytest

from clipcart_core import geometry, job, photo_analysis, photo_set, scoring, weights


def params(fn) -> dict[str, inspect.Parameter]:
    return dict(inspect.signature(fn).parameters)


def test_run_job_keywords():
    p = params(job.run_job)
    assert list(p)[:2] == ["raw_camel", "reference"]
    for k in ("engine", "faces", "request_id", "cold_start_ms", "gpu_type", "deadline", "on_stage", "rate_usd_s"):
        assert p[k].kind is inspect.Parameter.KEYWORD_ONLY, k
    # image_index arrives with track B; the bench passes it only when present (runner.LocalExecutor)
    if "image_index" in p:
        assert p["image_index"].default == 0


def test_reference_and_scoring_helpers():
    assert list(params(job.prepare_reference)) == ["data", "faces"]
    assert list(params(scoring.score_image))[:3] == ["rgb", "reference_embeddings", "faces"]
    assert params(scoring.score_image)["detected"].kind is inspect.Parameter.KEYWORD_ONLY
    assert list(params(geometry.map_kps_to_canvas)) == ["kps", "src_wh", "dst_wh"]


def test_photo_analysis_and_decide():
    assert list(params(photo_set.decide)) == ["character_id", "photos"]
    p = params(photo_analysis.analyze_photo)
    assert list(p)[:2] == ["data", "faces"] and p["keep_rgb"].kind is inspect.Parameter.KEYWORD_ONLY
    assert photo_set.holdout_target(14) == 3 and photo_set.holdout_target(11) == 2
    assert {"id", "created_at", "role", "embedding"} <= set(params(photo_set.PhotoIn))


def test_weights_fetch_takes_any_manifest():
    p = params(weights.fetch)
    assert {"dest", "include_diffusion", "manifest", "downloader"} <= set(p)
    assert set(params(weights.check_ready)) == {"dest", "components", "manifest"}


def test_local_worker_load_models():
    worker = pytest.importorskip("clipcart_local.worker", reason="clipcart_local lives in the local GPU venv")
    assert list(params(worker.load_models)) == ["offload"]
    assert list(params(worker.load_face_models)) == []
