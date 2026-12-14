"""Threshold calibration: quantile, identity bootstrap CI, gate, transfer warnings."""

from __future__ import annotations

import numpy as np
import pytest

from clipcart_bench import calibrate as cal
from clipcart_bench.metrics import cos, gallery


def unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def make_pool(n_ids: int, seed: int = 0, noise: float = 0.6, tiles: int = 4) -> dict[str, list[np.ndarray]]:
    rng = np.random.default_rng(seed)
    out = {}
    for i in range(n_ids):
        base = unit(rng.standard_normal(512))
        out[f"C{i:03d}"] = [unit(base + noise * unit(rng.standard_normal(512))) for _ in range(tiles)]
    return out


def test_counts_follow_the_design():
    sc = cal.calibration_scores(make_pool(32))
    assert sc.impostor.size == 4 * 32 * 31 == 3968
    assert sc.genuine.size == 32
    assert set(np.unique(sc.imp_probe)) == set(range(32))
    assert not np.any(sc.imp_probe == sc.imp_gallery)


def test_tau_is_the_099_quantile_of_the_impostor_scores():
    pool = make_pool(32)
    res = cal.calibrate(pool, b=200)
    sc = cal.calibration_scores(pool)
    assert res.tau == pytest.approx(np.quantile(sc.impostor, 0.99, method="inverted_cdf"), abs=1e-4)
    assert res.far_observed == pytest.approx(np.mean(sc.impostor >= res.tau), abs=1e-4)
    assert 0.005 <= res.far_observed <= 0.02
    assert res.n_impostor == 3968 and res.n_genuine == 32 and res.n_identities == 32
    assert res.bootstrap["unit"] == "identity"
    assert res.tau_ci95[0] <= res.tau <= res.tau_ci95[1]


def test_quantile_on_constructed_scores():
    s = np.arange(1, 101) / 100.0  # 0.01 .. 1.00
    assert cal.quantile(s, 0.99) == pytest.approx(0.99)
    assert cal.quantile(s, 0.5) == pytest.approx(0.50)


def test_ci_widens_with_fewer_identities():
    wide = cal.calibrate(make_pool(10, seed=3), b=400, min_identities=2)
    narrow = cal.calibrate(make_pool(40, seed=3), b=400)
    w = lambda r: r.tau_ci95[1] - r.tau_ci95[0]  # noqa: E731
    assert w(wide) > w(narrow)


def test_bootstrap_resamples_identities_not_pairs():
    """One identity that looks like everyone (a 'hub') shifts tau; resampling identities makes the
    CI reflect whether the hub is drawn. Resampling pairs would hide it."""
    pool = make_pool(30, seed=5)
    hub_base = unit(np.mean([t[0] for t in pool.values()], axis=0))
    pool["C999"] = [unit(hub_base + 0.05 * unit(np.random.default_rng(i).standard_normal(512))) for i in range(4)]
    res = cal.calibrate(pool, b=500)
    sc = cal.calibration_scores(pool)
    # pair-level bootstrap for comparison
    rng = np.random.default_rng(1)
    pair_taus = [cal.quantile(sc.impostor[rng.integers(0, sc.impostor.size, sc.impostor.size)], 0.99) for _ in range(300)]
    pair_w = np.percentile(pair_taus, 97.5) - np.percentile(pair_taus, 2.5)
    assert res.tau_ci95[1] - res.tau_ci95[0] > pair_w


def test_gate_refuses_small_pools():
    small = cal.calibrate(make_pool(20), b=200)
    assert not small.passed
    assert any("usable identities" in p for p in small.problems)
    assert any("impostor scores" in p for p in small.problems)  # 4*20*19 = 1520 < 2000
    ok = cal.calibrate(make_pool(32), b=400)
    assert ok.passed, ok.problems


def test_gate_refuses_a_wide_tau_ci():
    res = cal.calibrate(make_pool(32), b=200, max_ci_width=0.0001)
    assert any("CI width" in p for p in res.problems)


def test_the_calibration_gallery_is_the_scoring_statistic():
    pool = make_pool(3)
    ident = "C001"
    idx = cal.gallery_indices(ident, 4)
    assert len(idx) == 3 and len(set(idx)) == 3
    sc = cal.calibration_scores(pool)
    j = sc.identities.index(ident)
    g = gallery([pool[ident][i] for i in idx])
    probe = [i for i in range(4) if i not in idx][0]
    assert sc.genuine[sc.gen_identity == j][0] == pytest.approx(cos(pool[ident][probe], g))


def test_too_few_tiles_is_an_error():
    with pytest.raises(cal.CalibrationError):
        cal.gallery_indices("x", 3)


def test_threshold_warning_above_3_percent():
    assert cal.threshold_warning(0.031, {}) is True
    assert cal.threshold_warning(0.03, {"instantid": 0.01}) is False
    assert cal.threshold_warning(None, {"instantid": 0.05}) is True
    assert cal.threshold_warning(None, {"instantid": None}) is False


def test_to_json_states_every_count():
    res = cal.calibrate(make_pool(32), b=200)
    j = res.to_json()
    for k in ("tau", "tau_ci95", "n_identities", "n_impostor", "n_genuine", "far_observed_ci95", "tar_ceiling_ci95"):
        assert k in j
    assert j["passed"] is True
