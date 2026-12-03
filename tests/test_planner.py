import json
import shutil
from pathlib import Path

import pytest

from cv_screen.data import load_job
from cv_screen.llm import FakeLLM
from cv_screen.planner import LabelsMissing, plan_criteria

FIXTURES = Path(__file__).parent / "fixtures"
CRITERIA = {
    "job_id": "ignored",
    "items": [
        {"id": "python", "name": "Python", "weight": 0.5, "evidence_hint": "Python projects"},
        {"id": "sql", "name": "SQL", "weight": 0.3, "evidence_hint": "SQL usage"},
        {"id": "git", "name": "Git", "weight": 0.2, "evidence_hint": "Git usage"},
    ],
}


@pytest.fixture
def root(tmp_path):
    shutil.copytree(FIXTURES / "data", tmp_path / "data")
    return tmp_path


def test_plan_refuses_without_labels(root):
    (root / "data/labels/demo.csv").unlink()
    fake = FakeLLM([CRITERIA])
    with pytest.raises(LabelsMissing):
        plan_criteria(root, load_job(root, "demo"), fake)
    assert fake.calls == []


def test_plan_writes_then_reuses_file(root):
    fake = FakeLLM([CRITERIA])
    first = plan_criteria(root, load_job(root, "demo"), fake)
    assert first.job_id == "demo"
    saved = json.loads((root / "data/criteria/demo.json").read_text())
    assert saved["job_id"] == "demo" and len(saved["items"]) == 3
    second = plan_criteria(root, load_job(root, "demo"), fake)
    assert second == first
    assert len(fake.calls) == 1


def test_plan_force_regenerates(root):
    fake = FakeLLM([CRITERIA, CRITERIA])
    plan_criteria(root, load_job(root, "demo"), fake)
    plan_criteria(root, load_job(root, "demo"), fake, force=True)
    assert len(fake.calls) == 2


def test_plan_normalises_weights_from_the_model(root):
    raw = {"items": [{**c, "weight": 2} for c in CRITERIA["items"]]}
    crit = plan_criteria(root, load_job(root, "demo"), FakeLLM([raw]))
    assert [round(c.weight, 4) for c in crit.items] == [0.3333, 0.3333, 0.3333]
