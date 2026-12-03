import inspect
import shutil
from pathlib import Path

import pytest

from cv_screen.data import load_cvs, load_job
from cv_screen.llm import FakeLLM, QuotaExhausted
from cv_screen.models import Criteria, Criterion
from cv_screen.runner import SCORERS, fingerprint, load_traces, run_eval, trace_path

FIXTURES = Path(__file__).parent / "fixtures"
CRIT = Criteria(job_id="demo", items=[
    Criterion(id="python", name="Python", weight=0.5, evidence_hint="h"),
    Criterion(id="sql", name="SQL", weight=0.3, evidence_hint="h"),
    Criterion(id="git", name="Git", weight=0.2, evidence_hint="h"),
])
OK = {"scores": [{"criterion_id": c, "score": 3, "evidence": [], "reasoning": "r"} for c in ("python", "sql", "git")]}


@pytest.fixture
def root(tmp_path):
    shutil.copytree(FIXTURES / "data", tmp_path / "data")
    return tmp_path


def test_run_eval_writes_and_resumes(root):
    job, cvs = load_job(root, "demo"), load_cvs(root, "public")
    first = run_eval(root, job, cvs, CRIT, FakeLLM([OK, OK, OK]), ["baseline"])
    assert len(first) == 3
    for t in first:
        assert trace_path(root, t) == root / "results/runs/public/demo/baseline" / f"{t.cv_id}.json"
        assert trace_path(root, t).is_file()
    resumed_llm = FakeLLM([])
    second = run_eval(root, job, cvs, CRIT, resumed_llm, ["baseline"])
    assert resumed_llm.calls == []
    assert [t.model_dump() for t in second] == [t.model_dump() for t in first]
    assert len(load_traces(root)) == 3


def test_quota_mid_run_leaves_no_trace_for_that_cv(root):
    job, cvs = load_job(root, "demo"), load_cvs(root, "public")
    with pytest.raises(QuotaExhausted):
        run_eval(root, job, cvs, CRIT, FakeLLM([OK, QuotaExhausted("429")]), ["baseline"])
    written = sorted(p.stem for p in (root / "results/runs/public/demo/baseline").glob("*.json"))
    assert written == [cvs[0].cv_id]
    done = run_eval(root, job, cvs, CRIT, FakeLLM([OK, OK]), ["baseline"])
    assert len(done) == 3


def test_unknown_scorer_rejected(root):
    with pytest.raises(ValueError):
        run_eval(root, load_job(root, "demo"), [], CRIT, FakeLLM([]), ["magic"])


def test_changed_model_rescores_old_traces(root):  # I-3
    job, cvs = load_job(root, "demo"), load_cvs(root, "public")
    run_eval(root, job, cvs, CRIT, FakeLLM([OK, OK, OK], model="a"), ["baseline"])
    second = FakeLLM([OK, OK, OK], model="b")
    traces = run_eval(root, job, cvs, CRIT, second, ["baseline"])
    assert len(second.calls) == 3
    assert {t.model for t in traces} == {"b"}


def test_changed_criteria_rescores_old_traces(root):  # I-3
    job, cvs = load_job(root, "demo"), load_cvs(root, "public")
    run_eval(root, job, cvs, CRIT, FakeLLM([OK, OK, OK]), ["baseline"])
    other = CRIT.model_copy(update={"items": [c.model_copy(update={"evidence_hint": "new"}) for c in CRIT.items]})
    second = FakeLLM([OK, OK, OK])
    run_eval(root, job, cvs, other, second, ["baseline"])
    assert len(second.calls) == 3


def test_corrupt_trace_is_rescored(root):  # M-1
    job, cvs = load_job(root, "demo"), load_cvs(root, "public")
    first = run_eval(root, job, cvs[:1], CRIT, FakeLLM([OK]), ["baseline"])
    trace_path(root, first[0]).write_text("{trunc")
    again = FakeLLM([OK])
    run_eval(root, job, cvs[:1], CRIT, again, ["baseline"])
    assert len(again.calls) == 1


def test_multi_agent_registered_with_its_own_fingerprint():
    assert "multi_agent" in SCORERS
    assert fingerprint("m", "multi_agent", CRIT) != fingerprint("m", "baseline", CRIT)


def test_run_eval_defaults_leave_room_for_rate_limited_multi_agent():
    d = inspect.signature(run_eval).parameters
    assert (d["max_tokens"].default, d["max_seconds"].default) == (60_000, 600)


def test_multi_agent_fingerprint_covers_the_verifier_code():
    from cv_screen import multi_agent, verifier
    assert inspect.getsource(verifier) in multi_agent.PROMPT
