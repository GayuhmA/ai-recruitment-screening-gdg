import csv
import re
from collections import defaultdict
from pathlib import Path

from cv_screen.models import CV, JobDesc, Split

CV_DIRS: dict[str, str] = {
    "public": "data/cvs/public",
    "synthetic": "data/cvs/synthetic",
    "private": "data/private/cvs",
}


def load_job(root: Path, job_id: str) -> JobDesc:
    text = (root / "data/jobs" / f"{job_id}.md").read_text()
    title = text.splitlines()[0].removeprefix("# ").strip()
    return JobDesc(job_id=job_id, title=title, text=text)


def load_cvs(root: Path, split: Split) -> list[CV]:
    folder = root / CV_DIRS[split]
    if not folder.is_dir():
        return []
    # Friends' CVs go to the LLM provider: scrub them here too, whatever tool produced the .txt.
    clean = scrub_pii if split == "private" else str
    return [CV(cv_id=p.stem, split=split, text=clean(p.read_text())) for p in sorted(folder.glob("*.txt"))]


def labels_paths(root: Path, job_id: str) -> list[Path]:
    """Public labels are committed; labels of friends' CVs live under the git-ignored data/private/."""
    paths = [root / "data/labels" / f"{job_id}.csv", root / "data/private/labels" / f"{job_id}.csv"]
    return [p for p in paths if p.is_file()]


CV_FORMATS = ("tailored", "ats", "creative")


def load_formats(root: Path) -> dict[str, str]:
    """cv_id -> layout of the original PDF, from the git-ignored data/private/cv_format.csv (cv_id,format).

    Metadata for the report only: never sent to the LLM, so the scorer judges content, not the label.
    """
    path = root / "data/private/cv_format.csv"
    if not path.is_file():
        return {}
    formats = {}
    with path.open(newline="") as f:
        for line, row in enumerate(csv.DictReader(f), start=2):
            kind = row["format"].strip().lower()
            if kind not in CV_FORMATS:
                raise ValueError(f"{path.name} line {line}: format {kind!r} not one of {', '.join(CV_FORMATS)}")
            formats[row["cv_id"].strip()] = kind
    return formats


def labels_exist(root: Path, job_id: str) -> bool:
    return bool(labels_paths(root, job_id))


def load_labels(root: Path, job_id: str) -> dict[str, float]:
    """Mean human score per cv_id across raters, public and private label files merged."""
    scores: dict[str, list[int]] = defaultdict(list)
    for path in labels_paths(root, job_id):
        with path.open(newline="") as f:
            for line, row in enumerate(csv.DictReader(f), start=2):
                score = int(row["score"])
                if not 1 <= score <= 5:
                    raise ValueError(f"{path.name} line {line}: score {score} outside 1-5")
                scores[row["cv_id"]].append(score)
    return {cv_id: sum(s) / len(s) for cv_id, s in scores.items()}


_URL = re.compile(r"https?://\S+|\b(?:www\.)?(?:linkedin\.com|github\.com|t\.me|facebook\.com|instagram\.com)/\S+")
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
# Not mid-number, and never starting on a year range like "2018-2019".
_PHONE = re.compile(r"(?<!\d)(?!(?:19|20)\d\d\s*[-–]\s*(?:19|20)\d\d)\+?\d[\d \t().-]{7,}\d")
# Only the explicit phrase: "I am <Word>" is too often "I am Junior ..." to scrub safely.
_NAME = re.compile(r"\b((?i:my name is|name\s*:))\s*[A-Z][a-z]+([ \t]+[A-Z][a-z]+)?")


def scrub_pii(text: str) -> str:
    text = _URL.sub("[link]", text)
    text = _EMAIL.sub("[email]", text)
    # Phones carry 9+ digits; a year range like "2019 - 2023" carries 8 and must survive.
    text = _PHONE.sub(lambda m: "[phone]" if sum(c.isdigit() for c in m.group()) >= 9 else m.group(), text)
    return _NAME.sub(lambda m: f"{m.group(1)} [name]", text)
