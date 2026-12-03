import pytest

from cv_screen.baseline import score_baseline
from cv_screen.llm import Budget, FakeLLM, LLMCallError, QuotaExhausted
from cv_screen.models import CV, Criteria, Criterion, JobDesc, StopReason

JOB = JobDesc(job_id="demo", title="Backend Intern", text="Python, SQL, Git")
CVX = CV(cv_id="cv1", split="public", text="Python FastAPI, PostgreSQL, Git")
CRIT = Criteria(job_id="demo", items=[
    Criterion(id="python", name="Python", weight=0.5, evidence_hint="h"),
    Criterion(id="sql", name="SQL", weight=0.3, evidence_hint="h"),
    Criterion(id="git", name="Git", weight=0.2, evidence_hint="h"),
])


def out(**scores):
    return {"scores": [{"criterion_id": k, "score": v, "evidence": ["Python"], "reasoning": "r"}
                       for k, v in scores.items()]}


def run(fake, cv=CVX, budget=None):
    return score_baseline(JOB, cv, CRIT, fake, budget or Budget(10_000, 60), "run1")


def test_completed_weighted_score():
    t = run(FakeLLM([out(python=4, sql=3, git=5)]))
    assert t.final.score == 3.9
    assert t.final.reason == StopReason.completed
    assert t.scorer == "baseline" and t.model == "fake"
    assert [e.status for e in t.events] == ["stopped"]
    assert t.events[-1].reason == StopReason.completed and t.events[-1].tokens == 100
    assert len(t.criteria_scores) == 3


def test_unknown_criterion_is_parse_failed():
    t = run(FakeLLM([out(python=4, sql=3, docker=5)]))
    assert (t.final.score, t.final.reason) == (None, StopReason.parse_failed)


def test_missing_criterion_is_parse_failed():
    t = run(FakeLLM([out(python=4, sql=3)]))
    assert (t.final.score, t.final.reason) == (None, StopReason.parse_failed)


def test_duplicate_criterion_is_parse_failed():
    dup = out(python=4, sql=3, git=5)
    dup["scores"][2]["criterion_id"] = "sql"
    assert run(FakeLLM([dup])).final.reason == StopReason.parse_failed


def test_invalid_model_output_is_parse_failed():
    assert run(FakeLLM([{"scores": "nope"}])).final.reason == StopReason.parse_failed


def test_empty_cv_is_parse_failed_without_llm_call():
    fake = FakeLLM([])
    t = run(fake, cv=CV(cv_id="cv0", split="public", text="  \n "))
    assert t.final.reason == StopReason.parse_failed
    assert fake.calls == []


def test_llm_call_error_is_tool_error():
    t = run(FakeLLM([LLMCallError("500")]))
    assert (t.final.score, t.final.reason) == (None, StopReason.tool_error)
    assert "500" in t.events[-1].detail


def test_budget_exceeded_before_call():
    b = Budget(max_tokens=0, max_seconds=60)
    b.add(1)
    fake = FakeLLM([])
    assert run(fake, budget=b).final.reason == StopReason.budget_exceeded
    assert fake.calls == []


def test_quota_exhausted_propagates():
    with pytest.raises(QuotaExhausted):
        run(FakeLLM([QuotaExhausted("429")]))
