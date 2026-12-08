"""The crossed, paired cluster bootstrap (subjects x prompts) and its coverage."""

from __future__ import annotations

import numpy as np
import pytest

from clipcart_bench import stats


def _arrays(values: dict[str, np.ndarray]):
    num = {m: v.astype(float) for m, v in values.items()}
    den = {m: np.ones_like(v, dtype=float) for m, v in values.items()}
    return num, den


def test_bootstrap_is_deterministic():
    rng = np.random.default_rng(0)
    num, den = _arrays({"a": rng.random((6, 8)), "b": rng.random((6, 8))})
    r1 = stats.crossed_bootstrap(num, den, pairs=[("a", "b")])
    r2 = stats.crossed_bootstrap(num, den, pairs=[("a", "b")])
    assert r1 == r2
    assert r1.estimates["a"].ci95 is not None


def test_replicates_draw_whole_subjects_and_whole_prompts():
    seen = {}

    def rec(sd, pd):
        seen["s"], seen["p"] = sd, pd

    num, den = _arrays({"a": np.arange(30).reshape(5, 6)})
    stats.crossed_bootstrap(num, den, b=50, recorder=rec)
    assert seen["s"].shape == (50, 5) and seen["p"].shape == (50, 6)
    assert seen["s"].min() >= 0 and seen["s"].max() < 5 and seen["p"].max() < 6
    # a replicate's estimate equals the mean over the PRODUCT of drawn subjects and prompts
    a = np.arange(30).reshape(5, 6).astype(float)
    s0, p0 = seen["s"][0], seen["p"][0]
    manual = np.mean([a[i, j] for i in s0 for j in p0])
    ws = np.bincount(s0, minlength=5)
    wp = np.bincount(p0, minlength=6)
    assert manual == pytest.approx(ws @ a @ wp / (ws.sum() * wp.sum()))


def test_paired_difference_uses_the_same_replicate():
    rng = np.random.default_rng(1)
    subj = rng.normal(0, 1.0, size=(10, 1))  # large shared subject effect
    a = 0.5 + subj + rng.normal(0, 0.01, size=(10, 8))
    b = a - 0.1  # b is exactly a - 0.1 in every cell
    num, den = _arrays({"a": a, "b": b})
    r = stats.crossed_bootstrap(num, den, pairs=[("a", "b")])
    d = r.diffs[("a", "b")]
    assert d.value == pytest.approx(0.1)
    # paired: the shared subject effect cancels, so the diff CI is a point
    assert d.ci95[0] == pytest.approx(0.1) and d.ci95[1] == pytest.approx(0.1)
    # unpaired, each method's own CI is wide
    lo, hi = r.estimates["a"].ci95
    assert hi - lo > 0.5


def test_ratio_of_sums_matches_the_point_estimate():
    num = {"a": np.array([[1.0, 0.0], [2.0, 1.0], [0.0, 1.0]])}
    den = {"a": np.array([[2.0, 0.0], [2.0, 2.0], [1.0, 1.0]])}
    r = stats.crossed_bootstrap(num, den)
    assert r.estimates["a"].value == pytest.approx(5 / 8)


def _random_effects(rng, s=10, p=8, mu=0.0, su=1.0, sv=1.0, se=1.0):
    return mu + rng.normal(0, su, (s, 1)) + rng.normal(0, sv, (1, p)) + rng.normal(0, se, (s, p))


def _image_level_ci(y, rng, b=2000):
    flat = y.reshape(-1)
    draws = rng.integers(0, flat.size, size=(b, flat.size))
    means = flat[draws].mean(axis=1)
    return np.percentile(means, [2.5, 97.5])


def test_coverage_of_the_crossed_bootstrap_and_undercoverage_of_image_resampling():
    """200 random-effects datasets (10 subjects x 8 prompts, true mean 0). The crossed bootstrap
    covers the truth about 95 % of the time; resampling single images covers far less (its CI
    ignores that images of one subject or one prompt move together). Regression test for the unit."""
    rng = np.random.default_rng(2026)
    hit_crossed = hit_image = 0
    n = 200
    for k in range(n):
        y = _random_effects(rng)
        num, den = _arrays({"m": y})
        ci = stats.crossed_bootstrap(num, den, b=1000, seed=k).estimates["m"].ci95
        hit_crossed += ci[0] <= 0.0 <= ci[1]
        lo, hi = _image_level_ci(y, rng, b=1000)
        hit_image += lo <= 0.0 <= hi
    cov_c, cov_i = hit_crossed / n, hit_image / n
    assert 0.88 <= cov_c <= 0.99, cov_c
    assert cov_i < 0.75, cov_i


def test_small_n_flags_and_never_nan():
    num, den = _arrays({"a": np.ones((2, 8)), "b": np.zeros((2, 8))})
    r = stats.crossed_bootstrap(num, den, pairs=[("a", "b")])
    assert r.estimates["a"].ci95 is None and "too_few_subjects" in r.estimates["a"].flags
    assert r.diffs[("a", "b")].value == pytest.approx(1.0) and r.diffs[("a", "b")].ci95 is None

    num, den = _arrays({"a": np.ones((5, 8))})
    r = stats.crossed_bootstrap(num, den)
    assert "few_subjects" in r.flags and r.estimates["a"].ci95 == (1.0, 1.0)

    num, den = _arrays({"a": np.ones((9, 1))})
    r = stats.crossed_bootstrap(num, den)
    assert "subjects_only" in r.flags and "few_subjects" not in r.flags

    # all-zero denominators: no data, no NaN anywhere
    r = stats.crossed_bootstrap({"a": np.zeros((4, 4))}, {"a": np.zeros((4, 4))})
    assert r.estimates["a"].value is None and r.estimates["a"].ci95 is None and "no_data" in r.estimates["a"].flags


def test_sparse_denominators_flag_unstable_instead_of_nan():
    # one subject carries all the data: many replicates miss it entirely
    num = {"a": np.zeros((6, 4))}
    den = {"a": np.zeros((6, 4))}
    num["a"][0, 0], den["a"][0, 0] = 1.0, 1.0
    r = stats.crossed_bootstrap(num, den)
    e = r.estimates["a"]
    assert e.value == 1.0 and e.ci95 is None and "unstable" in e.flags


def test_cell_arrays_keep_complete_cells_only():
    cells = {
        ("S01", "p1", "a"): (1.0, 1.0), ("S01", "p1", "b"): (0.0, 1.0),
        ("S01", "p2", "a"): (1.0, 1.0),  # b missing: the cell is dropped for BOTH methods
        ("S02", "p1", "a"): (2.0, 2.0), ("S02", "p1", "b"): (1.0, 2.0),
    }
    num, den, n = stats.cell_arrays(cells, ["a", "b"], ["S01", "S02"], ["p1", "p2"])
    assert n == 2
    assert den["a"][0, 1] == 0 and den["b"][0, 1] == 0
    assert num["a"].sum() == 3.0 and den["b"].sum() == 3.0
