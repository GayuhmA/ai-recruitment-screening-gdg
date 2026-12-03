# cv-screen-agents — Fase 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Scorer kedua, `multi_agent`: graf LangGraph (parser → scorer per kriteria → verifier → judge, dengan retry). Hasil akhirnya scorecard multi-agent vs baseline pada 50 CV × 2 JD yang sama, dan tes untuk ke-8 `StopReason`.

**Architecture:** Satu graf LangGraph **per CV**. `run_eval` sudah mengulang CV satu per satu demi resume dan rate limit, jadi `Send` dipakai untuk fan-out **per kriteria**, bukan per CV seperti gambar di spec §4.1. Graf dipanggil lewat `score_multi_agent(job, cv, criteria, llm, budget, run_id) -> Trace`. Signature-nya sama dengan `score_baseline`, jadi cukup didaftarkan di `runner.SCORERS`. Scorer per kriteria jalan paralel lewat `Send`. Verifier adalah kode biasa tanpa LLM. Node `finish` menulis tepat satu event `stopped` per worker. Planner, `StructuredLLM`, `CachedLLM`, `Budget`, `Trace`, `run_eval`, `report`, dan CLI dipakai tanpa mengubah antarmukanya.

**Tech Stack:** Python 3.12, uv, LangGraph 1.2.x (`StateGraph`, `START`, `END` dari `langgraph.graph`; `Send` dari `langgraph.types`; `GraphRecursionError` dari `langgraph.errors`), Pydantic v2, pytest, ruff.

**Spec:** `docs/design.md`. Baca §4.1–§4.4, §5, dan §7. Plan sebelumnya: `docs/plan-fase-0-1.md`, berisi antarmuka yang dipakai ulang.

## Global Constraints

- Kerjakan di branch baru `feat/fase-2` dari `feat/fase-0-1`. Perubahan Fase 0–1 yang belum di-commit (`README.md`, `cli.py`, `data.py`, `report.py`, `tests/test_data.py`, `tests/test_report.py`) di-commit atau di-stash pemilik lebih dulu.
- `StopReason` tetap 8 nilai. `reason` selalu nilai enum, dan detail masuk ke `detail`.
- Setiap worker yang **sempat berjalan** memancarkan tepat satu event `status: "stopped"`. Nama worker: `parser`, `scorer:<criterion_id>`, `verifier`, `judge`, dan `graph` (khusus `step_limit`).
- `final.reason` = `completed` jika semua worker `completed`. Jika tidak, nilainya `reason` dari kegagalan pertama menurut `t`. Selain `completed` → `final.score = null`.
- Skor akhir = `round(baseline.weighted_score(criteria, scores), 2)`. Pakai fungsi yang sudah ada, jangan menulis ulang.
- `Budget.check()` dipanggil **sebelum** setiap panggilan LLM. Panggilan yang sedang berjalan tidak dibatalkan.
- `RetryLater` (`QuotaExhausted`, `ProviderUnavailable`) **tidak** ditangkap. Exception ini menembus graf, sehingga tidak ada jejak yang ditulis untuk CV itu.
- Konstanta di `multi_agent.py`: `MAX_RETRIES = 2` (per kriteria; penghitung verifier dan judge terpisah), `RECURSION_LIMIT = 100`. Kasus terburuk graf adalah 5 + 2·2·6 + 3·2·6 = 65 langkah, jadi 100 berfungsi sebagai jaring pengaman.
- Default `run_eval` naik menjadi `max_tokens=60_000, max_seconds=600`. Dengan RPM 10, sekitar 8 panggilan per CV sudah makan ≥ 48 dtk hanya untuk antre di rate limiter. Baseline tidak terpengaruh, dan fingerprint tidak memuat batas ini.
- Baseline dan multi-agent memakai model yang sama (`CV_SCREEN_MODEL`, saat ini `google_genai:gemini-3.5-flash-lite`) dan kriteria yang sama (`data/criteria/*.json`, **jangan** di-`--force`).
- CI tidak memanggil LLM asli. Semua tes memakai `FakeLLM` atau `RoutedFakeLLM`.

## Review Focus

