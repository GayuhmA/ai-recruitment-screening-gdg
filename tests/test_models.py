import pytest
from pydantic import ValidationError

from cv_screen.models import Criteria, Criterion, CriterionScore, Final, StopReason, Trace, TraceEvent


def crit(i: int, w: float) -> Criterion:
    return Criterion(id=f"c{i}", name=f"crit {i}", weight=w, evidence_hint="hint")


def trace(final: Final) -> Trace:
    return Trace(
        run_id="r1", job_id="j", cv_id="cv1", split="public", scorer="baseline", model="fake",
        final=final, events=[TraceEvent(t=0.0, node="baseline", worker="baseline", status="stopped",
                                        reason=final.reason)],
    )


def test_stop_reason_has_exactly_eight_values():
    assert {r.value for r in StopReason} == {
        "completed", "judge_rejected", "step_limit", "tool_error",
        "parse_failed", "invalid_evidence", "timeout", "budget_exceeded",
    }


def test_trace_serializes_schema_key():
    dumped = trace(Final(score=3.5, reason=StopReason.completed)).model_dump(mode="json", by_alias=True)
    assert dumped["schema"] == "cv-trace/1"


def test_trace_rejects_score_on_failed_run():
    with pytest.raises(ValidationError):
        trace(Final(score=3.0, reason=StopReason.parse_failed))
    with pytest.raises(ValidationError):
        trace(Final(score=None, reason=StopReason.completed))


def test_criteria_weights_must_sum_to_one():
    with pytest.raises(ValidationError):
        Criteria(job_id="j", items=[crit(1, 0.5), crit(2, 0.3), crit(3, 0.1)])
    Criteria(job_id="j", items=[crit(1, 0.5), crit(2, 0.3), crit(3, 0.2)])
    with pytest.raises(ValidationError):
        Criteria(job_id="j", items=[crit(1, 0.5), crit(2, 0.5)])
    with pytest.raises(ValidationError):
        Criteria(job_id="j", items=[crit(i, 1 / 7) for i in range(7)])


def test_criteria_ids_must_be_unique():
    with pytest.raises(ValidationError):
        Criteria(job_id="j", items=[crit(1, 0.5), crit(1, 0.3), crit(3, 0.2)])


def test_criterion_score_bounds():
    for bad in (0, 6):
        with pytest.raises(ValidationError):
            CriterionScore(criterion_id="c1", score=bad, evidence=[], reasoning="")
