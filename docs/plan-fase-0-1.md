# cv-screen-agents — Fase 0 + 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repo baru `cv-screen-agents` berisi fondasi (skema, data, lapisan LLM, CI) dan alat ukur lengkap. Hasilnya: satu perintah `eval` menilai CV dengan **baseline** (satu panggilan LLM, kriteria dari Planner), lalu menulis scorecard ρ / top-10 / bootstrap CI serta sebaran `StopReason`.

**Architecture:** Paket Python `cv_screen` di `src/`. Semua panggilan LLM lewat satu protokol `StructuredLLM`, dengan tiga implementasi: asli via LangChain, cache disk, dan versi palsu untuk tes. Setiap penilaian (job, CV, scorer) menghasilkan satu `Trace` JSON (`cv-trace/1`). Runner melewati jejak yang sudah ada, jadi run yang terhenti bisa dilanjutkan. Graf multi-agent (Fase 2) memakai lapisan yang sama dan **tidak** termasuk dalam plan ini.

**Tech Stack:** Python 3.12, uv 0.13, Pydantic v2, LangChain core + `langchain-google-genai` (`init_chat_model`, `InMemoryRateLimiter`), scipy, pytest, ruff, GitHub Actions (`astral-sh/setup-uv`).

**Spec:** `/Users/a/Downloads/Dimas/Portfolio/docs/superpowers/specs/2026-12-03-lab-cv-screen-agents-design.md`. Baca §3, §4.2–§4.4, dan §7 sebelum mulai.

## Global Constraints

- Lokasi repo: `/Users/a/Downloads/Dimas/cv-screen-agents` (folder sejajar `Portfolio/`). Repo git baru, branch `main`. Dibuat publik di GitHub oleh pemilik (CLI `gh` tidak terpasang).
- Python `>=3.12,<3.13`; semua perintah lewat `uv run`.
- `StopReason` tepat 8 nilai: `completed, judge_rejected, step_limit, tool_error, parse_failed, invalid_evidence, timeout, budget_exceeded`.
- `Trace.schema_` serialisasi sebagai `"schema": "cv-trace/1"`. `t` = detik relatif sejak run mulai, tanpa timestamp absolut.
- `split` ∈ `public | private | synthetic`. CV private hanya di `data/private/` (gitignored). Jejak per run di `results/runs/` (gitignored). Yang boleh di-commit dari `results/` hanya `scorecard.md` dan `stop_reasons.md`.
- Skor manusia dan skor per kriteria berupa bilangan bulat 1–5. Skor akhir = rata-rata berbobot (bobot kriteria berjumlah 1,0 ± 1e-6). Kriteria 3–6 per JD.
- Run yang tidak `completed` → `final.score = null`, tanpa skor cadangan.
- Metrik dihitung per JD **dan** gabungan. Skor manusia = rata-rata antar-penilai. Paired bootstrap 1.000 resample, seed 0, interval 95%.
- Model hanya dari env `CV_SCREEN_MODEL` (format `init_chat_model`, mis. `google_genai:<nama-model>`), tanpa default di kode. Baseline dan Fase 2 memakai model yang sama.
- Anggaran gratis: rate limit dari env `CV_SCREEN_RPM` (default 10). Setiap respons LLM di-cache ke `.cache/llm/`.
- CI tidak pernah memanggil LLM asli dan tidak membaca `data/private/`.
- Label dibuat sebelum Planner: `plan` menolak jalan jika `data/labels/<job_id>.csv` belum ada.

## Review Focus

1. **Kuota habis / HTTP 429 di tengah eval** → run berhenti **tanpa** menulis jejak `tool_error` untuk CV itu, sehingga `eval` berikutnya mengulangnya. Kalau ini salah, hasil akhir diam-diam tercemar oleh kegagalan kuota (Task 5, Task 7).
2. **LLM mengembalikan `criterion_id` yang tidak ada, atau ada kriteria yang terlewat** → jejak `parse_failed`, bukan skor dari kriteria yang tidak lengkap (Task 5).
3. **CV kosong atau hanya spasi** → jejak `parse_failed` tanpa memanggil LLM, dan tidak crash (Task 5).
4. **Label dan CV tidak cocok** (CV tanpa label, label tanpa CV, CV gagal di salah satu scorer) → dikeluarkan dari metrik, dan jumlahnya dicetak di scorecard (Task 6, Task 7).
5. **n < 10 atau semua skor sama** → top-k memakai `k = min(10, n)`, dan ρ yang `nan` tertulis `n/a`, tidak crash (Task 6).

