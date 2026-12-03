from pathlib import Path

import pytest

from cv_screen.data import labels_exist, load_cvs, load_job, load_labels, scrub_pii

ROOT = Path(__file__).parent / "fixtures"


def test_load_job_title_from_heading():
    job = load_job(ROOT, "demo")
    assert job.job_id == "demo"
    assert job.title == "Backend Developer Intern"
    assert "REST APIs" in job.text


def test_load_cvs_sorted_and_split_tagged():
    cvs = load_cvs(ROOT, "public")
    assert [c.cv_id for c in cvs] == ["a-design", "b-python", "c-java"]
    assert all(c.split == "public" for c in cvs)
    assert "FastAPI" in cvs[1].text


def test_load_cvs_missing_dir_returns_empty():
    assert load_cvs(ROOT, "synthetic") == []
    assert load_cvs(ROOT, "private") == []


def test_load_labels_averages_two_raters():
    labels = load_labels(ROOT, "demo")
    assert labels == {"b-python": 4.5, "a-design": 1.0, "c-java": 3.0}


def test_load_labels_rejects_out_of_range(tmp_path):
    (tmp_path / "data/labels").mkdir(parents=True)
    (tmp_path / "data/labels/x.csv").write_text("cv_id,rater,score\na,me,3\nb,me,6\n")
    with pytest.raises(ValueError, match="line 3"):
        load_labels(tmp_path, "x")


def test_labels_exist():
    assert labels_exist(ROOT, "demo")
    assert not labels_exist(ROOT, "nope")


def test_scrub_pii_removes_email_phone_and_name():
    text = "My name is Mykhailo and I code Python. Mail: mk.dev@example.com, tel +380 (67) 123-45-67."
    out = scrub_pii(text)
    assert "Mykhailo" not in out
    assert "mk.dev@example.com" not in out
    assert "123-45-67" not in out
    assert "I code Python" in out


def test_scrub_pii_keeps_ordinary_sentences():
    text = "I am experienced in Python. I'm junior developer looking for internship."
    assert scrub_pii(text) == text


def test_scrub_pii_keeps_year_ranges():
    text = "Backend dev 2019 - 2023, intern 2018-2019 (6 months), 2016 – 2018 (24 months)."
    assert scrub_pii(text) == text
