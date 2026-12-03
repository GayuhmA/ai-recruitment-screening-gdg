# Data sources

## Public CVs: `data/cvs/public/`

- Dataset: Djinni Recruitment Dataset, English candidate profiles: `lang-uk/recruitment-dataset-candidate-profiles-english` on Hugging Face (https://huggingface.co/datasets/lang-uk/recruitment-dataset-candidate-profiles-english)
- License: MIT (dataset page header; checked 3 Dec 2026)
- Origin: Djinni IT job platform (djinni.co), posts 2020–2023, anonymised by the dataset authors
- Sampled with `uv run python -m cv_screen.djinni cvs --n <n> --seed 0` on 3 Dec 2026: about 70% relevant profiles (backend, data and AI keywords, at most 2 years of experience) and 30% others, so the human scores spread out
- Each profile passes `scrub_pii` (email, phone, "my name is X") before it is written

## Job descriptions: `data/jobs/`

- Dataset: `lang-uk/recruitment-dataset-job-descriptions-english` (MIT), postings with `Exp Years` `no_exp` or `1y`
- `ai-engineer-junior.md`: `uv run python -m cv_screen.djinni job --keyword Python --seed 0 --job-id ai-engineer-junior`
- `frontend-junior.md`: `uv run python -m cv_screen.djinni job --keyword JavaScript --seed 0 --job-id frontend-junior`

## Citation

Drushchak, N. & Romanyshyn, M. (2024). *Introducing the Djinni Recruitment Dataset: A Corpus of Anonymized CVs and Job Postings.* UNLP @ LREC-COLING 2024, pp. 8–13. https://aclanthology.org/2024.unlp-1.2

## Never committed

- `data/private/`: friends' CVs, shared with consent and anonymised before scoring