---

### Task 1: Repo, skema, dan CI (Fase 0)

**Files:**
- Create: `pyproject.toml`, `.gitignore`, `.env.example`, `README.md`, `.github/workflows/ci.yml`
- Create: `src/cv_screen/__init__.py`, `src/cv_screen/models.py`
- Create: `docs/design.md` (salinan spec), `docs/plan-fase-0-1.md` (salinan plan ini)
- Test: `tests/test_models.py`

**Interfaces:**
- Produces (`cv_screen.models`):
  - `Split = Literal["public", "private", "synthetic"]`
  - `class StopReason(StrEnum)`: 8 nilai (Global Constraints)
  - `JobDesc(job_id: str, title: str, text: str)`
  - `CV(cv_id: str, split: Split, text: str)`
  - `Criterion(id: str, name: str, weight: float, evidence_hint: str)`
  - `Criteria(job_id: str, items: list[Criterion])`, validator: 3–6 item, `id` unik, bobot berjumlah 1
  - `CriterionScore(criterion_id: str, score: int[1..5], evidence: list[str], reasoning: str)`
  - `TraceEvent(t: float, node: str, worker: str, status: str, reason: StopReason | None = None, tokens: int | None = None, retry: int | None = None, target: str | None = None, detail: str | None = None)`
  - `Final(score: float | None, reason: StopReason)`
  - `Trace(schema_: str = Field("cv-trace/1", alias="schema"), run_id, job_id, cv_id, split, scorer: str, model: str, final: Final, criteria_scores: list[CriterionScore] = [], events: list[TraceEvent])`, validator: `final.score is None` ⇔ `final.reason != completed`

- [ ] **Step 1: Scaffold.** `uv init --lib --name cv-screen-agents --python 3.12` (modul paket diganti nama menjadi `cv_screen`) di `/Users/a/Downloads/Dimas/cv-screen-agents`, lalu `git init -b main`. Tambah dependensi: `uv add pydantic langchain-core langchain-google-genai scipy python-dotenv` dan `uv add --dev pytest ruff`. `.gitignore` berisi `.venv/ .env .cache/ data/private/ results/runs/ __pycache__/`. `.env.example` berisi `CV_SCREEN_MODEL=` `CV_SCREEN_RPM=10` `GOOGLE_API_KEY=`. Salin spec dan plan ke `docs/`.
- [ ] **Step 2: Tulis tes yang gagal** di `tests/test_models.py`:
  - `test_stop_reason_has_exactly_eight_values`: `{r.value for r in StopReason} == {…8 string…}`
  - `test_trace_serializes_schema_key`: `Trace(...).model_dump(mode="json", by_alias=True)["schema"] == "cv-trace/1"`
  - `test_trace_rejects_score_on_failed_run`: `Final(score=3.0, reason=StopReason.parse_failed)` di dalam Trace → `ValidationError`. `Final(score=None, reason=StopReason.completed)` → `ValidationError`.
  - `test_criteria_weights_must_sum_to_one`: bobot `[0.5, 0.3, 0.1]` → `ValidationError`. `[0.5, 0.3, 0.2]` → ok. 2 item → `ValidationError`. 7 item → `ValidationError`.
  - `test_criterion_score_bounds`: `score=0` dan `score=6` → `ValidationError`.
