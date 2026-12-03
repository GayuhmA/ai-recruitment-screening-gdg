import itertools

import pytest

from cv_screen.llm import Budget, LLMCallError, QuotaExhausted, RoutedFakeLLM
from cv_screen.models import CV, Criteria, Criterion, JobDesc, StopReason
from cv_screen.multi_agent import MAX_RETRIES, score_multi_agent

JOB = JobDesc(job_id="demo", title="Backend Intern", text="Python, SQL, Git")
CRIT = Criteria(job_id="demo", items=[
    Criterion(id="python", name="Python", weight=0.5, evidence_hint="h"),
    Criterion(id="sql", name="SQL", weight=0.3, evidence_hint="h"),
    Criterion(id="git", name="Git", weight=0.2, evidence_hint="h"),
])
CVX = CV(cv_id="cv1", split="public", text="Python FastAPI, PostgreSQL, Git")
PARSED = {"experience": [], "skills": ["Python"], "education": [], "links": []}
QUOTE = {"python": "Python FastAPI", "sql": "PostgreSQL", "git": "Git"}


def route(scores, judge=lambda n: {"accept": True}):
    """scores: criterion -> int or callable(attempt) -> dict; judge: call number -> verdict."""
    n = {"judge": 0}

    def r(system, user, schema):
        if schema.__name__ == "ParsedCV":
            return PARSED
        if schema.__name__ == "JudgeVerdict":
            n["judge"] += 1
            return judge(n["judge"])
        cid = user.split("\n")[0].removeprefix("CRITERION ")
        attempt = int(user.split("\n")[1].removeprefix("ATTEMPT "))
        v = scores[cid]
        return v(attempt) if callable(v) else {"criterion_id": cid, "score": v, "evidence": [QUOTE[cid]],
                                               "reasoning": "r"}
    return r


def run(llm, cv=CVX, budget=None, **kw):
    return score_multi_agent(JOB, cv, CRIT, llm, budget or Budget(10**6, 600), "run1", **kw)


def stopped(t):
    return {e.worker: e.reason for e in t.events if e.status == "stopped"}


def test_completed_uses_weighted_score_and_one_stop_per_worker():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5})))
    assert (t.final.score, t.final.reason, t.scorer) == (3.9, StopReason.completed, "multi_agent")
    assert stopped(t) == {w: StopReason.completed for w in
                          ["parser", "scorer:python", "scorer:sql", "scorer:git", "verifier", "judge"]}
    assert [e.status for e in t.events].count("stopped") == 6
    assert [s.criterion_id for s in t.criteria_scores] == ["python", "sql", "git"]
    assert all(e.t >= 0 for e in t.events)


def test_event_tokens_sum_to_the_calls_made():
    llm = RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}), tokens=100)
    t = run(llm)
    assert sum(e.tokens or 0 for e in t.events) == 100 * len(llm.calls)  # report.py sums every event's tokens


def bad_quote_then(score_on, good=4):
    return lambda a: {"criterion_id": "sql", "score": good, "reasoning": "r",
                      "evidence": ["PostgreSQL"] if a >= score_on else ["MySQL"]}


def test_verifier_retry_recovers():
    llm = RoutedFakeLLM(route({"python": 4, "sql": bad_quote_then(2), "git": 5}))
    t = run(llm)
    assert t.final.reason == StopReason.completed and t.final.score == 4.2
    sql_users = [u for _, u in llm.calls if u.startswith("CRITERION sql")]
    assert [u.split("\n")[1] for u in sql_users] == ["ATTEMPT 1", "ATTEMPT 2"]  # retry is a fresh prompt
    assert "MySQL" in sql_users[1]  # feedback names the bad quote


def test_invalid_evidence_after_max_retries():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": bad_quote_then(99), "git": 5})))
    assert (t.final.score, t.final.reason) == (None, StopReason.invalid_evidence)
    assert stopped(t)["verifier"] == StopReason.invalid_evidence
    assert sum(1 for e in t.events if e.worker == "scorer:sql" and e.status == "scored") == 1 + MAX_RETRIES


def reject_git(until):
    return lambda n: ({"accept": False, "rejections": [{"criterion_id": "git", "feedback": "f"}]}
                      if n <= until else {"accept": True})


def test_judge_reject_then_accept():
    llm = RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, reject_git(1)))
    t = run(llm)
    assert t.final.reason == StopReason.completed
    git = [u for _, u in llm.calls if u.startswith("CRITERION git")]
    assert len(git) == 2 and "FEEDBACK f" in git[1]  # rejected criterion re-scored with the judge's feedback


def test_judge_rejected_after_max_retries():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, reject_git(99))))
    assert (t.final.reason, stopped(t)["judge"]) == (StopReason.judge_rejected, StopReason.judge_rejected)


