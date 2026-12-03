from cv_screen.djinni import format_job, format_profile, is_junior_job, is_relevant, split_counts

ROW = {
    "Position": "Junior Python Developer",
    "Moreinfo": "My name is Mykhailo. Built a FastAPI app.",
    "Looking For": "Backend internship",
    "Highlights": "Won a hackathon",
    "Primary Keyword": "Python",
    "English Level": "upper",
    "Experience Years": 0.5,
    "CV": "Skills: Python, SQL, Docker. Contact: mk@example.com",
    "id": "abcd1234-0000",
}


def test_format_profile_has_sections_and_is_scrubbed():
    text = format_profile(ROW)
    assert text.startswith("Position: Junior Python Developer\n")
    for heading in ("Highlights:", "About:", "Looking for:", "CV:", "Experience years: 0.5", "Primary keyword: Python"):
        assert heading in text
    assert "Mykhailo" not in text and "mk@example.com" not in text


def test_format_profile_skips_empty_fields():
    text = format_profile({**ROW, "Highlights": None, "Looking For": ""})
    assert "Highlights:" not in text and "Looking for:" not in text


def test_split_counts_70_30():
    assert split_counts(50) == (35, 15)
    assert split_counts(5) == (4, 1)


def test_is_relevant_needs_keyword_and_at_most_two_years():
    assert is_relevant(ROW)
    assert not is_relevant({**ROW, "Experience Years": 3})
    assert not is_relevant({**ROW, "Primary Keyword": "Design"})
    assert not is_relevant({**ROW, "Experience Years": None})


def test_is_junior_job():
    assert is_junior_job({"Primary Keyword": "Python", "Exp Years": "no_exp"}, "Python")
    assert is_junior_job({"Primary Keyword": "Python", "Exp Years": "1y"}, "Python")
    assert not is_junior_job({"Primary Keyword": "Python", "Exp Years": "3y"}, "Python")
    assert not is_junior_job({"Primary Keyword": "Java", "Exp Years": "1y"}, "Python")


def test_format_job_heading_then_description():
    job = format_job({"Position": "Trainee Python Developer", "Long Description": "We build APIs.", "Exp Years": "no_exp"})
    assert job.splitlines()[0] == "# Trainee Python Developer"
    assert "We build APIs." in job and "Experience required: no_exp" in job


def test_sample_fills_quotas_deterministically_without_duplicates(monkeypatch):
    import random

    from cv_screen import djinni

    rows = [{"id": f"id{i:04d}", "Primary Keyword": "Python" if i % 10 == 0 else "Design", "Experience Years": 1}
            for i in range(1000)]
    monkeypatch.setattr(djinni, "_page", lambda ds, off: {"num_rows_total": 1000,
                                                         "rows": [{"row": r} for r in rows[off:off + 100]]})
    wants = [(djinni.is_relevant, 7), (lambda r: not djinni.is_relevant(r), 3)]
    a = djinni._sample("x", wants, random.Random(0))
    b = djinni._sample("x", wants, random.Random(0))
    assert [len(g) for g in a] == [7, 3]
    assert all(djinni.is_relevant(r) for r in a[0]) and not any(djinni.is_relevant(r) for r in a[1])
    ids = [r["id"] for g in a for r in g]
    assert len(ids) == len(set(ids))
    assert a == b


def test_sample_takes_at_most_one_row_per_group_per_page(monkeypatch):
    import random

    from cv_screen import djinni

    rows = [{"id": f"{i:05d}", "Primary Keyword": "Python", "Experience Years": 1} for i in range(10000)]
    monkeypatch.setattr(djinni, "_page", lambda ds, off: {"num_rows_total": 10000,
                                                         "rows": [{"row": r} for r in rows[off:off + 100]]})
    (picked,) = djinni._sample("x", [(djinni.is_relevant, 10)], random.Random(1))
    pages = [int(r["id"]) // 100 for r in picked]
    assert len(picked) == 10
    assert len(set(pages)) >= 9  # random page offsets may overlap a boundary once
