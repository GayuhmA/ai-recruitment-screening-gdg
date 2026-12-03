import argparse
import datetime as dt
import sys
from pathlib import Path

from dotenv import load_dotenv

from cv_screen.data import labels_exist, load_cvs, load_formats, load_job, load_labels
from cv_screen.llm import LLMParseError, RetryLater, make_llm
from cv_screen.planner import LabelsMissing, plan_criteria
from cv_screen.report import scorecard_md, stop_reasons_md
from cv_screen.runner import load_traces, run_eval


def _write_reports(root: Path) -> Path:
    traces = load_traces(root)
    jobs = sorted({t.job_id for t in traces if labels_exist(root, t.job_id)})
    out = root / "results" / dt.date.today().isoformat()
    out.mkdir(parents=True, exist_ok=True)
    (out / "scorecard.md").write_text(scorecard_md(jobs, {j: load_labels(root, j) for j in jobs}, traces,
                                                    load_formats(root)))
    (out / "stop_reasons.md").write_text(stop_reasons_md(traces))
    return out


def main(argv: list[str] | None = None) -> int:
    load_dotenv()
    p = argparse.ArgumentParser(prog="screen")
    sub = p.add_subparsers(dest="cmd", required=True)
    plan = sub.add_parser("plan", help="generate the criteria for a job (labels must exist first)")
    plan.add_argument("--job", action="append", required=True)
    plan.add_argument("--force", action="store_true")
    ev = sub.add_parser("eval", help="score CVs, then write results/<date>/scorecard.md")
    ev.add_argument("--job", action="append", required=True)
    ev.add_argument("--split", action="append", choices=["public", "private", "synthetic"])
    ev.add_argument("--scorer", action="append")
    sub.add_parser("report", help="rebuild the reports from existing traces, no LLM")
    args = p.parse_args(argv)
    root = Path.cwd()

    if args.cmd == "report":
        print(_write_reports(root))
        return 0
    llm = make_llm()
    try:
        for job_id in args.job:
            job = load_job(root, job_id)
            criteria = plan_criteria(root, job, llm, force=getattr(args, "force", False))
            if args.cmd == "plan":
                print(root / "data/criteria" / f"{job_id}.json")
                continue
            cvs = [cv for split in args.split or ["public"] for cv in load_cvs(root, split)]
            run_eval(root, job, cvs, criteria, llm, args.scorer or ["baseline"])
    except LabelsMissing as e:
        print(e, file=sys.stderr)
        return 1
    except RetryLater as e:
        print(f"kuota LLM habis atau provider sedang tidak tersedia ({type(e).__name__}); jejak yang sudah selesai "
              "tersimpan. Jalankan ulang nanti untuk melanjutkan.", file=sys.stderr)
        return 1
    except LLMParseError as e:
        print(f"output Planner tidak valid ({e}); coba lagi: screen plan --job <id> --force", file=sys.stderr)
        return 1
    if args.cmd == "eval":
        print(_write_reports(root))
    return 0


if __name__ == "__main__":
    sys.exit(main())
