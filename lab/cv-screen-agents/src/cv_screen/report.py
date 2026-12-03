import math
from collections import Counter
from statistics import median

from cv_screen.metrics import align, bootstrap_ci, fmt, paired_bootstrap_diff, spearman, top_k_overlap
from cv_screen.models import StopReason, Trace

SPLITS = ("public", "private", "synthetic")


def _key(t: Trace) -> str:
    return f"{t.job_id}/{t.cv_id}"


def _section(title: str, human: dict[str, float], traces: list[Trace], formats: dict[str, str]) -> list[str]:
    """One heading; per split, per scorer, aggregate numbers only (never CV ids)."""
    scored = {_key(t) for t in traces}
    lines = [f"## {title}", "",
             f"label tanpa CV: {len(set(human) - scored)}, CV tanpa label: {len(scored - set(human))}", ""]
    for split in SPLITS:
        in_split = [t for t in traces if t.split == split]
        if not in_split:
            continue
        keys = {_key(t) for t in in_split}
        labelled = {k: v for k, v in human.items() if k in keys}
        scorers = sorted({t.scorer for t in in_split}, key=lambda s: (s != "baseline", s))
        scores = {s: {_key(t): t.final.score for t in in_split if t.scorer == s} for s in scorers}
        lines.append(f"### {split}")
        for s in scorers:
            mine = [t for t in in_split if t.scorer == s]
            # Every scorer on the same CVs (spec §4.2): a scorer that fails on hard CVs cannot pick an easier set.
            ids, excluded = align(labelled, *scores.values())
            rho = spearman(labelled, scores[s], ids)
            lo, hi = bootstrap_ci(labelled, scores[s], ids)
            hit, k = top_k_overlap(labelled, scores[s], ids)
            failed = sum(t.final.reason != StopReason.completed for t in mine) / len(mine)
            secs = median(t.events[-1].t for t in mine)
            toks = median(sum(e.tokens or 0 for e in t.events) for t in mine)
            lines.append(
                f"- **{s}**: n = {len(ids)}, dikeluarkan: {excluded}, ρ = {fmt(rho)} (CI 95% {fmt(lo)} – {fmt(hi)}), "
                f"top-10: {hit}/{k}, {secs:.1f} dtk/CV, {toks:.0f} token/CV, gagal: {failed:.0%}"
            )
        # Per PDF layout (tailored/ats/creative): does a layout lose score to text extraction rather than content?
        cv_of = {_key(t): t.cv_id for t in in_split}
        for kind in sorted({formats[t.cv_id] for t in in_split if t.cv_id in formats}):
            sub = {k: v for k, v in labelled.items() if formats.get(cv_of[k]) == kind}
            for s in scorers:
                ids, _ = align(sub, *scores.values())
                mine = [t for t in in_split if t.scorer == s and formats.get(t.cv_id) == kind]
                if not mine:
                    continue
                failed = sum(t.final.reason != StopReason.completed for t in mine) / len(mine)
                lines.append(f"  - format {kind} · {s}: n = {len(ids)}, ρ = {fmt(spearman(sub, scores[s], ids))}, "
                             f"gagal: {failed:.0%}")
        if "baseline" in scorers:
            for s in scorers[1:]:
                ids, _ = align(labelled, scores["baseline"], scores[s])
                lo, hi = paired_bootstrap_diff(labelled, scores[s], scores["baseline"], ids)
                better = not math.isnan(lo) and (lo > 0 or hi < 0)
                verdict = (("lebih baik" if lo > 0 else "lebih buruk") if better
                           else f"tidak berbeda nyata pada n = {len(ids)}")
                lines.append(f"- selisih ρ {s} − baseline: CI 95% {fmt(lo)} – {fmt(hi)} → {verdict}")
        lines.append("")
    return lines


def scorecard_md(job_ids: list[str], human: dict[str, dict[str, float]], traces: list[Trace],
                 formats: dict[str, str] | None = None) -> str:
    """Per job and pooled. Paired bootstrap 1000x, seed 0; 'better' only when the CI excludes 0."""
    formats = formats or {}
    pooled = {f"{j}/{cv}": v for j in job_ids for cv, v in human.get(j, {}).items()}
    lines = ["# Scorecard", ""]
    for j in job_ids:
        lines += _section(j, {f"{j}/{cv}": v for cv, v in human.get(j, {}).items()},
                          [t for t in traces if t.job_id == j], formats)
    lines += _section("gabungan", pooled, [t for t in traces if t.job_id in job_ids], formats)
    return "\n".join(lines)


def stop_reasons_md(traces: list[Trace]) -> str:
    counts = Counter((t.scorer, e.worker, e.reason.value) for t in traces for e in t.events
                     if e.status == "stopped" and e.reason is not None)
    rows = [f"| {s} | {w} | {r} | {n} |" for (s, w, r), n in sorted(counts.items())]
    return "\n".join(["# Stop reasons", "", "| scorer | worker | reason | count |", "|---|---|---|---|", *rows, ""])
