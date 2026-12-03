import uuid
from pathlib import Path

from cv_screen.baseline import score_baseline
from cv_screen.llm import Budget, StructuredLLM
from cv_screen.models import CV, Criteria, JobDesc, Trace

SCORERS = {"baseline": score_baseline}


def trace_path(root: Path, t: Trace) -> Path:
    return root / "results/runs" / t.split / t.job_id / t.scorer / f"{t.cv_id}.json"


def load_traces(root: Path) -> list[Trace]:
    return [Trace.model_validate_json(p.read_text()) for p in sorted((root / "results/runs").glob("*/*/*/*.json"))]


def run_eval(root: Path, job: JobDesc, cvs: list[CV], criteria: Criteria, llm: StructuredLLM, scorers: list[str],
             max_tokens: int = 20_000, max_seconds: float = 120) -> list[Trace]:
    """Score every (scorer, CV) once; existing traces are reused, so an interrupted run resumes.

    QuotaExhausted propagates without writing a trace for that CV; traces already written stay.
    """
    unknown = set(scorers) - set(SCORERS)
    if unknown:
        raise ValueError(f"unknown scorer(s): {sorted(unknown)}; known: {sorted(SCORERS)}")
    traces = []
    for scorer in scorers:
        for cv in cvs:
            path = root / "results/runs" / cv.split / job.job_id / scorer / f"{cv.cv_id}.json"
            if path.is_file():
                traces.append(Trace.model_validate_json(path.read_text()))
                continue
            t = SCORERS[scorer](job, cv, criteria, llm, Budget(max_tokens, max_seconds), uuid.uuid4().hex[:12])
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(t.model_dump_json(by_alias=True, indent=2))
            traces.append(t)
    return traces
