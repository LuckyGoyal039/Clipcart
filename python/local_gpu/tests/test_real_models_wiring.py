"""The worker's engine loading with ltx_modal (TEST ONLY engine): it never needs the laptop GPU, and without
CLIPCART_REAL_MODELS=1 its check fails, so an explicit generate_video worker exits and a default one drops videos."""

from __future__ import annotations

import pytest

from clipcart_local import worker


def test_ltx_modal_without_opt_in_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CLIPCART_REAL_MODELS", raising=False)
    engine, reason = worker.load_video_engine("ltx_modal", None)
    assert engine is None and reason == "real_models_disabled"


def test_ltx_modal_never_needs_the_local_gpu(monkeypatch: pytest.MonkeyPatch) -> None:
    from clipcart_core.video import registry

    engine = registry.load_engine("ltx_modal")
    assert engine.needs_gpu is False
    assert worker.needs_gpu(("generate_video",), engine) is False


def test_default_engine_is_still_kenburns(monkeypatch: pytest.MonkeyPatch) -> None:
    from clipcart_core.video import registry

    monkeypatch.delenv("CLIPCART_VIDEO_ENGINE", raising=False)
    assert registry.engine_name(None) == "kenburns"
