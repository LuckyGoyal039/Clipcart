"""Hostile tester 1: the crossed, paired subject x prompt cluster bootstrap (FINAL-PLAN §3.5).

Replicates are recomputed by brute force (explicit loops over the drawn subjects and prompts) and
compared with the vectorised implementation; coverage is re-checked on settings the product's own
test does not use (binary outcomes, paired differences, unequal subject counts).
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from clipcart_bench import stats


def ones_like(a):
    return np.ones_like(a, dtype=float)


def brute_reps(num, den, b, seed, s, p):
    """Re-draw exactly as specified (default_rng(seed); subjects then prompts) and compute every
    replicate by looping over the product of the drawn subjects and prompts."""
    rng = np.random.default_rng(seed)
    sd = rng.integers(0, s, size=(b, s))
    pd = rng.integers(0, p, size=(b, p))
    out = np.empty(b)
    for k in range(b):
        nn = dd = 0.0
        for i in sd[k]:
            for j in pd[k]:
                nn += num[i, j]
                dd += den[i, j]
        out[k] = nn / dd if dd > 0 else np.nan
    return out


def test_default_seed_and_b_are_the_planned_ones():
    # §3.5: B = 2 000, percentile, default_rng(20261207)
    assert stats.B_DEFAULT == 2000 and stats.RNG_SEED == 20261207


def test_ci_matches_brute_force_replicates():
    rng = np.random.default_rng(11)
    s, p, b = 6, 5, 400
    num = {"m": rng.random((s, p)) * 3}
    den = {"m": rng.integers(1, 4, (s, p)).astype(float)}
    r = stats.crossed_bootstrap(num, den, b=b, seed=123)
    reps = brute_reps(num["m"], den["m"], b, 123, s, p)
    lo, hi = np.percentile(reps, [2.5, 97.5])
    assert r.estimates["m"].ci95 == pytest.approx((lo, hi), abs=1e-12)
    assert r.estimates["m"].value == pytest.approx(num["m"].sum() / den["m"].sum())


def test_paired_difference_ci_matches_brute_force_same_replicate():
    rng = np.random.default_rng(12)
    s, p, b = 7, 4, 300
    a = rng.random((s, p))
    c = rng.random((s, p))
    num = {"a": a, "c": c}
    den = {"a": ones_like(a), "c": ones_like(c)}
    r = stats.crossed_bootstrap(num, den, pairs=[("a", "c")], b=b, seed=9)
    ra = brute_reps(a, den["a"], b, 9, s, p)
    rc = brute_reps(c, den["c"], b, 9, s, p)
    lo, hi = np.percentile(ra - rc, [2.5, 97.5])
    d = r.diffs[("a", "c")]
    assert d.value == pytest.approx(a.mean() - c.mean())
    assert d.ci95 == pytest.approx((lo, hi), abs=1e-12)


def test_same_seed_same_result_other_seed_other_ci():
    rng = np.random.default_rng(13)
    num = {"m": rng.random((8, 6))}
    den = {"m": np.ones((8, 6))}
    r1 = stats.crossed_bootstrap(num, den, b=500, seed=1)
    r2 = stats.crossed_bootstrap(num, den, b=500, seed=1)
    r3 = stats.crossed_bootstrap(num, den, b=500, seed=2)
    assert r1 == r2
    assert r1.estimates["m"].ci95 != r3.estimates["m"].ci95
    assert r1.estimates["m"].value == r3.estimates["m"].value


def test_ci_with_independent_rng_agrees_within_monte_carlo_error():
    rng = np.random.default_rng(14)
    s, p = 10, 8
    y = rng.normal(0, 1, (s, 1)) + rng.normal(0, 0.5, (1, p)) + rng.normal(0, 0.3, (s, p))
    r = stats.crossed_bootstrap({"m": y}, {"m": np.ones_like(y)})
    own = np.random.default_rng(999)
    reps = []
    for _ in range(4000):
        si = own.integers(0, s, s)
        pj = own.integers(0, p, p)
        reps.append(y[np.ix_(si, pj)].mean())
    lo, hi = np.percentile(reps, [2.5, 97.5])
    assert r.estimates["m"].ci95[0] == pytest.approx(lo, abs=0.06)
    assert r.estimates["m"].ci95[1] == pytest.approx(hi, abs=0.06)


@pytest.mark.parametrize(
    ("s", "has_ci", "flag"),
    [(1, False, "too_few_subjects"), (2, False, "too_few_subjects"), (3, True, "few_subjects"),
     (7, True, "few_subjects"), (8, True, None), (12, True, None)],
)
def test_small_n_rules(s, has_ci, flag):
    # §3.5: < 3 subjects -> CIs null; < 8 -> ciWarning few_subjects
    rng = np.random.default_rng(s)
    a = rng.random((s, 4))
    c = rng.random((s, 4))
    r = stats.crossed_bootstrap({"a": a, "c": c}, {"a": ones_like(a), "c": ones_like(c)}, pairs=[("a", "c")], b=200)
    assert (r.estimates["a"].ci95 is not None) is has_ci
    assert (r.diffs[("a", "c")].ci95 is not None) is has_ci
    for f in ("too_few_subjects", "few_subjects"):
        assert (f in r.flags) is (f == flag)
    # the point estimate is always there
    assert r.estimates["a"].value == pytest.approx(a.mean())
    assert r.diffs[("a", "c")].value == pytest.approx(a.mean() - c.mean())


def test_one_prompt_gives_a_subjects_only_ci():
    # §3.5: in quick mode each category has one prompt, so its CI comes from subjects only
    rng = np.random.default_rng(21)
    s, b = 9, 500
    y = rng.random((s, 1))
    r = stats.crossed_bootstrap({"m": y}, {"m": np.ones_like(y)}, b=b, seed=5)
    assert "subjects_only" in r.flags
    g = np.random.default_rng(5)
    sd = g.integers(0, s, size=(b, s))
    reps = y[:, 0][sd].mean(axis=1)
    assert r.estimates["m"].ci95 == pytest.approx(tuple(np.percentile(reps, [2.5, 97.5])), abs=1e-12)


def test_constant_data_gives_a_point_ci_not_nan():
    y = np.full((5, 3), 0.25)
    r = stats.crossed_bootstrap({"m": y}, {"m": np.ones_like(y)}, b=100)
    assert r.estimates["m"].ci95 == pytest.approx((0.25, 0.25))


def test_nan_cell_value_never_surfaces_as_nan():
    # §3.5: "Degenerate cases return the point estimate with a flag, never NaN."
    y = np.full((5, 3), 0.5)
    y[2, 1] = np.nan
    r = stats.crossed_bootstrap({"m": y}, {"m": np.ones_like(y)}, b=100)
    e = r.estimates["m"]
    assert e.value is None or math.isfinite(e.value)
    assert e.ci95 is None or all(math.isfinite(x) for x in e.ci95)


def test_inf_cell_value_never_surfaces_as_non_finite():
    y = np.full((5, 3), 0.5)
    y[0, 0] = np.inf
    r = stats.crossed_bootstrap({"m": y}, {"m": np.ones_like(y)}, b=100)
    e = r.estimates["m"]
    assert e.value is None or math.isfinite(e.value)


def test_diff_with_a_method_without_data_is_flagged_not_nan():
    y = np.random.default_rng(3).random((5, 3))
    r = stats.crossed_bootstrap({"a": y, "c": np.zeros_like(y)}, {"a": np.ones_like(y), "c": np.zeros_like(y)},
                                pairs=[("a", "c")], b=100)
    d = r.diffs[("a", "c")]
    assert d.value is None and d.ci95 is None and "no_data" in d.flags
    assert r.estimates["c"].value is None and "no_data" in r.estimates["c"].flags


def test_mismatched_method_arrays_are_refused():
    with pytest.raises(ValueError):
        stats.crossed_bootstrap({"a": np.ones((3, 2)), "b": np.ones((3, 3))},
                                {"a": np.ones((3, 2)), "b": np.ones((3, 3))})
    with pytest.raises(ValueError):
        stats.crossed_bootstrap({}, {})


def test_cell_arrays_sum_over_seeds_and_drop_incomplete_cells_for_every_method():
    cells = {
        ("S01", "p1", "a"): (2.0, 2.0), ("S01", "p1", "b"): (1.0, 2.0),
        ("S01", "p2", "a"): (1.0, 2.0),  # b missing
        ("S02", "p2", "a"): (0.0, 2.0), ("S02", "p2", "b"): (2.0, 2.0),
        ("S09", "p1", "a"): (5.0, 5.0), ("S09", "p1", "b"): (5.0, 5.0),  # unknown subject: ignored
    }
    num, den, n = stats.cell_arrays(cells, ["a", "b"], ["S01", "S02"], ["p1", "p2"])
    assert n == 2
    np.testing.assert_array_equal(num["a"], [[2.0, 0.0], [0.0, 0.0]])
    np.testing.assert_array_equal(den["a"], [[2.0, 0.0], [0.0, 2.0]])
    np.testing.assert_array_equal(num["b"], [[1.0, 0.0], [0.0, 2.0]])


def test_estimate_as_dict_rounds_and_has_no_nan():
    e = stats.Estimate(0.123456789, (0.1, 0.15555555), ("few_subjects",))
    d = e.as_dict()
    assert d == {"value": 0.1235, "ci95": [0.1, 0.1556], "flags": ["few_subjects"]}


# ------------------------------------------------------------------ coverage (statistical regression)
def _bernoulli_dataset(rng, s=10, p=8, seeds=2, mu=0.0, su=1.0, sv=0.7):
    a = rng.normal(0, su, (s, 1))
    v = rng.normal(0, sv, (1, p))
    prob = 1 / (1 + np.exp(-(mu + a + v)))
    return rng.binomial(seeds, prob).astype(float), np.full((s, p), float(seeds))


def test_coverage_on_binary_pass_rates():
    """The headline metric is a pass rate (binary per image, summed over seeds). The true value for
    a crossed design is the population mean pass probability; here we use the expected pass rate
    of the generating model (estimated by a very large simulation)."""
    big = np.random.default_rng(0)
    a = big.normal(0, 1.0, 400_000)
    v = big.normal(0, 0.7, 400_000)
    truth = float(np.mean(1 / (1 + np.exp(-(a + v)))))
    rng = np.random.default_rng(77)
    hits = 0
    n = 200
    for k in range(n):
        num, den = _bernoulli_dataset(rng)
        ci = stats.crossed_bootstrap({"m": num}, {"m": den}, b=600, seed=k).estimates["m"].ci95
        hits += ci[0] <= truth <= ci[1]
    cov = hits / n
    assert 0.85 <= cov <= 0.995, cov


def test_coverage_of_the_paired_difference():
    """Paired difference with a true effect of 0.3 and a shared, large subject effect: the paired
    CI covers the truth at about the nominal rate."""
    rng = np.random.default_rng(78)
    hits = 0
    n = 200
    for k in range(n):
        su = rng.normal(0, 1.0, (10, 1))
        pv = rng.normal(0, 0.5, (1, 8))
        # method effect varies by subject and prompt (random slopes) around 0.3
        eff = 0.3 + rng.normal(0, 0.2, (10, 1)) + rng.normal(0, 0.2, (1, 8))
        base = su + pv + rng.normal(0, 0.5, (10, 8))
        a = base + eff + rng.normal(0, 0.3, (10, 8))
        c = base + rng.normal(0, 0.3, (10, 8))
        r = stats.crossed_bootstrap({"a": a, "c": c}, {"a": np.ones((10, 8)), "c": np.ones((10, 8))},
                                    pairs=[("a", "c")], b=600, seed=k)
        lo, hi = r.diffs[("a", "c")].ci95
        hits += lo <= 0.3 <= hi
    cov = hits / n
    assert 0.85 <= cov <= 0.995, cov


def test_cluster_bootstrap_is_wider_than_image_bootstrap_when_subjects_differ():
    rng = np.random.default_rng(79)
    y = rng.normal(0, 1.0, (10, 1)) + rng.normal(0, 0.1, (10, 8))
    r = stats.crossed_bootstrap({"m": y}, {"m": np.ones_like(y)})
    flat = y.reshape(-1)
    g = np.random.default_rng(1)
    img = [flat[g.integers(0, flat.size, flat.size)].mean() for _ in range(2000)]
    w_img = np.subtract(*np.percentile(img, [97.5, 2.5]))
    lo, hi = r.estimates["m"].ci95
    assert hi - lo > 2.0 * w_img
