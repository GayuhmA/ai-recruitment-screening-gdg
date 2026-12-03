from pathlib import Path

from pydantic import BaseModel

from cv_screen.data import labels_exist
from cv_screen.llm import StructuredLLM
from cv_screen.models import Criteria, Criterion, JobDesc

PROMPT = (Path(__file__).parent / "prompts/planner.md").read_text()


class LabelsMissing(Exception):
    pass


class PlannerOutput(BaseModel):
    items: list[Criterion]


def criteria_path(root: Path, job_id: str) -> Path:
    return root / "data/criteria" / f"{job_id}.json"


def plan_criteria(root: Path, job: JobDesc, llm: StructuredLLM, force: bool = False) -> Criteria:
    """Criteria for a job, generated once and committed so every scorer sees the same ones."""
    if not labels_exist(root, job.job_id):
        raise LabelsMissing(f"label data/labels/{job.job_id}.csv before planning (spec §3: labels come first)")
    path = criteria_path(root, job.job_id)
    if path.is_file() and not force:
        return Criteria.model_validate_json(path.read_text())
    items = llm.ask(PROMPT, job.text, PlannerOutput).parsed.items
    total = sum(c.weight for c in items)
    criteria = Criteria(job_id=job.job_id, items=[c.model_copy(update={"weight": c.weight / total}) for c in items])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(criteria.model_dump_json(indent=2))
    return criteria