- [ ] **Step 3: Jalankan:** `uv run pytest tests/test_models.py -v` → FAIL (import error).
- [ ] **Step 4: Implementasikan** `models.py` sesuai Interfaces (`model_config = ConfigDict(populate_by_name=True)` pada `Trace`).
- [ ] **Step 5: Jalankan:** `uv run pytest -v && uv run ruff check` → semua PASS, ruff bersih.
- [ ] **Step 6: CI.** `ci.yml`: on push/PR, ubuntu-latest, `astral-sh/setup-uv@v6`, `uv sync --locked`, `uv run ruff check`, `uv run pytest`. Tanpa secret apa pun. README kerangka: masalah, tujuan riset (salin kalimat tujuan dari spec §2), status "Fase 0", cara menjalankan tes.
- [ ] **Step 7: Commit:** `git add -A && git commit -m "chore: scaffold cv-screen-agents with schemas and CI"`

### Task 2: Loader data dan contoh data

**Files:**
- Create: `src/cv_screen/data.py`, `scripts/pdf_to_text.py`
- Create: `data/jobs/backend-intern.md`, `data/cvs/public/` (5 CV `.txt`), `data/SOURCES.md`
- Test: `tests/test_data.py`, `tests/fixtures/` (JD + 3 CV mini buatan tangan + `labels/demo.csv`)

**Interfaces:**
- Consumes: `JobDesc`, `CV`, `Split` (Task 1)
- Produces (`cv_screen.data`):
  - `load_job(root: Path, job_id: str) -> JobDesc`: `data/jobs/<job_id>.md`, `title` = baris pertama tanpa `# `
  - `load_cvs(root: Path, split: Split) -> list[CV]`: `public` → `data/cvs/public/*.txt`, `synthetic` → `data/cvs/synthetic/*.txt`, `private` → `data/private/cvs/*.txt`. `cv_id` = nama file tanpa ekstensi, urut nama. Folder tidak ada → `[]`.
  - `load_labels(root: Path, job_id: str) -> dict[str, float]`: `data/labels/<job_id>.csv` berkolom `cv_id,rater,score` → rata-rata skor per `cv_id`. Skor di luar 1–5 → `ValueError` yang menyebut baris.
  - `labels_exist(root: Path, job_id: str) -> bool`

- [ ] **Step 1: Tulis tes yang gagal:** `test_load_job_title_from_heading`, `test_load_cvs_sorted_and_split_tagged`, `test_load_cvs_missing_dir_returns_empty`, `test_load_labels_averages_two_raters` (rater a=4, b=5 → 4.5), `test_load_labels_rejects_out_of_range` (score 6 → `ValueError` dengan nomor baris).
- [ ] **Step 2: Jalankan** `uv run pytest tests/test_data.py -v` → FAIL.
- [ ] **Step 3: Implementasikan** `data.py` dengan `csv.DictReader` dari stdlib.
- [ ] **Step 4: Jalankan** → PASS.
- [ ] **Step 5: Data contoh.** `scripts/pdf_to_text.py <in.pdf> <out.txt>` memakai `pypdf` (`uv add --dev pypdf`), normalisasi spasi. JD `backend-intern.md` ditulis dari lowongan nyata. Tambahkan `scripts/sample_djinni.py --n 5 --seed 0` (dev deps: `huggingface_hub`, `pyarrow`). Skrip ini mengunduh parquet `lang-uk/recruitment-dataset-candidate-profiles-english`, menyaring sesuai komposisi di spec §3, lalu menulis `data/cvs/public/djinni-<id8>.txt`. Isinya: field `Position`, `Highlights`, `Moreinfo`, `Looking For`, `CV`, masing-masing diberi judul baris, ditambah `Experience Years` dan `Primary Keyword`. Sebelum ditulis, teks melewati `scrub_pii(text) -> str` (regex email, nomor telepon, dan pola "my name is X"). Fungsi ini diuji dengan `test_scrub_pii_removes_email_phone_and_name`. Sampel penuh untuk fase 1 memakai `--n 50`. `SOURCES.md` mencatat dataset, URL, lisensi MIT, tanggal unduh, seed, dan sitasi Drushchak & Romanyshyn (2024).
- [ ] **Step 6: Commit:** `git commit -m "feat(data): loaders for jobs, CVs, labels"`

### Task 3: Lapisan LLM (protokol, palsu, cache, asli, anggaran)

**Files:**
- Create: `src/cv_screen/llm.py`
- Test: `tests/test_llm.py`

