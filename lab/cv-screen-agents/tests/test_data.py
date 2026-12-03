from pathlib import Path

import pytest

from cv_screen.data import labels_exist, load_cvs, load_formats, load_job, load_labels, scrub_pii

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


def test_private_labels_are_merged_from_ignored_folder(tmp_path):  # C-1
    (tmp_path / "data/labels").mkdir(parents=True)
    (tmp_path / "data/private/labels").mkdir(parents=True)
    (tmp_path / "data/labels/j.csv").write_text("cv_id,rater,score\npub1,me,4\n")
    (tmp_path / "data/private/labels/j.csv").write_text("cv_id,rater,score\nfriend1,me,2\n")
    assert load_labels(tmp_path, "j") == {"pub1": 4.0, "friend1": 2.0}


def test_labels_exist_counts_private_only_file(tmp_path):  # C-1
    (tmp_path / "data/private/labels").mkdir(parents=True)
    (tmp_path / "data/private/labels/j.csv").write_text("cv_id,rater,score\nfriend1,me,2\n")
    assert labels_exist(tmp_path, "j")
    assert load_labels(tmp_path, "j") == {"friend1": 2.0}


def test_private_cvs_are_scrubbed_on_load(tmp_path):  # I-5
    (tmp_path / "data/private/cvs").mkdir(parents=True)
    (tmp_path / "data/private/cvs/f1.txt").write_text("Name: Budi Santoso\nani@mail.com\nlinkedin.com/in/budi-s\n")
    text = load_cvs(tmp_path, "private")[0].text
    assert "Budi" not in text and "ani@mail.com" not in text and "linkedin.com/in/budi-s" not in text


def test_scrub_pii_removes_links_and_name_label():  # I-5
    out = scrub_pii("See https://github.com/aniw and linkedin.com/in/ani-wijaya. Name: Ani Wijaya")
    assert "aniw" not in out and "ani-wijaya" not in out and "Ani Wijaya" not in out


def test_scrub_pii_does_not_join_years_across_lines():  # I-5
    text = "Worked 2019\n2020 2021\n"
    assert scrub_pii(text) == text


def test_load_formats_reads_private_csv_and_rejects_unknown(tmp_path):
    assert load_formats(tmp_path) == {}
    path = tmp_path / "data/private/cv_format.csv"
    path.parent.mkdir(parents=True)
    path.write_text("cv_id,format\nani, ATS\nbudi,Creative\n")
    assert load_formats(tmp_path) == {"ani": "ats", "budi": "creative"}
    path.write_text("cv_id,format\nani,canva\n")
    with pytest.raises(ValueError, match="line 2"):
        load_formats(tmp_path)