def test_judge_rejection_with_unknown_id_counts_as_accept():
    def unknown(n):
        return {"accept": False, "rejections": [{"criterion_id": "docker", "feedback": "f"}]}
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, unknown)))
    assert t.final.reason == StopReason.completed
    assert "docker" in next(e.detail for e in t.events if e.worker == "judge" and e.status == "stopped")


def test_step_limit_from_recursion_limit():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, reject_git(99))), recursion_limit=4)
    assert (t.final.score, t.final.reason) == (None, StopReason.step_limit)
    assert stopped(t) == {"graph": StopReason.step_limit}


def test_empty_cv_is_parse_failed_without_llm_call():
    llm = RoutedFakeLLM(route({}))
    t = run(llm, cv=CV(cv_id="e", split="public", text="  \n"))
    assert (t.final.reason, llm.calls) == (StopReason.parse_failed, [])
    assert stopped(t) == {"parser": StopReason.parse_failed}


def test_parser_invalid_output_is_parse_failed():
    t = run(RoutedFakeLLM(lambda s, u, schema: {"nope": 1}))
    assert stopped(t) == {"parser": StopReason.parse_failed}


def test_scorer_wrong_criterion_id_is_parse_failed():
    def wrong(a):
        return {"criterion_id": "docker", "score": 3, "evidence": ["Git"], "reasoning": "r"}
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": wrong})))
    assert (t.final.reason, stopped(t)["scorer:git"]) == (StopReason.parse_failed, StopReason.parse_failed)


def test_provider_error_is_tool_error():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": lambda a: LLMCallError("500")})))
    assert t.final.reason == StopReason.tool_error and t.final.score is None


def test_budget_exceeded_checked_before_call():
    llm = RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}), tokens=500)
    t = run(llm, budget=Budget(400, 600))
    assert t.final.reason == StopReason.budget_exceeded
    assert len(llm.calls) == 1  # parser ran, every later call was refused


def test_timeout_checked_before_call():
    ticks = itertools.chain([0, 0], itertools.repeat(1000))  # start + parser's check, then far past 60 s
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5})),
            budget=Budget(10**6, 60, clock=lambda: next(ticks)))
    assert t.final.reason == StopReason.timeout


def test_quota_in_parallel_branch_propagates_without_trace():
    with pytest.raises(QuotaExhausted):
        run(RoutedFakeLLM(route({"python": 4, "sql": lambda a: QuotaExhausted("429"), "git": 5})))


def test_first_failure_by_time_sets_final_reason():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": bad_quote_then(99), "git": lambda a: LLMCallError("500")})))
    first = min((e for e in t.events if e.status == "stopped" and e.reason != StopReason.completed),
                key=lambda e: e.t)
    assert t.final.reason == first.reason


def test_stopped_events_carry_each_workers_own_time_and_events_are_ordered():
    ticks = itertools.count()
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5})), budget=Budget(10**6, 10**6, clock=lambda: next(ticks)))
    ts = [e.t for e in t.events]
    assert ts == sorted(ts)
    parser_stop = next(e for e in t.events if e.worker == "parser" and e.status == "stopped")
    assert parser_stop.t < min(e.t for e in t.events if e.status == "scored")


def test_duplicate_rejections_for_one_criterion_count_once():
    def twice(n):
        return {"accept": False, "rejections": [{"criterion_id": "git", "feedback": "too high"},
                                                {"criterion_id": "git", "feedback": "wrong evidence"}]}
    llm = RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, twice))
    t = run(llm)
    assert t.final.reason == StopReason.judge_rejected
    assert sum(1 for _, u in llm.calls if "\nSCORES\n" in u) == 1 + MAX_RETRIES
    git = [u.split("\n")[1] for _, u in llm.calls if u.startswith("CRITERION git")]
    assert len(git) == len(set(git))  # never two re-scores with the same ATTEMPT


def test_earlier_failure_wins_over_a_later_one_in_criteria_order():
    clock = {"t": 0.0}  # each failing branch moves the clock, so git's failure is earlier whatever the run order

    def late_error(a):
        clock["t"] = 10.0
        return LLMCallError("500")

    def early_wrong_id(a):
        clock["t"] = 5.0
        return {"criterion_id": "docker", "score": 3, "evidence": ["Git"], "reasoning": "r"}
    t = run(RoutedFakeLLM(route({"python": late_error, "sql": 3, "git": early_wrong_id})),
            budget=Budget(10**6, 600, clock=lambda: clock["t"]))
    assert t.final.reason == StopReason.parse_failed  # git failed first in time, though python comes first


def test_simultaneous_failures_tie_break_by_criteria_order():
    def wrong(a):
        return {"criterion_id": "docker", "score": 3, "evidence": ["Git"], "reasoning": "r"}
    t = run(RoutedFakeLLM(route({"python": 4, "sql": lambda a: LLMCallError("500"), "git": wrong})),
            budget=Budget(10**6, 600, clock=lambda: 0.0))
    assert t.final.reason == StopReason.tool_error  # sql before git when t is equal
