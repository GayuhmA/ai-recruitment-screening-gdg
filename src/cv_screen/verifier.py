"""Deterministic evidence check (spec §4.1): every quote must be copied from the CV, not paraphrased."""

import json
import re
import unicodedata

from cv_screen.models import CriterionScore

# NFKC leaves typographic quotes and dashes alone, and models swap them for plain ones when copying;
# invisible characters (zero-width space, soft hyphen, BOM) are dropped.
_QUOTES = str.maketrans({"‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-", "‐": "-", "‑": "-",
                         "−": "-", "\u200b": None, "\u00ad": None, "\ufeff": None})


def normalize(text: str) -> str:
    """NFKC, plain quotes, whitespace runs to one space. Case is kept: a quote with changed case is not a copy."""
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text).translate(_QUOTES)).strip()


def check(score: CriterionScore, cv_text: str) -> str | None:
    """None when the evidence holds; otherwise feedback for the scorer's retry."""
    if score.score >= 2 and not score.evidence:
        return "a score of 2 or more needs at least one quote copied exactly from the CV"
    cv = normalize(cv_text)
    missing = [q for q in score.evidence if not normalize(q) or normalize(q) not in cv]
    return f"quotes not found in the CV: {json.dumps(missing)}" if missing else None