1. **Kutipan bukti yang hanya beda spasi, baris baru, atau bentuk Unicode** (mis. `’` vs `'`) dari CV → tetap cocok. Kutipan yang huruf besar-kecilnya diubah → tidak cocok, karena itu bukan salinan (Task 1).
2. **Kuota habis (429) di salah satu cabang scorer paralel** → `QuotaExhausted` keluar dari `score_multi_agent`, tidak ada jejak ditulis, dan `eval` berikutnya menilai ulang CV itu (Task 5).
3. **Retry dengan prompt yang sama diambil dari cache LLM**, sehingga jawaban salah yang sama terulang → prompt scorer memuat `ATTEMPT <n>`, jadi setiap retry adalah panggilan baru (Task 4).
4. **Judge menolak dengan `criterion_id` yang tidak ada, atau `accept=false` tanpa penolakan valid** → dianggap menerima, dan detailnya dicatat di event judge (Task 4).
5. **Run sungguhan dengan RPM 10** → CV tidak berhenti massal karena `timeout`/`budget_exceeded` hanya karena antre. Default `run_eval` dinaikkan dan dikunci dengan tes (Task 3).

---

### Task 1: Verifier deterministik

**Files:**
- Create: `src/cv_screen/verifier.py`
- Test: `tests/test_verifier.py`

**Interfaces:**
- Consumes: `CriterionScore` (`models.py`).
- Produces: `normalize(text: str) -> str`; `check(score: CriterionScore, cv_text: str) -> str | None` (None = lolos; string = umpan balik untuk scorer).

- [ ] **Step 1: Tulis tes yang gagal**

```python
from cv_screen.models import CriterionScore
from cv_screen.verifier import check, normalize

CV = "Built a REST API\nwith  FastAPI and PostgreSQL.\nUsed Angular’s router."

def s(score, *quotes):
    return CriterionScore(criterion_id="c", score=score, evidence=list(quotes), reasoning="r")

def test_normalize_collapses_whitespace_and_nfkc():
    assert normalize("  a\n\t b  ") == "a b"
    assert normalize("ﬁle") == "file"

def test_quote_matching_ignores_whitespace_only():
    assert check(s(4, "REST API with FastAPI"), CV) is None
    assert check(s(4, "rest api"), CV) is not None          # case change = not a copy

def test_missing_quote_is_named_in_feedback():
    assert check(s(4, "FastAPI", "Django REST"), CV) == 'quotes not found in the CV: ["Django REST"]'

def test_score_two_or_more_needs_evidence_but_one_does_not():
    assert check(s(1), CV) is None
    assert check(s(2), CV) is not None

def test_empty_quote_counts_as_missing():
    assert check(s(3, "  "), CV) is not None
```

- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `uv run pytest tests/test_verifier.py -v`
Expected: FAIL, `ModuleNotFoundError: cv_screen.verifier`

- [ ] **Step 3: Implementasikan `normalize` dan `check` di `src/cv_screen/verifier.py`**

`normalize`: `unicodedata.normalize("NFKC", text)`, lalu rangkaian whitespace jadi satu spasi, lalu `strip()`. Tidak mengubah huruf besar-kecil. `check`: jika `score >= 2` dan `evidence` kosong → `"a score of 2 or more needs at least one quote copied exactly from the CV"`. Kutipan yang `normalize`-nya kosong atau bukan substring dari `normalize(cv_text)` → `"quotes not found in the CV: " + json.dumps(missing)`. Selain itu `None`.

- [ ] **Step 4: Jalankan, pastikan lolos**

Run: `uv run pytest tests/test_verifier.py -v` → PASS. `uv run ruff check` → bersih.

- [ ] **Step 5: Commit**

```bash
git add src/cv_screen/verifier.py tests/test_verifier.py
git commit -m "feat(verifier): deterministic evidence-quote check"
```

---

### Task 2: Lapisan tes paralel (LangGraph, `RoutedFakeLLM`, `Budget` aman-thread)

**Files:**
- Modify: `pyproject.toml`, `uv.lock` (`uv add langgraph`)
- Modify: `src/cv_screen/llm.py` (`Budget`, kelas baru `RoutedFakeLLM`)
- Test: `tests/test_llm.py`

