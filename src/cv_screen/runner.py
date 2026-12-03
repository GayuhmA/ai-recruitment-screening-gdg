import hashlib
import json
import uuid
from pathlib import Path

from pydantic import ValidationError

from cv_screen import baseline, multi_agent
from cv_screen.llm import Budget, StructuredLLM, write_atomic
from cv_screen.models import CV, Criteria, JobDesc, Trace

SCORERS = {
    "baseline": (baseline.score_baseline, baseline.PROMPT),
    "multi_agent": (multi_agent.score_multi_agent, multi_agent.PROMPT),
}


def fingerprint(model: str, scorer: str, criteria: Criteria) -> str:
    prompt = SCORERS[scorer][1]
    raw = json.dumps([model, scorer, prompt, criteria.model_dump(mode="json")], sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def _reusable(path: Path, config: str) -> Trace | None:
    """An existing trace scored with the same model, prompt and criteria; None if absent, stale or truncated."""
    if not path.is_file():
        return None
    try:
        t = Trace.model_validate_json(path.read_text())
    except ValidationError:
        return None
    return t if t.config == config else None


def trace_path(root: Path, t: Trace) -> Path:
    return root / "results/runs" / t.split / t.job_id / t.scorer / f"{t.cv_id}.json"


def load_traces(root: Path) -> list[Trace]:
    return [Trace.model_validate_json(p.read_text()) for p in sorted((root / "results/runs").glob("*/*/*/*.json"))]


def run_eval(root: Path, job: JobDesc, cvs: list[CV], criteria: Criteria, llm: StructuredLLM, scorers: list[str],
             max_tokens: int = 60_000, max_seconds: float = 600) -> list[Trace]:
    """Score every (scorer, CV) once; matching traces are reused, so an interrupted run resumes.

    A trace from another model, prompt or criteria set is re-scored, so one scorecard never mixes setups.

    QuotaExhausted propagates without writing a trace for that CV; traces already written stay.
    """
    unknown = set(scorers) - set(SCORERS)
    if unknown:
        raise ValueError(f"unknown scorer(s): {sorted(unknown)}; known: {sorted(SCORERS)}")
    traces = []
    for scorer in scorers:
        config = fingerprint(llm.model, scorer, criteria)
        for cv in cvs:
            path = root / "results/runs" / cv.split / job.job_id / scorer / f"{cv.cv_id}.json"
            if (old := _reusable(path, config)) is not None:
                traces.append(old)
                continue
            score = SCORERS[scorer][0]
            t = score(job, cv, criteria, llm, Budget(max_tokens, max_seconds), uuid.uuid4().hex[:12])
            t = t.model_copy(update={"config": config})
            write_atomic(path, t.model_dump_json(by_alias=True, indent=2))
            traces.append(t)
    return traces
