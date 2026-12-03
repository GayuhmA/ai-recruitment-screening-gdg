"""Multi-agent scorer (spec §4.1): parser -> one scorer per criterion (parallel) -> verifier -> judge.

One graph per CV. Every worker that ran ends with exactly one "stopped" event, written by the finish node.
"""

import inspect
import operator
from pathlib import Path
from typing import Annotated, TypedDict

from langgraph.errors import GraphRecursionError
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send
from pydantic import BaseModel

from cv_screen import verifier
from cv_screen.baseline import weighted_score
from cv_screen.llm import Budget, LLMCallError, LLMParseError, LLMResult, StructuredLLM
from cv_screen.models import CV, Criteria, CriterionScore, Final, JobDesc, StopReason, Trace, TraceEvent
from cv_screen.verifier import check

_PROMPTS = Path(__file__).parent / "prompts"
PARSER_PROMPT = (_PROMPTS / "parser.md").read_text()
SCORER_PROMPT = (_PROMPTS / "scorer.md").read_text()
JUDGE_PROMPT = (_PROMPTS / "judge.md").read_text()
MAX_RETRIES = 2
RECURSION_LIMIT = 100
# Fingerprint input: prompts plus the code that decides outcomes, so a changed verifier or graph re-scores.
PROMPT = "\n".join([PARSER_PROMPT, SCORER_PROMPT, JUDGE_PROMPT, inspect.getsource(verifier), Path(__file__).read_text()])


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
    attempts: Annotated[dict[str, int], _merge]  # latest scorer attempt per criterion
    evidence_retries: dict[str, int]  # written by the verifier only
    judge_retries: dict[str, int]  # written by the judge only
    retry: list[tuple[str, str]]  # (criterion id, feedback) to re-score next
    details: Annotated[dict[str, str], _merge]  # worker -> detail for its "stopped" event
    last_t: Annotated[dict[str, float], _merge]  # worker -> when it last finished work (its "stopped" time)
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

    def stop(worker: str, reason: StopReason, detail: str | None = None) -> TraceEvent:
        return TraceEvent(t=now(), node=worker.split(":")[0], worker=worker, status="stopped", reason=reason,
                          detail=detail)

    def ask[R: BaseModel](worker: str, system: str, user: str, schema: type[R]) -> LLMResult[R] | TraceEvent:
        """The LLM's answer, or the worker's "stopped" event. Limits are checked before the call (spec §4.2)."""
        if (over := budget.check()) is not None:
            return stop(worker, over)
        try:
            res = llm.ask(system, user, schema)
        except LLMParseError as e:
            return stop(worker, StopReason.parse_failed, str(e)[:500])
        except LLMCallError as e:
            return stop(worker, StopReason.tool_error, str(e)[:500])
        budget.add(res.tokens)
        return res

    def parser(state: _State) -> dict:
        if not cv.text.strip():
            return {"ran": ["parser"], "failures": [stop("parser", StopReason.parse_failed, "empty CV text")]}
        res = ask("parser", PARSER_PROMPT, cv.text, ParsedCV)
        if isinstance(res, TraceEvent):
            return {"ran": ["parser"], "failures": [res]}
        return {"parsed": res.parsed, "tokens": [("parser", res.tokens)], "ran": ["parser"], "last_t": {"parser": now()}}

    def fan_out(state: _State) -> str | list[Send]:
        if state.get("failures"):
            return "finish"
        return [Send("scorer", {"criterion_id": cid, "attempt": 1, "feedback": None, "parsed": state["parsed"]})
                for cid in ids]

    def scorer(arg: dict) -> dict:
        cid, worker = arg["criterion_id"], f"scorer:{arg['criterion_id']}"
        user = _scorer_prompt(job, cv, criteria, cid, arg["attempt"], arg["feedback"], arg["parsed"])
        res = ask(worker, SCORER_PROMPT, user, CriterionScore)
        if isinstance(res, TraceEvent):
            return {"ran": [worker], "failures": [res]}
        if res.parsed.criterion_id != cid:
            return {"ran": [worker], "tokens": [(worker, res.tokens)],
                    "failures": [stop(worker, StopReason.parse_failed, f"scored {res.parsed.criterion_id!r}")]}
        event = TraceEvent(t=now(), node="scorer", worker=worker, status="scored",
                           retry=arg["attempt"] - 1 or None)
        return {"scores": {cid: res.parsed}, "attempts": {cid: arg["attempt"]}, "tokens": [(worker, res.tokens)],
                "ran": [worker], "events": [event], "last_t": {worker: event.t}}

    def send_back(worker: str, reason: StopReason, key: str, state: _State, feedback: list[tuple[str, str]]) -> dict:
        """Count one retry per rejected criterion in state[key]; past MAX_RETRIES the worker stops with `reason`."""
        counts = dict(state.get(key, {}))
        events = []
        for cid, fb in feedback:
            counts[cid] = counts.get(cid, 0) + 1
            events.append(TraceEvent(t=now(), node=worker, worker=worker, status="rejected", target=f"scorer:{cid}",
                                     retry=counts[cid], detail=fb))
        over = [cid for cid, _ in feedback if counts[cid] > MAX_RETRIES]
        failures = [TraceEvent(t=now(), node=worker, worker=worker, status="stopped", reason=reason,
                               detail=f"still rejected after {MAX_RETRIES} retries: {over}")] if over else []
        return {key: counts, "events": events, "failures": failures, "retry": [] if over else feedback}

    def verifier(state: _State) -> dict:
        if state.get("failures"):  # a scorer stopped: nothing complete to verify
            return {}
        feedback = [(cid, fb) for cid in ids if (fb := check(state["scores"][cid], cv.text)) is not None]
        return {**send_back("verifier", StopReason.invalid_evidence, "evidence_retries", state, feedback),
                "ran": ["verifier"], "last_t": {"verifier": now()}}

    def judge(state: _State) -> dict:
        scores = "\n".join(state["scores"][cid].model_dump_json() for cid in ids)
        crit = "\n".join(f"- {c.id}: {c.name} (evidence: {c.evidence_hint})" for c in criteria.items)
        res = ask("judge", JUDGE_PROMPT, f"JOB\n{job.text}\n\nCRITERIA\n{crit}\n\nSCORES\n{scores}", JudgeVerdict)
        if isinstance(res, TraceEvent):
            return {"ran": ["judge"], "failures": [res]}
        v = res.parsed
        unknown = [r.criterion_id for r in v.rejections if r.criterion_id not in ids]
        details = {"judge": f"ignored rejections for unknown criteria: {unknown}"} if unknown else {}
        by_id: dict[str, list[str]] = {}  # one re-score per criterion, even if the judge names it twice
        for r in v.rejections:
            if r.criterion_id in ids:
                by_id.setdefault(r.criterion_id, []).append(r.feedback)
        feedback = [] if v.accept else [(cid, " ".join(fbs)) for cid, fbs in by_id.items()]
        return {**send_back("judge", StopReason.judge_rejected, "judge_retries", state, feedback),
                "tokens": [("judge", res.tokens)], "ran": ["judge"], "details": details, "last_t": {"judge": now()}}

    def then(target: str):
        def route(state: _State) -> str | list[Send]:
            if state.get("failures"):
                return "finish"
            if state.get("retry"):
                return [Send("scorer", {"criterion_id": cid, "attempt": state["attempts"][cid] + 1, "feedback": fb,
                                        "parsed": state["parsed"]}) for cid, fb in state["retry"]]
            return target
        return route

    def finish(state: _State) -> dict:
        failed = {e.worker: e for e in state.get("failures", [])}
        tokens: dict[str, int] = {}
        for worker, n in state.get("tokens", []):
            tokens[worker] = tokens.get(worker, 0) + n
        # Tokens live on the "stopped" events only (worker totals): report.py sums every event's tokens.
        details, last_t = state.get("details", {}), state.get("last_t", {})
        stops = [failed.get(w) or TraceEvent(t=last_t[w], node=w.split(":")[0], worker=w, status="stopped",
                                             reason=StopReason.completed, detail=details.get(w))
                 for w in dict.fromkeys(state.get("ran", []))]
        stops = [e.model_copy(update={"tokens": tokens.get(e.worker)}) for e in stops]
        return {"final_events": stops}

    g = StateGraph(_State)
    for name, fn in [("parser", parser), ("scorer", scorer), ("verifier", verifier), ("judge", judge),
                     ("finish", finish)]:
        g.add_node(name, fn)
    g.add_edge(START, "parser")
    g.add_conditional_edges("parser", fan_out, ["scorer", "finish"])
    g.add_edge("scorer", "verifier")
    g.add_conditional_edges("verifier", then("judge"), ["scorer", "judge", "finish"])
    g.add_conditional_edges("judge", then("finish"), ["scorer", "finish"])
    g.add_edge("finish", END)
    try:
        state = g.compile().invoke({}, {"recursion_limit": recursion_limit})
    except GraphRecursionError:
        # The graph's state is lost here, so the trace holds one event for the graph itself.
        stop = TraceEvent(t=now(), node="graph", worker="graph", status="stopped", reason=StopReason.step_limit,
                          detail=f"recursion_limit={recursion_limit}")
        return Trace(run_id=run_id, job_id=job.job_id, cv_id=cv.cv_id, split=cv.split, scorer="multi_agent",
                     model=llm.model, final=Final(score=None, reason=StopReason.step_limit), events=[stop])

    stops = state["final_events"]
    failures = sorted((e for e in stops if e.reason != StopReason.completed),
                      key=lambda e: (e.t, ids.index(e.worker[7:]) if e.worker.startswith("scorer:") else -1))
    reason = failures[0].reason if failures else StopReason.completed
    found = state.get("scores", {})
    scores = [found[cid] for cid in ids if cid in found]
    score = round(weighted_score(criteria, scores), 2) if reason == StopReason.completed else None
    return Trace(run_id=run_id, job_id=job.job_id, cv_id=cv.cv_id, split=cv.split, scorer="multi_agent",
                 model=llm.model, final=Final(score=score, reason=reason), criteria_scores=scores,
                 events=sorted(state.get("events", []) + stops, key=lambda e: e.t))  # report.py: events[-1].t = run time
