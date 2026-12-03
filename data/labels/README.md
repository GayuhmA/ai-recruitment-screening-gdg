# Labels

One file per job: `data/labels/<job_id>.csv`, for example `ai-engineer-junior.csv`.

**Friends' CVs:** put their labels in `data/private/labels/<job_id>.csv` (same columns, git-ignored), never in `data/labels/`. Both files are merged when scoring.

```csv
cv_id,rater,score
djinni-a7375a90,dimas,4
djinni-fcbe607c,dimas,2
```

- `cv_id` is the CV file name without `.txt` (`ls data/cvs/public`).
- `score` is a whole number 1–5: how well this CV fits this job.
- Score every CV for the job **without looking at any AI score or at `data/criteria/`**. `screen plan` refuses to run until this file exists, so the criteria cannot shape your labels.
- A second rater adds rows with their own `rater` name. The scorecard averages the raters.