**Interfaces:**
- Produces (`cv_screen.llm`):
  - `class LLMResult(Generic[T])`: `parsed: T`, `tokens: int`
  - `class StructuredLLM(Protocol)`: `model: str`; `def ask(self, system: str, user: str, schema: type[T]) -> LLMResult[T]`
  - Exceptions: `LLMParseError` (output tidak valid terhadap schema), `LLMCallError` (error provider selain kuota), `QuotaExhausted` (HTTP 429 / resource exhausted, **tidak** boleh dicatat sebagai jejak)
  - `class FakeLLM`: `__init__(self, responses: list[dict | Exception], tokens: int = 100, model: str = "fake")`. Setiap `ask` mengambil item berikutnya: dict → `schema.model_validate(dict)` (gagal → `LLMParseError`), Exception → di-raise. Ada `calls: list[tuple[str, str]]`.
  - `class CachedLLM`: `__init__(self, inner: StructuredLLM, cache_dir: Path)`. Kunci = sha256 dari `model`, `system`, `user`, `json.dumps(schema.model_json_schema(), sort_keys=True)`. Menyimpan `{"parsed": …, "tokens": …}`. Exception tidak di-cache.
  - `def make_llm(cache_dir: Path = Path(".cache/llm")) -> StructuredLLM`: baca `CV_SCREEN_MODEL` (wajib; jika kosong → `SystemExit` dengan pesan jelas) dan `CV_SCREEN_RPM`. Buat `init_chat_model(model, rate_limiter=InMemoryRateLimiter(requests_per_second=rpm/60), max_retries=2)`, lalu bungkus dengan `CachedLLM`. Kelas internal `LangChainLLM.ask` memakai `with_structured_output(schema, include_raw=True)`. `parsing_error` → `LLMParseError`. Token dari `raw.usage_metadata["total_tokens"]` (default 0). Exception yang pesannya berisi `429` / `RESOURCE_EXHAUSTED` → `QuotaExhausted`. Exception lain → `LLMCallError`.
  - `class Budget`: `__init__(self, max_tokens: int, max_seconds: float, clock: Callable[[], float] = time.monotonic)`; `elapsed() -> float`; `add(tokens: int)`; `check() -> StopReason | None` (`budget_exceeded` jika token > max, `timeout` jika elapsed > max, selain itu `None`). Dicek **sebelum** setiap panggilan (spec §4.2).

- [ ] **Step 1: Tulis tes yang gagal:**
  - `test_fake_llm_returns_parsed_and_tokens`
  - `test_fake_llm_invalid_dict_raises_parse_error`
  - `test_cached_llm_second_call_hits_cache`: `FakeLLM` dengan satu respons; `ask` dua kali → hasil sama, `len(inner.calls) == 1`
  - `test_cached_llm_does_not_cache_exceptions`: respons `[QuotaExhausted(), {...}]` → panggilan pertama raise, kedua sukses
  - `test_budget_reports_tokens_then_time`: jam palsu; `add(600)` dengan `max_tokens=500` → `budget_exceeded`; jam maju melewati `max_seconds` → `timeout`
  - `test_make_llm_requires_model_env`: `monkeypatch.delenv("CV_SCREEN_MODEL", raising=False)` → `SystemExit`
- [ ] **Step 2: Jalankan** `uv run pytest tests/test_llm.py -v` → FAIL.
- [ ] **Step 3: Implementasikan** `llm.py`. `LangChainLLM` tidak diuji di CI (memanggil jaringan). Satu baris komentar: `shortcut: dicek manual lewat smoke test, tambah tes VCR jika perilaku provider berubah`.
- [ ] **Step 4: Jalankan** → PASS.
- [ ] **Step 5: Smoke test manual** (pemilik, di luar CI): isi `.env`, lalu `uv run python -c "from cv_screen.llm import make_llm; from cv_screen.models import Final; print(make_llm().ask('Reply with completed and null score.', 'go', Final))"` → mencetak `LLMResult`, dan file baru muncul di `.cache/llm/`.
- [ ] **Step 6: Commit:** `git commit -m "feat(llm): structured LLM protocol with cache, fake, budget"`