**Interfaces:**
- Produces: `RoutedFakeLLM(route: Callable[[str, str, type[BaseModel]], dict | Exception], tokens: int = 100, model: str = "fake")` dengan `.model`, `.calls: list[tuple[str, str]]`, dan `ask(system, user, schema, fresh=False) -> LLMResult`. `route` menerima `(system, user, schema)` dan mengembalikan dict jawaban atau Exception untuk di-raise. Validasi dan `LLMParseError` sama seperti `FakeLLM`.
- Produces: `Budget.add` aman dipanggil dari banyak thread (antarmuka tidak berubah).

- [ ] **Step 1: Tulis tes yang gagal**

```python
import threading
from pydantic import BaseModel
from cv_screen.llm import Budget, LLMParseError, QuotaExhausted, RoutedFakeLLM

class Out(BaseModel):
    x: int

def test_routed_fake_answers_by_prompt_and_raises_exceptions():
    llm = RoutedFakeLLM(lambda sys, user, schema: QuotaExhausted("429") if "boom" in user else {"x": len(user)})
    assert llm.ask("s", "abc", Out).parsed.x == 3
    with pytest.raises(QuotaExhausted):
        llm.ask("s", "boom", Out)
    assert llm.calls == [("s", "abc"), ("s", "boom")]

def test_routed_fake_invalid_answer_is_parse_error():
    with pytest.raises(LLMParseError):
        RoutedFakeLLM(lambda *_: {"y": 1}).ask("s", "u", Out)

def test_budget_add_is_thread_safe():
    b = Budget(10**9, 60)
    ts = [threading.Thread(target=lambda: [b.add(1) for _ in range(10_000)]) for _ in range(8)]
    [t.start() for t in ts]; [t.join() for t in ts]
    assert b.tokens == 80_000
```

- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `uv run pytest tests/test_llm.py -v`
Expected: FAIL, `ImportError: cannot import name 'RoutedFakeLLM'`

- [ ] **Step 3: Implementasikan**

`uv add langgraph` (versi 1.2.x terkunci di `uv.lock`). Di `llm.py`, tambahkan `RoutedFakeLLM` di sebelah `FakeLLM`. `calls` ditambahkan di bawah `threading.Lock`. `Budget.__init__` membuat `self._lock = threading.Lock()`, dan `add` menambah token di dalam lock.

- [ ] **Step 4: Jalankan semua tes**

Run: `uv run pytest -q` → semua PASS. `uv run ruff check` → bersih.

- [ ] **Step 5: Commit**

```bash
git add pyproject.toml uv.lock src/cv_screen/llm.py tests/test_llm.py
git commit -m "feat(llm): RoutedFakeLLM and thread-safe Budget for parallel workers"
```

---

### Task 3: Graf multi-agent, jalur normal

**Files:**
- Create: `src/cv_screen/multi_agent.py`, `src/cv_screen/prompts/parser.md`, `src/cv_screen/prompts/scorer.md`, `src/cv_screen/prompts/judge.md`
- Modify: `src/cv_screen/runner.py` (`SCORERS`, default `run_eval`)
- Test: `tests/test_multi_agent.py`, `tests/test_runner.py`, `tests/test_cli.py`

**Interfaces:**
- Consumes: `check` (Task 1), `RoutedFakeLLM` dan `Budget` (Task 2), `baseline.weighted_score`, `StructuredLLM`, `LLMParseError`, `LLMCallError`.
- Produces di `multi_agent.py`:
  - `class ParsedCV(BaseModel)`: `experience: list[str]`, `skills: list[str]`, `education: list[str]`, `links: list[str]`
  - `class Rejection(BaseModel)`: `criterion_id: str`, `feedback: str`
  - `class JudgeVerdict(BaseModel)`: `accept: bool`, `rejections: list[Rejection] = []`
  - `MAX_RETRIES = 2`, `RECURSION_LIMIT = 100`
  - `PROMPT: str` = isi `parser.md` + `scorer.md` + `judge.md` + `f"MAX_RETRIES={MAX_RETRIES}"`. Dipakai oleh `runner.fingerprint`, sehingga mengubah prompt mana pun memicu penilaian ulang.
  - `score_multi_agent(job: JobDesc, cv: CV, criteria: Criteria, llm: StructuredLLM, budget: Budget, run_id: str, recursion_limit: int = RECURSION_LIMIT) -> Trace` dengan `scorer="multi_agent"`.
