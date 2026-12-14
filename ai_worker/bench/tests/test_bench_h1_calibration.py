"""Hostile tester 1: threshold calibration (FINAL-PLAN §3.2).

Counts, tau, the observed FAR and the identity-bootstrap CI are all recomputed independently: the
bootstrap by literally expanding each replicate into a resampled pool of identities (copies of a
drawn identity are distinct identities, and pairs of copies of the same source are not impostors).
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from clipcart_bench import calibrate as cal
from clipcart_bench.metrics import gallery


def unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def make_pool(n_ids, seed=0, noise=0.6, tiles=4, d=128):
    rng = np.random.default_rng(seed)
    out = {}
    for i in range(n_ids):
        base = unit(rng.standard_normal(d))
        out[f"C{i:03d}"] = [unit(base + noise * unit(rng.standard_normal(d))) for _ in range(tiles)]
    return out


def independent_scores(pool):
    """impostor: every tile of i vs gallery_j (i != j); genuine: the non-gallery tile vs its own gallery."""
    ids = sorted(pool)
    gal = {}
    probe = {}
    for ident in ids:
        g_idx = cal.gallery_indices(ident, len(pool[ident]))
        mean = np.mean([unit(np.asarray(pool[ident][k], dtype=np.float64)) for k in g_idx], axis=0)
        gal[ident] = mean / np.linalg.norm(mean)
        probe[ident] = [k for k in range(len(pool[ident])) if k not in g_idx]
    imp, pairs, gen = [], [], []
    for j, gj in enumerate(ids):
        for i, pi in enumerate(ids):
            if i == j:
                for k in probe[pi]:
                    gen.append(float(unit(np.asarray(pool[pi][k])) @ gal[gj]))
                continue
            for t in pool[pi]:
                imp.append(float(unit(np.asarray(t)) @ gal[gj]))
                pairs.append((i, j))
    return np.array(imp), pairs, np.array(gen), ids


def inv_cdf_quantile(x, q):
    """Smallest s with share(x <= s) >= q, by sorting (no numpy quantile)."""
    xs = sorted(x)
    k = math.ceil(q * len(xs) - 1e-9)
    return xs[max(0, k - 1)]


# ------------------------------------------------------------------ counts
@pytest.mark.parametrize("n", [24, 32])
def test_impostor_and_genuine_counts(n):
    # §3.2: impostor 4 x n x (n-1); genuine n
    sc = cal.calibration_scores(make_pool(n, seed=n))
    assert sc.impostor.size == 4 * n * (n - 1)
    assert sc.genuine.size == n
    pairs = {}
    for i, j in zip(sc.imp_probe.tolist(), sc.imp_gallery.tolist(), strict=True):
        pairs[(i, j)] = pairs.get((i, j), 0) + 1
    assert len(pairs) == n * (n - 1) and set(pairs.values()) == {4}
    assert all(i != j for i, j in pairs)


def test_scores_match_an_independent_recomputation():
    pool = make_pool(6, seed=4)
    sc = cal.calibration_scores(pool)
    imp, pairs, gen, _ = independent_scores(pool)
    np.testing.assert_allclose(np.sort(sc.impostor), np.sort(imp), atol=1e-6)
    np.testing.assert_allclose(np.sort(sc.genuine), np.sort(gen), atol=1e-6)


def test_gallery_indices_are_deterministic_content_free_and_three_distinct():
    for ident in ("C000", "C017", "zz", "S01"):
        a = cal.gallery_indices(ident, 4)
        assert a == cal.gallery_indices(ident, 4)
        assert len(set(a)) == 3 and all(0 <= k < 4 for k in a)
    # independent of tile content: same id, different tiles -> same gallery tiles
    p1 = {"C000": [unit(np.random.default_rng(k).standard_normal(16)) for k in range(4)]}
    p2 = {"C000": [unit(np.random.default_rng(100 + k).standard_normal(16)) for k in range(4)]}
    p1["C001"] = p2["C001"] = [unit(np.random.default_rng(50 + k).standard_normal(16)) for k in range(4)]
    assert cal.gallery_indices("C000", 4) == cal.gallery_indices("C000", 4)
    assert cal.calibration_scores(p1).impostor.size == cal.calibration_scores(p2).impostor.size == 8


def test_identity_with_too_few_tiles_is_refused():
    pool = make_pool(5)
    pool["C003"] = pool["C003"][:3]
    with pytest.raises(cal.CalibrationError):
        cal.calibrate(pool, b=50, min_identities=2, min_impostors=1)


def test_single_identity_is_refused():
    with pytest.raises(cal.CalibrationError):
        cal.calibrate(make_pool(1), b=50)


# ------------------------------------------------------------------ tau and FAR
def test_tau_is_the_inverted_cdf_099_quantile_recomputed_by_sorting():
    pool = make_pool(32, seed=7)
    res = cal.calibrate(pool, b=200)
    imp, _, gen, _ = independent_scores(pool)
    tau = inv_cdf_quantile(imp, 0.99)
    assert res.tau == pytest.approx(tau, abs=2e-6)
    far = float(np.mean(imp >= res.tau))
    assert res.far_observed == pytest.approx(far, abs=1e-5)
    assert res.tar_ceiling == pytest.approx(float(np.mean(gen >= res.tau)), abs=1e-4)
    # FAR 1% target leaves "about 40 tail points" for 3 968 impostors
    assert res.bootstrap["tailPoints"] == int(np.sum(imp >= res.tau))
    assert 38 <= res.bootstrap["tailPoints"] <= 42
    assert res.far_target == 0.01


def test_quantile_of_a_constructed_sorted_set():
    # 200 scores 0.000..0.199: smallest s with share(<= s) >= 0.99 is the 198th value = 0.197
    x = np.arange(200) / 1000.0
    assert cal.quantile(x, 0.99) == pytest.approx(0.197)
    assert cal.quantile(np.array([0.3]), 0.99) == pytest.approx(0.3)


# ------------------------------------------------------------------ the identity bootstrap CI
def test_tau_ci_matches_an_explicit_resampled_pool_recomputation():
    """Re-draw identities with the same RNG stream (chunks of 200), build each replicate's impostor
    multiset explicitly (pair (i, j) appears m_i * m_j times), and take its inverted-CDF quantile."""
    pool = make_pool(26, seed=8)
    b = 400
    res = cal.calibrate(pool, b=b, seed=31)
    sc = cal.calibration_scores(pool)
    n = len(sc.identities)
    rng = np.random.default_rng(31)
    taus = []
    for start in range(0, b, 200):
        nb = min(200, b - start)
        draws = rng.integers(0, n, size=(nb, n))
        for k in range(nb):
            m = np.bincount(draws[k], minlength=n)
            w = m[sc.imp_probe] * m[sc.imp_gallery]
            expanded = np.repeat(sc.impostor, w)
            taus.append(inv_cdf_quantile(expanded.tolist(), 0.99))
    lo, hi = np.percentile(taus, [2.5, 97.5])
    assert res.tau_ci95[0] == pytest.approx(round(lo, 4), abs=1.5e-4)
    assert res.tau_ci95[1] == pytest.approx(round(hi, 4), abs=1.5e-4)
    assert res.bootstrap["unit"] == "identity" and res.bootstrap["b"] == b


def test_calibration_is_deterministic_for_a_seed_and_changes_with_it():
    pool = make_pool(24, seed=9)
    a = cal.calibrate(pool, b=300, seed=5)
    b = cal.calibrate(pool, b=300, seed=5)
    c = cal.calibrate(pool, b=300, seed=6)
    assert a.to_json() == b.to_json()
    assert a.tau == c.tau
    assert a.tau_ci95 != c.tau_ci95 or a.far_observed_ci95 != c.far_observed_ci95


def test_identity_order_and_dict_order_do_not_change_the_result():
    pool = make_pool(24, seed=10)
    rev = dict(reversed(list(pool.items())))
    assert cal.calibrate(pool, b=200).to_json() == cal.calibrate(rev, b=200).to_json()


def test_tau_ci_contains_tau_and_far_ci_contains_observed_far():
    res = cal.calibrate(make_pool(30, seed=11), b=500)
    assert res.tau_ci95[0] <= res.tau <= res.tau_ci95[1]
    assert res.far_observed_ci95[0] <= res.far_observed <= res.far_observed_ci95[1]
    assert 0.0 <= res.tar_ceiling_ci95[0] <= res.tar_ceiling_ci95[1] <= 1.0


# ------------------------------------------------------------------ the gate
def test_gate_boundary_24_identities_passes_23_fails():
    # §3.2: needs at least 24 usable identities and at least 2 000 impostor scores
    ok = cal.calibrate(make_pool(24, seed=12), b=300)
    assert ok.n_impostor == 2208
    assert not any("identities" in p for p in ok.problems), ok.problems
    bad = cal.calibrate(make_pool(23, seed=12), b=300)
    assert bad.n_impostor == 2024  # >= 2000: only the identity rule fails
    assert any("usable identities" in p for p in bad.problems)
    assert not any("impostor scores" in p for p in bad.problems)
    assert not bad.passed


def test_impostor_count_gate_uses_the_real_count():
    res = cal.calibrate(make_pool(24, seed=13), b=200, min_impostors=2209)
    assert any("impostor scores" in p for p in res.problems)
    res = cal.calibrate(make_pool(24, seed=13), b=200, min_impostors=2208)
    assert not any("impostor scores" in p for p in res.problems)


def _two_level_pool(low, high, n=24, high_pairs=((0, 1), (2, 3), (4, 5)), dim=32):
    """Identities whose impostor scores take exactly two values: `low` for most pairs and `high`
    for a few identity pairs (about 1.09 % of impostors), so the identity bootstrap moves tau between
    the two values only. All four tiles of an identity are the same unit vector."""
    g = np.full((n, n), low)
    for i, j in high_pairs:
        g[i, j] = g[j, i] = high
    np.fill_diagonal(g, 1.0)
    chol = np.linalg.cholesky(g)
    vecs = np.zeros((n, dim))
    vecs[:, :n] = chol
    return {f"C{i:03d}": [vecs[i].copy() for _ in range(4)] for i in range(n)}


def test_two_level_pool_puts_tau_on_the_high_level():
    pool = _two_level_pool(0.30, 0.38)
    res = cal.calibrate(pool, b=400)
    assert res.tau == pytest.approx(0.38, abs=1e-6)
    # FAR is measured at the STORED tau (6 decimals) on the product's own (float32-gallery) scores;
    # with exact ties at 0.38 the share at or above it can only be <= the 24 high-level impostors
    sc = cal.calibration_scores(pool)
    assert res.far_observed == pytest.approx(float(np.mean(sc.impostor >= res.tau)), abs=1e-5)
    assert res.far_observed <= 24 / 2208 + 1e-9
    assert res.n_identities == 24 and res.n_impostor == 2208


def test_tau_ci_width_exactly_at_the_008_limit_passes():
    """§3.2 gate: "a tau CI width <= 0.08". Here the CI is exactly [0.30, 0.38] (both levels are
    taken by well over 2.5 % of the replicates), so its width is exactly 0.08 and the gate must pass."""
    res = cal.calibrate(_two_level_pool(0.30, 0.38), b=2000)
    assert res.tau_ci95 == (0.3, 0.38)
    assert not any("CI width" in p for p in res.problems), res.problems
    assert res.passed, res.problems


def test_tau_ci_width_above_the_limit_fails():
    res = cal.calibrate(_two_level_pool(0.30, 0.39), b=2000)
    assert res.tau_ci95 == (0.3, 0.39)
    assert any("CI width" in p for p in res.problems)


# ------------------------------------------------------------------ transfer warning
@pytest.mark.parametrize(
    ("subject_far", "floors", "expected"),
    [(0.03, {}, False), (math.nextafter(0.03, 1), {}, True), (None, {"instantid": 0.03}, False),
     (None, {"instantid": 0.0300001}, True), (0.0, {"a": None, "b": 0.031}, True), (None, {}, False)],
)
def test_threshold_warning_is_strictly_above_3_percent(subject_far, floors, expected):
    assert cal.threshold_warning(subject_far, floors) is expected


def test_same_statistic_as_bench_scoring():
    # the calibration gallery is metrics.gallery of the 3 hash-chosen tiles (unit mean of unit vectors)
    pool = make_pool(4, seed=14)
    sc = cal.calibration_scores(pool)
    for j, ident in enumerate(sc.identities):
        idx = cal.gallery_indices(ident, 4)
        g = gallery([pool[ident][k] for k in idx]).astype(np.float64)
        probe = [k for k in range(4) if k not in idx][0]
        assert sc.genuine[sc.gen_identity == j][0] == pytest.approx(float(unit(pool[ident][probe]) @ g), abs=1e-6)
