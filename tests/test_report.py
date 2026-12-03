from cv_screen.models import Final, StopReason, Trace, TraceEvent
from cv_screen.report import scorecard_md, stop_reasons_md


def tr(cv_id, score, reason=StopReason.completed, split="public", scorer="baseline", job="demo", t=2.0, tokens=100):
    return Trace(run_id="r", job_id=job, cv_id=cv_id, split=split, scorer=scorer, model="fake",
                 final=Final(score=score, reason=reason),
                 events=[TraceEvent(t=t, node=scorer, worker=scorer, status="stopped", reason=reason, tokens=tokens)])


HUMAN = {"demo": {"a": 1.0, "b": 3.0, "c": 5.0}}


def test_scorecard_reports_excluded_and_na():
    traces = [tr("a", 3.0), tr("b", 3.0), tr("c", None, StopReason.parse_failed)]
    md = scorecard_md(["demo"], HUMAN, traces)
    assert "dikeluarkan: 1" in md
    assert "ρ = n/a" in md
    assert "gagal: 33%" in md
    assert "## demo" in md and "## gabungan" in md


def test_scorecard_reports_rho_and_topk():
    md = scorecard_md(["demo"], HUMAN, [tr("a", 1.5), tr("b", 2.5), tr("c", 4.0)])
    assert "ρ = 1.00" in md and "top-10: 3/3" in md and "n = 3" in md


def test_scorecard_private_split_has_no_cv_ids():
    human = {"demo": {"friend-ani": 2.0, "friend-budi": 4.0}}
    traces = [tr("friend-ani", 2.0, split="private"), tr("friend-budi", 4.5, split="private")]
    md = scorecard_md(["demo"], human, traces)
    assert "private" in md
    assert "friend-ani" not in md and "friend-budi" not in md


def test_scorecard_compares_against_baseline_only_when_ci_excludes_zero():
    human = {"demo": {f"cv{i}": float(i) for i in range(12)}}
    base = [tr(f"cv{i}", float(i)) for i in range(12)]
    other = [tr(f"cv{i}", float(i), scorer="multi_agent") for i in range(12)]
    md = scorecard_md(["demo"], human, base + other)
    assert "selisih ρ multi_agent − baseline" in md
    assert "tidak berbeda nyata pada n = 12" in md


def test_stop_reasons_counts():
    md = stop_reasons_md([tr("a", 3.0), tr("b", None, StopReason.tool_error), tr("c", None, StopReason.tool_error)])
    assert "| baseline | baseline | tool_error | 2 |" in md
    assert "| baseline | baseline | completed | 1 |" in md


def test_scorecard_counts_labels_without_cv_and_cv_without_label():  # I-2
    human = {"demo": {"a": 1.0, "b": 3.0, "typo": 5.0}}
    md = scorecard_md(["demo"], human, [tr("a", 1.0), tr("b", 3.0), tr("unlabelled", 2.0)])
    assert "label tanpa CV: 1" in md and "CV tanpa label: 1" in md


def test_scorers_compared_on_the_same_cvs():  # I-4
    human = {"demo": {f"cv{i}": float(i) for i in range(6)}}
    base = [tr(f"cv{i}", float(i)) for i in range(6)]
    other = [tr(f"cv{i}", float(i), scorer="multi_agent") for i in range(5)]
    other.append(tr("cv5", None, StopReason.judge_rejected, scorer="multi_agent"))
    md = scorecard_md(["demo"], human, base + other)
    assert "**baseline**: n = 5, dikeluarkan: 1" in md


def test_scorecard_breaks_down_by_cv_format_without_cv_ids():
    human = {"demo": {"f1": 1.0, "f2": 3.0, "f3": 5.0, "f4": 2.0}}
    traces = [tr("f1", 1.0, split="private"), tr("f2", 3.0, split="private"), tr("f3", 5.0, split="private"),
              tr("f4", None, StopReason.parse_failed, split="private")]
    formats = {"f1": "ats", "f2": "ats", "f3": "creative", "f4": "creative"}
    md = scorecard_md(["demo"], human, traces, formats)
    assert "format ats · baseline: n = 2, ρ = 1.00, gagal: 0%" in md
    assert "format creative · baseline: n = 1, ρ = n/a, gagal: 50%" in md
    assert not any(cv in md for cv in formats)


def test_scorecard_without_formats_has_no_breakdown():
    assert "format " not in scorecard_md(["demo"], HUMAN, [tr("a", 1.0), tr("b", 3.0), tr("c", 5.0)])
