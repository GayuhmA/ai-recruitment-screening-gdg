import math
import random


def align(human: dict[str, float], *ai: dict[str, float | None]) -> tuple[list[str], int]:
    """Labelled CV ids scored by every scorer, plus how many labelled CVs were left out."""
    ids = sorted(k for k in human if all(scores.get(k) is not None for scores in ai))
    return ids, len(human) - len(ids)


def _ranks(values: list[float]) -> list[float]:
    order = sorted(range(len(values)), key=values.__getitem__)
    ranks = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        for k in range(i, j + 1):
            ranks[order[k]] = (i + j) / 2 + 1  # ties share their average rank
        i = j + 1
    return ranks


def spearman(human: dict[str, float], ai: dict[str, float], ids: list[str]) -> float:
    """Pearson correlation of ranks; nan when either side is constant. Pure Python: bootstrap calls it 1000s of times."""
    if len(ids) < 2:
        return math.nan
    x, y = _ranks([human[i] for i in ids]), _ranks([ai[i] for i in ids])
    mx, my = sum(x) / len(x), sum(y) / len(y)
    cov = sum((a - mx) * (b - my) for a, b in zip(x, y))
    sx = math.sqrt(sum((a - mx) ** 2 for a in x))
    sy = math.sqrt(sum((b - my) ** 2 for b in y))
    return cov / (sx * sy) if sx and sy else math.nan


def top_k_overlap(human: dict[str, float], ai: dict[str, float], ids: list[str], k: int = 10) -> tuple[int, int]:
    k_eff = min(k, len(ids))

    def top(scores: dict[str, float]) -> set[str]:
        return set(sorted(ids, key=lambda i: (-scores[i], i))[:k_eff])

    return len(top(human) & top(ai)), k_eff


def _ci(values: list[float]) -> tuple[float, float]:
    vals = sorted(v for v in values if not math.isnan(v))
    if not vals:
        return math.nan, math.nan
    return vals[int(0.025 * (len(vals) - 1))], vals[math.ceil(0.975 * (len(vals) - 1))]


def _resamples(ids: list[str], n: int, seed: int) -> list[list[str]]:
    rng = random.Random(seed)
    return [[rng.choice(ids) for _ in ids] for _ in range(n)]


def bootstrap_ci(human, ai, ids: list[str], n: int = 1000, seed: int = 0) -> tuple[float, float]:
    return _ci([spearman(human, ai, s) for s in _resamples(ids, n, seed)])


def paired_bootstrap_diff(human, a, b, ids: list[str], n: int = 1000, seed: int = 0) -> tuple[float, float]:
    """95% CI of rho(a) - rho(b), both computed on the same resampled CVs."""
    return _ci([spearman(human, a, s) - spearman(human, b, s) for s in _resamples(ids, n, seed)])


def cohen_kappa_quadratic(r1: list[int], r2: list[int], k: int = 5) -> float:
    """Quadratic-weighted Cohen's kappa for two raters on a 1..k scale."""
    n = len(r1)
    observed = [[0.0] * k for _ in range(k)]
    for a, b in zip(r1, r2, strict=True):
        observed[a - 1][b - 1] += 1
    row = [sum(observed[i]) for i in range(k)]
    col = [sum(observed[i][j] for i in range(k)) for j in range(k)]
    num = den = 0.0
    for i in range(k):
        for j in range(k):
            w = (i - j) ** 2 / (k - 1) ** 2
            num += w * observed[i][j]
            den += w * row[i] * col[j] / n
    return 1.0 - num / den if den else math.nan


def fmt(x: float) -> str:
    return "n/a" if math.isnan(x) else f"{x:.2f}"
