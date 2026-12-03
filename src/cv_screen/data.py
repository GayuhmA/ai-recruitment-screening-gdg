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
    return [CV(cv_id=p.stem, split=split, text=p.read_text()) for p in sorted(folder.glob("*.txt"))]


def labels_path(root: Path, job_id: str) -> Path:
    return root / "data/labels" / f"{job_id}.csv"


def labels_exist(root: Path, job_id: str) -> bool:
    return labels_path(root, job_id).is_file()


def load_labels(root: Path, job_id: str) -> dict[str, float]:
    """Mean human score per cv_id across raters."""
    scores: dict[str, list[int]] = defaultdict(list)
    with labels_path(root, job_id).open(newline="") as f:
        for line, row in enumerate(csv.DictReader(f), start=2):
            score = int(row["score"])
            if not 1 <= score <= 5:
                raise ValueError(f"{job_id}.csv line {line}: score {score} outside 1-5")
            scores[row["cv_id"]].append(score)
    return {cv_id: sum(s) / len(s) for cv_id, s in scores.items()}


_EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
# Not mid-number, and never starting on a year range like "2018-2019".
_PHONE = re.compile(r"(?<!\d)(?!(?:19|20)\d\d\s*[-–]\s*(?:19|20)\d\d)\+?\d[\d\s().-]{7,}\d")
# Only the explicit phrase: "I am <Word>" is too often "I am Junior ..." to scrub safely.
_NAME = re.compile(r"\b((?i:my name is))\s+[A-Z][a-z]+(\s+[A-Z][a-z]+)?")


def scrub_pii(text: str) -> str:
    text = _EMAIL.sub("[email]", text)
    # Phones carry 9+ digits; a year range like "2019 - 2023" carries 8 and must survive.
    text = _PHONE.sub(lambda m: "[phone]" if sum(c.isdigit() for c in m.group()) >= 9 else m.group(), text)
    return _NAME.sub(lambda m: f"{m.group(1)} [name]", text)
