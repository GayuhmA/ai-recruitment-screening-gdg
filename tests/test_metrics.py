import math

from cv_screen.metrics import (
    align,
    bootstrap_ci,
    cohen_kappa_quadratic,
    fmt,
    paired_bootstrap_diff,
    spearman,
    top_k_overlap,
)

HUMAN = {f"cv{i:02d}": float(i % 5 + 1) + i / 100 for i in range(20)}
NOISY = {k: v + (0.8 if i % 3 == 0 else -0.5) for i, (k, v) in enumerate(HUMAN.items())}


def test_align_excludes_missing_and_none():
    ids, excluded = align({"a": 1, "b": 2, "c": 3}, {"a": 4.0, "b": None, "d": 3.0})
    assert (ids, excluded) == (["a"], 2)


def test_align_requires_every_scorer():
    ids, excluded = align({"a": 1, "b": 2}, {"a": 1.0, "b": 2.0}, {"a": 3.0, "b": None})
    assert (ids, excluded) == (["a"], 1)


def test_spearman_perfect():
    ids = sorted(HUMAN)
    assert spearman(HUMAN, HUMAN, ids) == 1.0


def test_top_k_overlap_full_and_partial():
    ids = sorted(HUMAN)
    assert top_k_overlap(HUMAN, HUMAN, ids) == (10, 10)
    reversed_ai = {k: -v for k, v in HUMAN.items()}
    assert top_k_overlap(HUMAN, reversed_ai, ids) == (0, 10)


def test_top_k_uses_min_k():
    ids = ["cv00", "cv01", "cv02", "cv03"]
    assert top_k_overlap(HUMAN, HUMAN, ids)[1] == 4


def test_constant_scores_give_nan_and_fmt_na():
    ids = sorted(HUMAN)
    const = {k: 3.0 for k in HUMAN}
    assert math.isnan(spearman(HUMAN, const, ids))
    assert fmt(spearman(HUMAN, const, ids)) == "n/a"
    assert fmt(0.456) == "0.46"


def test_bootstrap_deterministic_with_seed():
    ids = sorted(HUMAN)
    a = bootstrap_ci(HUMAN, NOISY, ids)
    assert a == bootstrap_ci(HUMAN, NOISY, ids)
    assert a[0] <= spearman(HUMAN, NOISY, ids) <= a[1]


def test_paired_diff_zero_for_identical_scorers():
    ids = sorted(HUMAN)
    assert paired_bootstrap_diff(HUMAN, NOISY, NOISY, ids) == (0.0, 0.0)


def test_paired_diff_positive_when_a_is_better():
    ids = sorted(HUMAN)
    lo, _ = paired_bootstrap_diff(HUMAN, HUMAN, NOISY, ids)
    assert lo > 0


def test_kappa_perfect_and_disagreement():
    assert cohen_kappa_quadratic([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]) == 1.0
    assert cohen_kappa_quadratic([1, 2, 3, 4, 5], [5, 4, 3, 2, 1]) < 0


def test_spearman_averages_ties():
    human = {"a": 1.0, "b": 2.0, "c": 2.0, "d": 3.0}
    ai = {"a": 1.0, "b": 2.0, "c": 3.0, "d": 4.0}
    assert round(spearman(human, ai, ["a", "b", "c", "d"]), 4) == 0.9487