### Task 4: Planner (kriteria per JD, label lebih dulu)

**Files:**
- Create: `src/cv_screen/planner.py`, `src/cv_screen/prompts/planner.md`
- Test: `tests/test_planner.py`

**Interfaces:**
- Consumes: `StructuredLLM`, `Criteria`, `JobDesc`, `labels_exist`
- Produces (`cv_screen.planner`):
  - `class LabelsMissing(Exception)`
  - `def plan_criteria(root: Path, job: JobDesc, llm: StructuredLLM, force: bool = False) -> Criteria`: jika `not labels_exist(root, job.job_id)` → `LabelsMissing`. Jika `data/criteria/<job_id>.json` sudah ada dan `not force` → muat dari file tanpa memanggil LLM. Jika belum → `llm.ask(prompt, job.text, Criteria)`, set `job_id`, lalu tulis JSON (indent 2) dan kembalikan. File ini **di-commit**, sehingga baseline dan Fase 2 memakai kriteria yang identik.

- [ ] **Step 1: Tulis tes yang gagal:** `test_plan_refuses_without_labels`, `test_plan_writes_then_reuses_file` (panggilan kedua: `len(fake.calls) == 1`), `test_plan_force_regenerates`.
- [ ] **Step 2: Jalankan** → FAIL.
- [ ] **Step 3: Implementasikan.** Prompt (bahasa Inggris) meminta 3–6 kriteria yang bisa dinilai dari isi CV, masing-masing dengan `evidence_hint` (seperti apa bukti di CV) dan bobot yang berjumlah 1.
- [ ] **Step 4: Jalankan** → PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(planner): cached per-job criteria, labels required first"`

### Task 5: Baseline scorer → `Trace`

**Files:**
- Create: `src/cv_screen/baseline.py`, `src/cv_screen/prompts/baseline.md`
- Test: `tests/test_baseline.py`

**Interfaces:**
- Consumes: `StructuredLLM`, `LLMParseError`, `LLMCallError`, `QuotaExhausted`, `Budget`, `Criteria`, `CV`, `JobDesc`, `Trace`
- Produces (`cv_screen.baseline`):
  - `class BaselineOutput(BaseModel)`: `scores: list[CriterionScore]`
  - `def weighted_score(criteria: Criteria, scores: list[CriterionScore]) -> float`
  - `def score_baseline(job: JobDesc, cv: CV, criteria: Criteria, llm: StructuredLLM, budget: Budget, run_id: str) -> Trace`: `scorer="baseline"`, satu worker `"baseline"`, dan tepat satu event `status="stopped"` dengan `reason`. `QuotaExhausted` **di-raise ulang** (tidak menjadi Trace).

Pemetaan alasan berhenti:

| Kondisi | `final.reason` |
|---|---|
| `cv.text.strip() == ""` (LLM tidak dipanggil) | `parse_failed` |
| `budget.check()` bukan `None` sebelum panggilan | nilai itu |
| `LLMParseError`, atau `criterion_id` di luar `criteria`, atau ada kriteria yang terlewat / ganda | `parse_failed` |
| `LLMCallError` | `tool_error` |
| sukses | `completed`, `score = weighted_score(...)` dibulatkan 2 desimal |

- [ ] **Step 1: Tulis tes yang gagal** (semua memakai `FakeLLM` dan 3 kriteria berbobot 0.5/0.3/0.2):
  - `test_completed_weighted_score`: skor 4, 3, 5 → `final.score == 3.9`, reason `completed`, `events[-1].status == "stopped"`
  - `test_unknown_criterion_is_parse_failed`, `test_missing_criterion_is_parse_failed` → score `None`, reason `parse_failed`
  - `test_empty_cv_is_parse_failed_without_llm_call`: `fake.calls == []`
  - `test_llm_call_error_is_tool_error`
  - `test_budget_exceeded_before_call`: `Budget(max_tokens=0, …)` setelah `add(1)` → `budget_exceeded`, tanpa panggilan
  - `test_quota_exhausted_propagates`: `pytest.raises(QuotaExhausted)`
