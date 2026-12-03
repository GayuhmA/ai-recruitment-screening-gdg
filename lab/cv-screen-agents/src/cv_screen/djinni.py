"""Seeded sampling from the Djinni Recruitment Dataset via the Hugging Face dataset-server API.

Drushchak & Romanyshyn (2024), "Introducing the Djinni Recruitment Dataset", UNLP @ LREC-COLING 2024.
Usage:
  uv run python -m cv_screen.djinni cvs --n 5 --seed 0
  uv run python -m cv_screen.djinni job --keyword Python --seed 0 --job-id backend-intern
"""

import argparse
import json
import random
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path

from cv_screen.data import scrub_pii

API = "https://datasets-server.huggingface.co/rows"
CVS = "lang-uk/recruitment-dataset-candidate-profiles-english"
JOBS = "lang-uk/recruitment-dataset-job-descriptions-english"
PAGE = 100
MAX_PAGES = 300
# Keyword values seen in the dataset (3 Dec 2026); backend, data and AI roles.
RELEVANT = {"Python", "Node.js", "Java", "JavaScript", "PHP", ".NET", "SQL", "Data Science", "Data Analyst",
            "Data Engineer"}

_FIELDS = [("Highlights", "Highlights"), ("Moreinfo", "About"), ("Looking For", "Looking for"), ("CV", "CV")]


def format_profile(row: dict) -> str:
    parts = [f"Position: {row['Position']}"]
    parts += [f"{label}:\n{row[key].strip()}" for key, label in _FIELDS if row.get(key) and row[key].strip()]
    parts += [f"Experience years: {row['Experience Years']}", f"Primary keyword: {row['Primary Keyword']}"]
    return scrub_pii("\n\n".join(parts) + "\n")


def format_job(row: dict) -> str:
    return f"# {row['Position']}\n\n{row['Long Description'].strip()}\n\nExperience required: {row['Exp Years']}\n"


def split_counts(n: int) -> tuple[int, int]:
    relevant = int(n * 0.7 + 0.5)
    return relevant, n - relevant


def is_relevant(row: dict) -> bool:
    years = row.get("Experience Years")
    return row["Primary Keyword"] in RELEVANT and years is not None and years <= 2


def is_junior_job(row: dict, keyword: str) -> bool:
    return row["Primary Keyword"] == keyword and row["Exp Years"] in ("no_exp", "1y")


def _page(dataset: str, offset: int) -> dict:
    query = urllib.parse.urlencode(
        {"dataset": dataset, "config": "default", "split": "train", "offset": offset, "length": PAGE}
    )
    for attempt in range(5):
        try:
            with urllib.request.urlopen(f"{API}?{query}", timeout=120) as resp:
                return json.load(resp)
        except OSError:
            time.sleep(10 * (attempt + 1))
    raise RuntimeError(f"dataset-server unreachable for {dataset} offset {offset}")


def _sample(dataset: str, wants: list[tuple[Callable[[dict], bool], int]], rng: random.Random) -> list[list[dict]]:
    """Fill each (predicate, count) quota from seeded random pages; deterministic for a given dataset."""
    total = _page(dataset, 0)["num_rows_total"]
    found: list[list[dict]] = [[] for _ in wants]
    seen: set[str] = set()
    for _ in range(MAX_PAGES):
        if all(len(f) >= k for f, (_, k) in zip(found, wants)):
            return found
        rows = [r["row"] for r in _page(dataset, rng.randrange(0, total - PAGE))["rows"]]
        rng.shuffle(rows)
        # The dataset is clustered by keyword: one row per group per page keeps the sample diverse.
        for f, (pred, k) in zip(found, wants):
            row = next((r for r in rows if r["id"] not in seen and pred(r)), None)
            if row is not None and len(f) < k:
                f.append(row)
                seen.add(row["id"])
    raise RuntimeError(f"quota not filled after {MAX_PAGES} pages: {[len(f) for f in found]}")


def sample_cvs(out: Path, n: int, seed: int) -> list[Path]:
    relevant, other = split_counts(n)
    groups = _sample(CVS, [(is_relevant, relevant), (lambda r: not is_relevant(r), other)], random.Random(seed))
    out.mkdir(parents=True, exist_ok=True)
    paths = []
    for row in groups[0] + groups[1]:
        path = out / f"djinni-{row['id'][:8]}.txt"
        path.write_text(format_profile(row))
        paths.append(path)
    return paths


def main() -> None:
    p = argparse.ArgumentParser(prog="cv_screen.djinni")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("cvs")
    c.add_argument("--n", type=int, default=5)
    c.add_argument("--seed", type=int, default=0)
    c.add_argument("--out", type=Path, default=Path("data/cvs/public"))
    j = sub.add_parser("job")
    j.add_argument("--keyword", default="Python")
    j.add_argument("--seed", type=int, default=0)
    j.add_argument("--job-id", required=True)
    args = p.parse_args()
    if args.cmd == "cvs":
        for path in sample_cvs(args.out, args.n, args.seed):
            print(path)
    else:
        row = _sample(JOBS, [(lambda r: is_junior_job(r, args.keyword), 1)], random.Random(args.seed))[0][0]
        path = Path("data/jobs") / f"{args.job_id}.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(format_job(row))
        print(path)


if __name__ == "__main__":
    main()
