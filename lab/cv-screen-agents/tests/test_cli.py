import shutil
from pathlib import Path

import pytest

from cv_screen import cli
from cv_screen.llm import FakeLLM, QuotaExhausted, RoutedFakeLLM

FIXTURES = Path(__file__).parent / "fixtures"
CRITERIA = {"items": [{"id": c, "name": c, "weight": 1, "evidence_hint": "h"} for c in ("python", "sql", "git")]}
OK = {"scores": [{"criterion_id": c, "score": 3, "evidence": [], "reasoning": "r"} for c in ("python", "sql", "git")]}


@pytest.fixture
def root(tmp_path, monkeypatch):
    shutil.copytree(FIXTURES / "data", tmp_path / "data")
    monkeypatch.chdir(tmp_path)
    return tmp_path


def test_eval_then_report_write_scorecard(root, monkeypatch):
    monkeypatch.setattr(cli, "make_llm", lambda: FakeLLM([CRITERIA, OK, OK, OK]))
    assert cli.main(["eval", "--job", "demo"]) == 0
    (day,) = [p for p in (root / "results").iterdir() if p.name != "runs"]
    assert "## demo" in (day / "scorecard.md").read_text()
    (day / "scorecard.md").unlink()
    monkeypatch.setattr(cli, "make_llm", lambda: pytest.fail("report must not build an LLM"))
    assert cli.main(["report"]) == 0
    assert (day / "scorecard.md").is_file() and (day / "stop_reasons.md").is_file()


def test_eval_on_quota_exits_1_and_keeps_traces(root, monkeypatch, capsys):
    monkeypatch.setattr(cli, "make_llm", lambda: FakeLLM([CRITERIA, OK, QuotaExhausted("429")]))
    assert cli.main(["eval", "--job", "demo"]) == 1
    assert "kuota" in capsys.readouterr().err
    assert len(list((root / "results/runs").rglob("*.json"))) == 1


def test_plan_without_labels_exits_1(root, monkeypatch, capsys):
    (root / "data/labels/demo.csv").unlink()
    monkeypatch.setattr(cli, "make_llm", lambda: FakeLLM([CRITERIA]))
    assert cli.main(["plan", "--job", "demo"]) == 1
    assert "label" in capsys.readouterr().err


def test_eval_on_provider_outage_exits_1_without_trace(root, monkeypatch, capsys):  # I-6
    from cv_screen.llm import ProviderUnavailable

    monkeypatch.setattr(cli, "make_llm", lambda: FakeLLM([CRITERIA, ProviderUnavailable("503")]))
    assert cli.main(["eval", "--job", "demo"]) == 1
    assert "jalankan ulang" in capsys.readouterr().err.lower()
    assert not list((root / "results/runs").rglob("*.json"))


def test_plan_with_invalid_model_output_exits_1(root, monkeypatch, capsys):  # I-1
    monkeypatch.setattr(cli, "make_llm", lambda: FakeLLM([{"items": []}]))
    assert cli.main(["plan", "--job", "demo"]) == 1
    assert "--force" in capsys.readouterr().err


PARSED = {"experience": [], "skills": [], "education": [], "links": []}


def cli_route(system, user, schema):
    """Score 1 without quotes always passes the verifier, so the fixture CVs' text does not matter."""
    if schema.__name__ == "PlannerOutput":
        return CRITERIA
    if schema.__name__ == "BaselineOutput":
        return OK
    if schema.__name__ == "CriterionScore":
        return {"criterion_id": user.split("\n")[0].removeprefix("CRITERION "), "score": 1, "evidence": [],
                "reasoning": "r"}
    return {"ParsedCV": PARSED, "JudgeVerdict": {"accept": True}}[schema.__name__]


def test_eval_with_both_scorers_writes_paired_comparison(root, monkeypatch):
    monkeypatch.setattr(cli, "make_llm", lambda: RoutedFakeLLM(cli_route))
    assert cli.main(["eval", "--job", "demo", "--scorer", "baseline", "--scorer", "multi_agent"]) == 0
    text = next(p for p in (root / "results").iterdir() if p.name != "runs").joinpath("scorecard.md").read_text()
    assert "**multi_agent**" in text and "**baseline**" in text