- [ ] **Step 2: Jalankan** → FAIL.
- [ ] **Step 3: Implementasikan.** Prompt menyertakan JD, kriteria (id, name, evidence_hint), dan teks CV. Prompt meminta skor bulat 1–5 per kriteria dengan kutipan bukti yang **disalin persis** dari CV (verifier Fase 2 akan memeriksa ini).
- [ ] **Step 4: Jalankan** → PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(baseline): single-call scorer emitting cv-trace/1"`

### Task 6: Metrik

**Files:**
- Create: `src/cv_screen/metrics.py`
- Test: `tests/test_metrics.py`

**Interfaces:**
- Produces (`cv_screen.metrics`), semua menerima `dict[str, float]` yang dikunci `cv_id`:
  - `def align(human: dict[str, float], *ai: dict[str, float | None]) -> tuple[list[str], int]`: `cv_id` yang ada di human **dan** punya skor non-None di semua `ai`, diurutkan. Dikembalikan bersama jumlah yang dikeluarkan.
  - `def spearman(human, ai, ids) -> float` (`scipy.stats.spearmanr`; bisa `nan`)
  - `def top_k_overlap(human, ai, ids, k: int = 10) -> tuple[int, int]`: `(overlap, k_eff)` dengan `k_eff = min(k, len(ids))`. Seri dipecah berdasarkan `cv_id`.
  - `def bootstrap_ci(human, ai, ids, n: int = 1000, seed: int = 0) -> tuple[float, float]`: persentil 2,5/97,5 dari ρ hasil resample (resample yang `nan` dibuang)
  - `def paired_bootstrap_diff(human, a, b, ids, n: int = 1000, seed: int = 0) -> tuple[float, float]`: CI dari ρ(a) − ρ(b) pada indeks resample yang sama
  - `def cohen_kappa_quadratic(r1: list[int], r2: list[int]) -> float`: kappa berbobot kuadratik untuk kategori 1–5. Dipakai jika ada 2 penilai.
  - `def fmt(x: float) -> str`: `"n/a"` jika `nan`, selain itu 2 desimal

- [ ] **Step 1: Tulis tes yang gagal:**
  - `test_align_excludes_missing_and_none`: human {a,b,c}, ai {a:4, b:None, d:3} → `(["a"], 2)`
  - `test_spearman_perfect`: urutan identik → `1.0`
  - `test_top_k_uses_min_k`: 4 id → `k_eff == 4`
  - `test_constant_scores_give_nan_and_fmt_na`: `fmt(spearman(...)) == "n/a"`
  - `test_bootstrap_deterministic_with_seed`: dua panggilan → tuple sama, `lo <= hi`
  - `test_paired_diff_zero_for_identical_scorers`: a == b → `(0.0, 0.0)`
  - `test_kappa_perfect_and_chance`: `[1,2,3,4,5]` vs dirinya → `1.0`
- [ ] **Step 2: Jalankan** → FAIL.
- [ ] **Step 3: Implementasikan** dengan `random.Random(seed)` dari stdlib untuk resample.
- [ ] **Step 4: Jalankan** → PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(metrics): spearman, top-k, paired bootstrap, kappa"`

### Task 7: Runner, laporan, dan CLI

**Files:**
- Create: `src/cv_screen/runner.py`, `src/cv_screen/report.py`, `src/cv_screen/cli.py`
- Modify: `pyproject.toml` (`[project.scripts] screen = "cv_screen.cli:main"`), `README.md` (cara pakai)
- Test: `tests/test_runner.py`, `tests/test_report.py`

