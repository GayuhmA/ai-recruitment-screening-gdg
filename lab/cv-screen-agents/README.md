# cv-screen-agents

**Question:** does a multi-agent pipeline (planner → workers → judge, built with LangGraph) score CVs better than a single LLM call?

Recruiters screen hundreds of CVs, and AI scores are hard to trust. This lab sits next to the AI CV Screen app in this repo (`apps/`) and compares two scorers on the same CVs against human rankings (Spearman ρ, top-10 overlap, paired bootstrap CI). Every worker that stops records *why* it stopped (`completed`, `judge_rejected`, `step_limit`, `tool_error`, `parse_failed`, `invalid_evidence`, `timeout`, `budget_exceeded`) as data, not as a log line.

**Status:** Phase 2 – baseline scorecard done for 2 jobs; multi-agent scorer built and tested, real run pending. Results are reported as they are.

## Run the tests

Every command runs from this folder:

```bash
cd lab/cv-screen-agents
uv sync
uv run pytest
```

Design: [docs/design.md](docs/design.md) (Indonesian).

## How it runs

```bash
cp .env.example .env            # set CV_SCREEN_MODEL (google_genai:<free-tier model>) and GOOGLE_API_KEY
uv run python -m cv_screen.djinni cvs --n 50 --seed 0          # sample public CVs (see data/SOURCES.md)
# label every CV for each job BEFORE planning: data/labels/<job_id>.csv (see data/labels/README.md)
uv run screen plan --job ai-engineer-junior                    # criteria, generated once, committed
uv run screen eval --job ai-engineer-junior                    # baseline scores + results/<date>/scorecard.md
uv run screen report                                           # rebuild reports from traces, no LLM
```

- Every LLM response is cached in `.cache/llm/`, so re-running costs no quota.
- If the free-tier quota runs out mid-run, `eval` stops, keeps finished traces and resumes on the next run.
- One JSON trace per (job, CV, scorer) in `results/runs/` (schema `cv-trace/1`, not committed).
- Friends' CVs go in `data/private/cvs/` (git-ignored) and are only ever reported as aggregates.
- Optional: `data/private/cv_format.csv` (`cv_id,format`, format = `tailored`/`ats`/`creative`) adds a per-format
  line (n, ρ, gagal) to the scorecard. It is never sent to the LLM.
