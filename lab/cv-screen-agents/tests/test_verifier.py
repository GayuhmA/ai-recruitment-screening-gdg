from cv_screen.models import CriterionScore
from cv_screen.verifier import check, normalize

CV = "Built a REST API\nwith  FastAPI and PostgreSQL.\nUsed Angular’s router."


def s(score, *quotes):
    return CriterionScore(criterion_id="c", score=score, evidence=list(quotes), reasoning="r")


def test_normalize_collapses_whitespace_and_nfkc():
    assert normalize("  a\n\t b  ") == "a b"
    assert normalize("ﬁle") == "file"


def test_quote_matching_ignores_whitespace_only():
    assert check(s(4, "REST API with FastAPI"), CV) is None
    assert check(s(4, "rest api"), CV) is not None  # case change = not a copy


def test_missing_quote_is_named_in_feedback():
    assert check(s(4, "FastAPI", "Django REST"), CV) == 'quotes not found in the CV: ["Django REST"]'


def test_score_two_or_more_needs_evidence_but_one_does_not():
    assert check(s(1), CV) is None
    assert check(s(2), CV) is not None


def test_empty_quote_counts_as_missing():
    assert check(s(3, "  "), CV) is not None


def test_typographic_quotes_match_plain_ones():
    assert check(s(3, "Angular's router"), CV) is None


def test_dashes_and_invisible_characters_do_not_break_a_copy():
    assert check(s(3, "2019-2021"), "Worked 2019–2021 at Acme") is None
    assert check(s(3, "FastAPI"), "Built with Fast\u200bAPI") is None