- Produces di `runner.py`: `SCORERS["multi_agent"] = (multi_agent.score_multi_agent, multi_agent.PROMPT)`; `run_eval(..., max_tokens=60_000, max_seconds=600)`.

Format prompt user, dipakai juga oleh `route` di tes:
- parser: `cv.text` apa adanya.
- scorer: baris pertama `CRITERION <id>`, lalu `ATTEMPT <n>` (mulai 1), `FEEDBACK <teks>` jika ada, lalu `JOB`, nama dan evidence_hint kriteria, `PARSED CV` (JSON `ParsedCV`), dan `CV` (teks asli, supaya kutipan bisa disalin persis). Schema: `CriterionScore`.
- judge: `JOB`, `CRITERIA`, lalu JSON semua `CriterionScore`. Schema: `JudgeVerdict`.

Isi prompt sistem: parser hanya mengekstrak tanpa menilai. Scorer memberi satu skor bulat 1–5 untuk satu kriteria, dengan kutipan yang **disalin persis** dari CV; skor 1 boleh tanpa kutipan. Judge menolak hanya jika skor tidak cocok dengan buktinya atau bukti kriteria lain dipakai, dan setiap penolakan menyebut `criterion_id` serta umpan balik satu kalimat.

Alur graf (state berupa `TypedDict` privat; `scores: dict` dengan reducer merge, `events` dan `failures` dengan reducer `operator.add`):

```
START → parser ──gagal──► finish
          │ ok: [Send("scorer", {criterion_id, attempt, feedback}) untuk semua kriteria]
          ▼
       scorer (paralel) → verifier
verifier: check() untuk semua skor; yang gagal → evidence_retries[c] += 1
          ada yang > MAX_RETRIES → failures += invalid_evidence → finish
          ada yang gagal → Send scorer hanya untuk yang gagal (feedback = hasil check)
          semua lolos → judge
judge:    penolakan valid (id dikenal) kosong → finish (completed)
          judge_retries[c] += 1; ada yang > MAX_RETRIES → failures += judge_rejected → finish
          selain itu → Send scorer untuk yang ditolak (feedback dari judge)
finish:   satu event "stopped" per worker yang sempat berjalan; final dari failures pertama menurut t
```

Setiap node yang memanggil LLM: kalau `budget.check()` tidak `None`, node tidak memanggil LLM dan menambahkan kegagalan dengan alasan itu. Setelah setiap node, kalau `failures` tidak kosong → `finish`. Event antara memakai `status` `scored` (scorer), `rejected` dengan `target` (verifier/judge), dan `retry` di field `retry`.

- [ ] **Step 1: Tulis tes yang gagal**