**Interfaces:**
- Consumes: semua yang sebelumnya
- Produces:
  - `runner.trace_path(root: Path, t: Trace) -> Path` = `results/runs/<split>/<job_id>/<scorer>/<cv_id>.json`
  - `runner.run_eval(root: Path, job: JobDesc, cvs: list[CV], criteria: Criteria, llm: StructuredLLM, scorers: list[str], max_tokens: int = 20_000, max_seconds: float = 120) -> list[Trace]`: untuk setiap (scorer, cv), jika file jejak sudah ada → muat dan lewati. Jika belum → nilai, lalu tulis (`by_alias=True`, indent 2). `QuotaExhausted` → hentikan loop dan raise ulang, karena jejak yang sudah tertulis aman. Scorer yang dikenal di Fase 1: `"baseline"`. Nama lain → `ValueError`.
  - `report.scorecard_md(job_ids: list[str], human: dict[str, dict[str, float]], traces: list[Trace]) -> str`: bagian per JD dan "gabungan". Per split, per scorer, tampilkan n, dikeluarkan, ρ, CI 95%, top-10 `x/k`, detik/CV (median `events[-1].t`), token/CV (median), dan % gagal. Jika ada ≥2 scorer, tambah baris "selisih ρ vs baseline" dengan CI paired, serta kalimat "lebih baik" hanya jika CI tidak memuat 0, selain itu "tidak berbeda nyata pada n = …".
  - `report.stop_reasons_md(traces: list[Trace]) -> str`: tabel jumlah per (scorer, worker, reason).
  - CLI (`argparse`):
    - `screen plan --job <id> [--force]`
    - `screen eval --job <id> [--job <id> …] [--split public|private|synthetic …] [--scorer baseline]` → menjalankan, lalu menulis `results/<YYYY-MM-DD>/scorecard.md` dan `stop_reasons.md`
    - `screen report` → membangun ulang kedua file dari jejak yang ada, tanpa LLM

- [ ] **Step 1: Tulis tes yang gagal:**
  - `test_run_eval_writes_and_resumes` (tmp_path, FakeLLM): run pertama menulis 3 file; run kedua dengan FakeLLM kosong → tidak ada panggilan, mengembalikan 3 Trace
  - `test_quota_mid_run_leaves_no_trace_for_that_cv`: respons `[ok, QuotaExhausted()]` → raise. Hanya CV pertama yang punya file, dan run ulang dengan respons `[ok]` melengkapi CV kedua
  - `test_scorecard_reports_excluded_and_na`: 1 CV `parse_failed` + skor konstan → teks memuat `dikeluarkan: 1` dan `n/a`
  - `test_scorecard_private_split_has_no_cv_ids`: jejak private → `cv_id`-nya tidak muncul di markdown
  - `test_stop_reasons_counts`
- [ ] **Step 2: Jalankan** → FAIL.
- [ ] **Step 3: Implementasikan.** `cli.main` memanggil `load_dotenv()`, lalu `make_llm()` hanya untuk `plan` dan `eval`.
- [ ] **Step 4: Jalankan:** `uv run pytest -v && uv run ruff check` → PASS.
- [ ] **Step 5: Uji ujung-ke-ujung manual** (pemilik, dengan kuota gratis): label 5 CV contoh di `data/labels/backend-intern.csv`, lalu `uv run screen plan --job backend-intern` dan `uv run screen eval --job backend-intern`. Hasil yang diharapkan: 5 jejak di `results/runs/public/backend-intern/baseline/`, serta `results/<tanggal>/scorecard.md` yang memuat ρ (boleh `n/a` di n=5). Menjalankan ulang `eval` tidak memakai kuota (cache + resume).
- [ ] **Step 6: Commit:** `git commit -m "feat: eval runner, scorecard, CLI"`, lalu pemilik membuat repo GitHub publik dan melakukan `git push`. CI harus hijau.

---

## Setelah plan ini (bukan bagian dari tugas di atas)

1. **Pemilik:** kumpulkan 50 CV, beri label 50 × 2 JD **sebelum** `screen plan` untuk JD kedua, lalu jalankan `eval` penuh. Hasilnya adalah scorecard baseline (syarat selesai Fase 1).
2. **Plan Fase 2** (graf multi-agent, verifier, judge, 8 `StopReason`, tes setiap jalur) ditulis setelah scorecard baseline ada. Plan itu memakai `StructuredLLM`, `Budget`, `Trace`, `run_eval` (tambah scorer `"multi_agent"`), dan `report` dari plan ini tanpa mengubah antarmukanya.
3. Fase 3 (ekspor jejak `public` untuk portfolio) menyusul setelah itu.
