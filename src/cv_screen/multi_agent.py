"""Multi-agent scorer (spec §4.1): parser -> one scorer per criterion (parallel) -> verifier -> judge.

One graph per CV. Every worker that ran ends with exactly one "stopped" event, written by the finish node.
"""

import operator
from pathlib import Path
from typing import Annotated, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Send
from pydantic import BaseModel

from cv_screen.baseline import weighted_score
from cv_screen.llm import Budget, StructuredLLM
from cv_screen.models import CV, Criteria, CriterionScore, Final, JobDesc, StopReason, Trace, TraceEvent
from cv_screen.verifier import check

_PROMPTS = Path(__file__).parent / "prompts"
PARSER_PROMPT = (_PROMPTS / "parser.md").read_text()
SCORER_PROMPT = (_PROMPTS / "scorer.md").read_text()
JUDGE_PROMPT = (_PROMPTS / "judge.md").read_text()
MAX_RETRIES = 2
RECURSION_LIMIT = 100
PROMPT = "\n".join([PARSER_PROMPT, SCORER_PROMPT, JUDGE_PROMPT, f"MAX_RETRIES={MAX_RETRIES}"])


class ParsedCV(BaseModel):
    experience: list[str]
    skills: list[str]
    education: list[str]
    links: list[str]


class Rejection(BaseModel):
    criterion_id: str
    feedback: str


class JudgeVerdict(BaseModel):
    accept: bool
    rejections: list[Rejection] = []


def _merge(a: dict, b: dict) -> dict:
    return {**a, **b}


class _State(TypedDict, total=False):
    parsed: ParsedCV
    scores: Annotated[dict[str, CriterionScore], _merge]
    tokens: Annotated[list[tuple[str, int]], operator.add]  # (worker, tokens) per LLM call
    ran: Annotated[list[str], operator.add]  # workers in the order they first ran
    events: Annotated[list[TraceEvent], operator.add]  # intermediate events
    failures: Annotated[list[TraceEvent], operator.add]  # "stopped" events with a reason other than completed
    final_events: list[TraceEvent]


def _scorer_prompt(job: JobDesc, cv: CV, criteria: Criteria, cid: str, attempt: int, feedback: str | None,
                   parsed: ParsedCV) -> str:
    c = next(c for c in criteria.items if c.id == cid)
    head = [f"CRITERION {cid}", f"ATTEMPT {attempt}"] + ([f"FEEDBACK {feedback}"] if feedback else [])
    return "\n".join(head + ["", f"JOB\n{job.text}", f"CRITERION NAME\n{c.name} (evidence: {c.evidence_hint})",
                             f"PARSED CV\n{parsed.model_dump_json()}", f"CV\n{cv.text}"])


def score_multi_agent(job: JobDesc, cv: CV, criteria: Criteria, llm: StructuredLLM, budget: Budget, run_id: str,
                      recursion_limit: int = RECURSION_LIMIT) -> Trace:
    """Same contract as baseline.score_baseline. QuotaExhausted propagates so the CV is retried later."""
    ids = [c.id for c in criteria.items]

    def now() -> float:
        return round(budget.elapsed(), 3)

    def parser(state: _State) -> dict:
        res = llm.ask(PARSER_PROMPT, cv.text, ParsedCV)
        budget.add(res.tokens)
        return {"parsed": res.parsed, "tokens": [("parser", res.tokens)], "ran": ["parser"]}

    def fan_out(state: _State) -> list[Send]:
        return [Send("scorer", {"criterion_id": cid, "attempt": 1, "feedback": None, "parsed": state["parsed"]})
                for cid in ids]

    def scorer(arg: dict) -> dict:
        cid, worker = arg["criterion_id"], f"scorer:{arg['criterion_id']}"
        user = _scorer_prompt(job, cv, criteria, cid, arg["attempt"], arg["feedback"], arg["parsed"])
        res = llm.ask(SCORER_PROMPT, user, CriterionScore)
        budget.add(res.tokens)
        event = TraceEvent(t=now(), node="scorer", worker=worker, status="scored")
        return {"scores": {cid: res.parsed}, "tokens": [(worker, res.tokens)], "ran": [worker], "events": [event]}

    def verifier(state: _State) -> dict:
        for cid in ids:
            check(state["scores"][cid], cv.text)
        return {"ran": ["verifier"]}

    def judge(state: _State) -> dict:
        scores = "\n".join(state["scores"][cid].model_dump_json() for cid in ids)
        crit = "\n".join(f"- {c.id}: {c.name} (evidence: {c.evidence_hint})" for c in criteria.items)
        res = llm.ask(JUDGE_PROMPT, f"JOB\n{job.text}\n\nCRITERIA\n{crit}\n\nSCORES\n{scores}", JudgeVerdict)
        budget.add(res.tokens)
        return {"tokens": [("judge", res.tokens)], "ran": ["judge"]}

    def finish(state: _State) -> dict:
        failed = {e.worker: e for e in state.get("failures", [])}
        tokens: dict[str, int] = {}
        for worker, n in state.get("tokens", []):
            tokens[worker] = tokens.get(worker, 0) + n
        t = now()
        # Tokens live on the "stopped" events only (worker totals): report.py sums every event's tokens.
        stops = [(failed.get(w) or TraceEvent(t=t, node=w.split(":")[0], worker=w, status="stopped",
                                              reason=StopReason.completed)).model_copy(update={"tokens": tokens.get(w)})
                 for w in dict.fromkeys(state.get("ran", []))]
        return {"final_events": stops}

    g = StateGraph(_State)
    for name, fn in [("parser", parser), ("scorer", scorer), ("verifier", verifier), ("judge", judge),
                     ("finish", finish)]:
        g.add_node(name, fn)
    g.add_edge(START, "parser")
    g.add_conditional_edges("parser", fan_out, ["scorer"])
    g.add_edge("scorer", "verifier")
    g.add_edge("verifier", "judge")
    g.add_edge("judge", "finish")
    g.add_edge("finish", END)
    state = g.compile().invoke({}, {"recursion_limit": recursion_limit})

    stops = state["final_events"]
    failures = sorted((e for e in stops if e.reason != StopReason.completed),
                      key=lambda e: (e.t, ids.index(e.worker[7:]) if e.worker.startswith("scorer:") else -1))
    reason = failures[0].reason if failures else StopReason.completed
    found = state.get("scores", {})
    scores = [found[cid] for cid in ids if cid in found]
    score = round(weighted_score(criteria, scores), 2) if reason == StopReason.completed else None
    return Trace(run_id=run_id, job_id=job.job_id, cv_id=cv.cv_id, split=cv.split, scorer="multi_agent",
                 model=llm.model, final=Final(score=score, reason=reason), criteria_scores=scores,
                 events=state.get("events", []) + stops)