```python
# tests/test_multi_agent.py, fixture JOB/CRIT sama dengan tests/test_baseline.py (python 0.5, sql 0.3, git 0.2)
CVX = CV(cv_id="cv1", split="public", text="Python FastAPI, PostgreSQL, Git")
PARSED = {"experience": [], "skills": ["Python"], "education": [], "links": []}
QUOTE = {"python": "Python FastAPI", "sql": "PostgreSQL", "git": "Git"}

def route(scores, judge=lambda n: {"accept": True}):
    """scores: criterion -> int or callable(attempt) -> dict; judge: call number -> verdict."""
    n = {"judge": 0}
    def r(system, user, schema):
        if schema.__name__ == "ParsedCV":
            return PARSED
        if schema.__name__ == "JudgeVerdict":
            n["judge"] += 1
            return judge(n["judge"])
        cid = user.split("\n")[0].removeprefix("CRITERION ")
        attempt = int(user.split("\n")[1].removeprefix("ATTEMPT "))
        v = scores[cid]
        return v(attempt) if callable(v) else {"criterion_id": cid, "score": v, "evidence": [QUOTE[cid]], "reasoning": "r"}
    return r

def run(llm, cv=CVX, budget=None, **kw):
    return score_multi_agent(JOB, cv, CRIT, llm, budget or Budget(10**6, 600), "run1", **kw)

def stopped(t):
    return {e.worker: e.reason for e in t.events if e.status == "stopped"}

def test_completed_uses_weighted_score_and_one_stop_per_worker():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5})))
    assert (t.final.score, t.final.reason, t.scorer) == (3.9, StopReason.completed, "multi_agent")
    assert stopped(t) == {w: StopReason.completed for w in
                          ["parser", "scorer:python", "scorer:sql", "scorer:git", "verifier", "judge"]}
    assert [e.status for e in t.events].count("stopped") == 6
    assert [s.criterion_id for s in t.criteria_scores] == ["python", "sql", "git"]
    assert all(e.t >= 0 for e in t.events)

# tests/test_runner.py
def test_multi_agent_registered_with_its_own_fingerprint():
    assert "multi_agent" in SCORERS
    assert fingerprint("m", "multi_agent", CRIT) != fingerprint("m", "baseline", CRIT)

def test_run_eval_defaults_leave_room_for_rate_limited_multi_agent():
    d = inspect.signature(run_eval).parameters
    assert (d["max_tokens"].default, d["max_seconds"].default) == (60_000, 600)

# tests/test_cli.py: skor 1 tanpa kutipan selalu lolos verifier, jadi isi CV fixture tidak berpengaruh
def cli_route(system, user, schema):
    if schema.__name__ == "PlannerOutput":
        return CRITERIA
    if schema.__name__ == "BaselineOutput":
        return OK
    if schema.__name__ == "CriterionScore":
        return {"criterion_id": user.split("\n")[0].removeprefix("CRITERION "), "score": 1, "evidence": [], "reasoning": "r"}
    return {"ParsedCV": PARSED, "JudgeVerdict": {"accept": True}}[schema.__name__]

def test_eval_with_both_scorers_writes_paired_comparison(root, monkeypatch):
    monkeypatch.setattr(cli, "make_llm", lambda: RoutedFakeLLM(cli_route))
    assert cli.main(["eval", "--job", "demo", "--scorer", "baseline", "--scorer", "multi_agent"]) == 0
    text = next(p for p in (root / "results").iterdir() if p.name != "runs").joinpath("scorecard.md").read_text()
    assert "**multi_agent**" in text and "**baseline**" in text
```

- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `uv run pytest tests/test_multi_agent.py tests/test_runner.py tests/test_cli.py -v`
Expected: FAIL, `ModuleNotFoundError: cv_screen.multi_agent`

- [ ] **Step 3: Implementasikan `multi_agent.py`, tiga prompt, dan perubahan `runner.py`** sesuai Interfaces dan alur di atas. `t` setiap event = `round(budget.elapsed(), 3)`. `criteria_scores` diurutkan menurut `criteria.items`.

- [ ] **Step 4: Jalankan semua tes**

Run: `uv run pytest -q` → semua PASS. `uv run ruff check` → bersih.

- [ ] **Step 5: Commit**

```bash
git add src/cv_screen/multi_agent.py src/cv_screen/prompts src/cv_screen/runner.py tests
git commit -m "feat(multi-agent): LangGraph parser/scorer/verifier/judge scorer"
```

---

### Task 4: Jalur retry: `invalid_evidence`, `judge_rejected`, `step_limit`

**Files:**
- Modify: `src/cv_screen/multi_agent.py`
- Test: `tests/test_multi_agent.py`

**Interfaces:**
- Consumes: semua dari Task 3. Tidak ada antarmuka baru.

- [ ] **Step 1: Tulis tes yang gagal**

