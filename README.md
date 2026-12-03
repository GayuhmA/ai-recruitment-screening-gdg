# cv-screen-agents

**Question:** does a multi-agent pipeline (planner → workers → judge, built with LangGraph) score CVs better than a single LLM call?

Recruiters screen hundreds of CVs, and AI scores are hard to trust. This repo compares two scorers on the same CVs against human rankings (Spearman ρ, top-10 overlap, paired bootstrap CI). Every worker that stops records *why* it stopped (`completed`, `judge_rejected`, `step_limit`, `tool_error`, `parse_failed`, `invalid_evidence`, `timeout`, `budget_exceeded`) as data, not as a log line.

**Status:** Phase 0 – foundation. Results will appear here once they exist, reported as they are.

## Run the tests

```bash
uv sync
uv run pytest
```

Design: [docs/design.md](docs/design.md) (Indonesian).
