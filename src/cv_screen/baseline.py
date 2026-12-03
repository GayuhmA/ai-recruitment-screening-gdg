from pathlib import Path

from pydantic import BaseModel

from cv_screen.llm import Budget, LLMCallError, LLMParseError, StructuredLLM
from cv_screen.models import CV, Criteria, CriterionScore, Final, JobDesc, StopReason, Trace, TraceEvent

PROMPT = (Path(__file__).parent / "prompts/baseline.md").read_text()


class BaselineOutput(BaseModel):
    scores: list[CriterionScore]


def weighted_score(criteria: Criteria, scores: list[CriterionScore]) -> float:
    by_id = {s.criterion_id: s.score for s in scores}
    return sum(c.weight * by_id[c.id] for c in criteria.items)


def _user_prompt(job: JobDesc, cv: CV, criteria: Criteria) -> str:
    crit = "\n".join(f"- {c.id}: {c.name} (evidence: {c.evidence_hint})" for c in criteria.items)
    return f"JOB\n{job.text}\n\nCRITERIA\n{crit}\n\nCV\n{cv.text}"


def score_baseline(job: JobDesc, cv: CV, criteria: Criteria, llm: StructuredLLM, budget: Budget,
                   run_id: str) -> Trace:
    """One LLM call scores every criterion. QuotaExhausted propagates so the CV is retried later."""
    scores: list[CriterionScore] = []
    tokens: int | None = None
    detail: str | None = None
    if not cv.text.strip():
        reason, detail = StopReason.parse_failed, "empty CV text"
    elif (over := budget.check()) is not None:
        reason = over
    else:
        try:
            res = llm.ask(PROMPT, _user_prompt(job, cv, criteria), BaselineOutput)
            budget.add(res.tokens)
            tokens = res.tokens
            got = [s.criterion_id for s in res.parsed.scores]
            if sorted(got) != sorted(c.id for c in criteria.items):
                reason, detail = StopReason.parse_failed, f"criteria returned: {got}"
            else:
                reason, scores = StopReason.completed, res.parsed.scores
        except LLMParseError as e:
            reason, detail = StopReason.parse_failed, str(e)[:500]
        except LLMCallError as e:
            reason, detail = StopReason.tool_error, str(e)[:500]
    score = round(weighted_score(criteria, scores), 2) if reason == StopReason.completed else None
    event = TraceEvent(t=round(budget.elapsed(), 3), node="baseline", worker="baseline", status="stopped",
                       reason=reason, tokens=tokens, detail=detail)
    return Trace(run_id=run_id, job_id=job.job_id, cv_id=cv.cv_id, split=cv.split, scorer="baseline",
                 model=llm.model, final=Final(score=score, reason=reason), criteria_scores=scores, events=[event])