```python
def bad_quote_then(score_on, good=4):
    return lambda a: {"criterion_id": "sql", "score": good, "reasoning": "r",
                      "evidence": ["PostgreSQL"] if a >= score_on else ["MySQL"]}

def test_verifier_retry_recovers():
    llm = RoutedFakeLLM(route({"python": 4, "sql": bad_quote_then(2), "git": 5}))
    t = run(llm)
    assert t.final.reason == StopReason.completed and t.final.score == 4.2
    sql_users = [u for _, u in llm.calls if u.startswith("CRITERION sql")]
    assert [u.split("\n")[1] for u in sql_users] == ["ATTEMPT 1", "ATTEMPT 2"]   # retry is a fresh prompt
    assert "MySQL" in sql_users[1]                                                  # feedback names the bad quote

def test_invalid_evidence_after_max_retries():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": bad_quote_then(99), "git": 5})))
    assert (t.final.score, t.final.reason) == (None, StopReason.invalid_evidence)
    assert stopped(t)["verifier"] == StopReason.invalid_evidence
    assert sum(1 for e in t.events if e.worker == "scorer:sql" and e.status == "scored") == 1 + MAX_RETRIES

def reject_git(until):
    return lambda n: ({"accept": False, "rejections": [{"criterion_id": "git", "feedback": "f"}]}
                      if n <= until else {"accept": True})

def test_judge_reject_then_accept():
    assert run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, reject_git(1)))).final.reason == StopReason.completed

def test_judge_rejected_after_max_retries():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, reject_git(99))))
    assert (t.final.reason, stopped(t)["judge"]) == (StopReason.judge_rejected, StopReason.judge_rejected)

def test_judge_rejection_with_unknown_id_counts_as_accept():
    unknown = lambda n: {"accept": False, "rejections": [{"criterion_id": "docker", "feedback": "f"}]}
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, unknown)))
    assert t.final.reason == StopReason.completed
    assert "docker" in next(e.detail for e in t.events if e.worker == "judge" and e.status == "stopped")

def test_step_limit_from_recursion_limit():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}, reject_git(99))), recursion_limit=4)
    assert (t.final.score, t.final.reason) == (None, StopReason.step_limit)
    assert stopped(t) == {"graph": StopReason.step_limit}
```

- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `uv run pytest tests/test_multi_agent.py -v`
Expected: tes Task 4 FAIL (retry/stop belum lengkap); tes Task 3 tetap PASS.

- [ ] **Step 3: Lengkapi `multi_agent.py`.** `GraphRecursionError` ditangkap di `score_multi_agent`. Karena state graf hilang, jejaknya hanya berisi satu event `graph`/`stopped`/`step_limit` dengan `detail=f"recursion_limit={recursion_limit}"`.

- [ ] **Step 4: Jalankan semua tes** → `uv run pytest -q` PASS, `uv run ruff check` bersih.

- [ ] **Step 5: Commit**

```bash
git add src/cv_screen/multi_agent.py tests/test_multi_agent.py
git commit -m "feat(multi-agent): verifier and judge retry loops, step limit"
```

---

### Task 5: Jalur berhenti dini: `parse_failed`, `tool_error`, `timeout`, `budget_exceeded`, kuota

**Files:**
- Modify: `src/cv_screen/multi_agent.py`
- Test: `tests/test_multi_agent.py`

**Interfaces:**
- Consumes: semua dari Task 3–4. Tidak ada antarmuka baru.

- [ ] **Step 1: Tulis tes yang gagal**

```python
def test_empty_cv_is_parse_failed_without_llm_call():
    llm = RoutedFakeLLM(route({}))
    t = run(llm, cv=CV(cv_id="e", split="public", text="  \n"))
    assert (t.final.reason, llm.calls) == (StopReason.parse_failed, [])
    assert stopped(t) == {"parser": StopReason.parse_failed}

def test_parser_invalid_output_is_parse_failed():
    t = run(RoutedFakeLLM(lambda s, u, schema: {"nope": 1}))
    assert stopped(t) == {"parser": StopReason.parse_failed}

def test_scorer_wrong_criterion_id_is_parse_failed():
    wrong = lambda a: {"criterion_id": "docker", "score": 3, "evidence": ["Git"], "reasoning": "r"}
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": wrong})))
    assert (t.final.reason, stopped(t)["scorer:git"]) == (StopReason.parse_failed, StopReason.parse_failed)

def test_provider_error_is_tool_error():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": lambda a: LLMCallError("500")})))
    assert t.final.reason == StopReason.tool_error and t.final.score is None

def test_budget_exceeded_checked_before_call():
    llm = RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5}), tokens=500)
    t = run(llm, budget=Budget(400, 600))
    assert t.final.reason == StopReason.budget_exceeded
    assert len(llm.calls) == 1                     # parser ran, every later call was refused

def test_timeout_checked_before_call():
    ticks = itertools.chain([0, 0], itertools.repeat(1000))   # start + parser's check, then far past 60 s
    t = run(RoutedFakeLLM(route({"python": 4, "sql": 3, "git": 5})), budget=Budget(10**6, 60, clock=lambda: next(ticks)))
    assert t.final.reason == StopReason.timeout

def test_quota_in_parallel_branch_propagates_without_trace():
    with pytest.raises(QuotaExhausted):
        run(RoutedFakeLLM(route({"python": 4, "sql": lambda a: QuotaExhausted("429"), "git": 5})))

def test_first_failure_by_time_sets_final_reason():
    t = run(RoutedFakeLLM(route({"python": 4, "sql": bad_quote_then(99), "git": lambda a: LLMCallError("500")})))
    first = min((e for e in t.events if e.status == "stopped" and e.reason != StopReason.completed), key=lambda e: e.t)
    assert t.final.reason == first.reason
```

- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `uv run pytest tests/test_multi_agent.py -v`
Expected: tes Task 5 FAIL; tes sebelumnya PASS.

- [ ] **Step 3: Lengkapi penanganan error di node parser, scorer, dan judge:** `LLMParseError` → `parse_failed`, `LLMCallError` → `tool_error`, dan `criterion_id` yang salah → `parse_failed`. `RetryLater` dibiarkan keluar. Kalau `t` sama, urutan kegagalan mengikuti urutan `criteria.items`.

- [ ] **Step 4: Jalankan semua tes** → `uv run pytest -q` PASS, `uv run ruff check` bersih. Pastikan ke-8 `StopReason` muncul sebagai `final.reason` di setidaknya satu tes: `grep -c "StopReason\." tests/test_multi_agent.py`.

- [ ] **Step 5: Commit**

```bash
git add src/cv_screen/multi_agent.py tests/test_multi_agent.py
git commit -m "feat(multi-agent): early stops, quota propagation, first-failure rule"
```

---

### Task 6: Run sungguhan dan scorecard (pemilik)

Bukan untuk subagen: tugas ini memakai kuota LLM asli dan memakan waktu berjam-jam.

- [ ] **Step 1:** `.env` tetap `CV_SCREEN_MODEL=google_genai:gemini-3.5-flash-lite` dan `CV_SCREEN_RPM=10`.
- [ ] **Step 2:** `uv run screen eval --job ai-engineer-junior --job frontend-junior --scorer baseline --scorer multi_agent`. Jejak baseline dipakai ulang tanpa memanggil LLM. Multi-agent butuh ±900 panggilan, jadi jika kuota harian habis, jalankan ulang perintah yang sama besoknya. Jejak yang sudah selesai tidak diulang.
- [ ] **Step 3:** Periksa `results/<tanggal>/scorecard.md`: `n = 50` per JD, kedua scorer ada, baris selisih ρ (paired bootstrap) ada. Periksa juga `stop_reasons.md`: tidak ada worker tanpa alasan.
- [ ] **Step 4:** README: isi bagian hasil **apa adanya** (§4.4: "lebih baik" hanya jika interval selisih ρ tidak memuat 0), tulis nilai `MAX_RETRIES`, `RECURSION_LIMIT`, dan default `run_eval`, plus model yang dipakai.
- [ ] **Step 5: Commit** `results/<tanggal>/scorecard.md`, `results/<tanggal>/stop_reasons.md`, dan `README.md`. **Fase 2 selesai** jika scorecard ini ter-commit dan tes ke-8 `StopReason` hijau di CI.

## Setelah plan ini

- **Fase 3** (spec §6): laporan "kenapa berhenti", analisis kriteria yang paling sering salah, dan ekspor jejak `public`. Bahan awalnya dari analisis baseline 3 Des 2026: membuang kriteria `english_proficiency` (frontend) atau `dev_tools` (ai-engineer) **pada data yang sama** menaikkan ρ baseline dari 0.68 ke 0.76 / 0.73. Membuang `seo_knowledge` atau `c_cpp_experience` tidak mengubah apa pun, karena hampir semua CV mendapat 1 di kriteria itu, sehingga hanya menggeser skor tanpa mengubah urutan. Angka ini **post-hoc** (kriteria dipilih setelah melihat label), jadi hanya boleh dilaporkan sebagai hipotesis untuk diuji di JD baru, bukan sebagai hasil.
