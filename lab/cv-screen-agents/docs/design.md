# Design - Lab #2: Screening CV v2 (multi-agent LangGraph)

3 Des 2026 · untuk Dimas Jati Satria · status: **draf, menunggu persetujuan pemilik** (sudah melewati satu putaran review builder)

Dokumen ini lahir dari sesi brainstorming "elevate portfolio" (3 Des 2026). Sesi itu memecah pekerjaan menjadi empat, dengan urutan yang dipilih pemilik: **B (dokumen ini) → A Roadmap Lab → C wadah Lab di portfolio → D rombak bagian Skill.** Dokumen ini hanya mencakup B.

## 1. Maksud dan alasan

Pemilik menargetkan magang **AI engineer / software engineer mulai Februari 2027** (lihat `docs/Data & Narasi Proyek - Magang.md`). Pesan inti yang ia ingin diyakini recruiter: *"Saya membangun sistem AI end-to-end yang benar-benar berjalan, dan software yang minim bug, scalable, aman, mudah dipakai, dan menyelesaikan masalah user."*

Multi-agent (LangGraph: 1 planner, beberapa worker, 1 judge) adalah salah satu "emerging skill" yang ingin ia kuasai. Statusnya **masih rencana**. Proyek ini mengubahnya menjadi bukti nyata. Ada dua dorongan dari pemilik sendiri:

1. Masalah nyata: **screening CV** oleh HR. Ini lanjutan dari proyek AI CV Screen (live, tim 2 orang) yang angka akurasinya masih `[PERLU DIUKUR]`.
2. Rasa ingin tahu: **"kenapa sebuah worker bisa berhenti, dan mengapa."** Karena itu, alasan berhenti diperlakukan sebagai data kelas satu, bukan sekadar baris log.

## 2. Tujuan, non-goals, anti-goals

**Tujuan utama (pertanyaan riset)**

> Apakah pipeline multi-agent menilai CV lebih baik daripada satu panggilan LLM?

Ukurannya, pada **50 CV yang sama, dinilai untuk 2 job description (100 label)** (keputusan pemilik):

- **Spearman ρ** antara skor AI dan skor manusia, serta **overlap top-10**. Metodenya sama dengan `docs/Data & Narasi Proyek - Magang.md` §11.
- **100% worker yang berhenti punya `StopReason` yang tercatat.** Tidak boleh ada worker yang berhenti "diam-diam".
- Pendukung: biaya (token) dan detik per CV, serta % CV gagal di-parse.

Hasil apa pun dilaporkan apa adanya. Kalau multi-agent tidak menang, itu tetap temuan yang ditulis, lengkap dengan sebabnya.

**Non-goals (v1, fase 0–3)**

- UI web atau upload publik. Ini fase 4 opsional (§6).
- Keputusan rekrut otomatis. Output hanya skor + alasan untuk dibantu manusia.
- Fine-tuning model.
- Integrasi ke wadah Lab portfolio. Itu pekerjaan C. Proyek ini hanya menghasilkan file jejak yang siap dipakai C.

**Anti-goals (gagal walau "jalan")**

- CV teman, atau jejak per orang dari CV teman, masuk ke git, CI, log publik, atau portfolio.
- Angka dari CV sintetis dicampur ke angka utama, sehingga hasilnya menggelembung.
- Angka di README atau portfolio yang tidak bisa direproduksi dengan satu perintah.
- Worker berhenti tanpa alasan tercatat, atau alasannya hanya teks bebas yang tidak bisa dihitung.

## 3. Data

| Sumber | Prioritas | Aturan |
|---|---|---|
| CV publik: **Djinni Recruitment Dataset** (`lang-uk/recruitment-dataset-candidate-profiles-english` di Hugging Face, MIT, ±210k profil kandidat IT, bahasa Inggris, 2020–2023) | 1 | Dipilih pemilik 3 Des. Sampel 50 diambil dengan skrip ber-seed. Sebelum commit, teks disaring dari sisa nama/email/HP, karena anonimisasinya diduga belum sempurna. Wajib mencantumkan sitasi: Drushchak & Romanyshyn (2024), UNLP @ LREC-COLING 2024, https://aclanthology.org/2024.unlp-1.2. |
| CV teman (dengan izin) | 2 | Hanya di `data/private/` (di-gitignore). Nama, email, dan nomor HP dihapus sebelum diproses. Dilaporkan sebagai angka gabungan saja. |
| CV sintetis (dibuat LLM) | 3, paling akhir | Hanya dipakai jika jumlah kurang. Dilaporkan sebagai **split terpisah**. |

**Job description:** 2 lowongan nyata yang relevan dengan target pemilik, misalnya "Backend Developer Intern" dan "AI Engineer Intern". Ditulis di `data/jobs/*.md`. Sumber yang disarankan: `lang-uk/recruitment-dataset-job-descriptions-english` (MIT, ±142k lowongan), dengan `Exp Years` ∈ {`no_exp`, `1y`}.

**Komposisi 50 CV** *(keputusan saya)*: ±35 profil dari `Primary Keyword` yang relevan dengan kedua JD (Python, Node.js, Java, Data Science/ML, dsb.) dengan `Experience Years` ≤ 2, ditambah ±15 profil dari keyword lain atau pengalaman lebih tinggi. Tujuannya supaya rentang skor manusia lebar. Kalau semua CV mirip, ρ tidak bermakna.

**Dataset yang ditimbang tetapi tidak dipakai** (diperiksa 3 Des):
- CareerCorpus (Mendeley, CC BY 4.0): bersih dan punya skor pakar, tetapi tidak ada kategori IT.
- ResumeAtlas (HF/GitHub, MIT): hasil OCR, huruf kecil tanpa tanda baca, dan README-nya menyebut masih bisa berisi nama/HP/email. Boleh dipakai lokal untuk uji ketahanan format berantakan, tetapi tidak di-commit.

**Label manusia:** pemilik memberi skor 1–5 untuk **50 CV yang sama terhadap kedua JD (100 label, ±4–5 jam)**, **tanpa melihat skor AI maupun kriteria Planner** (label dibuat sebelum Planner dijalankan, untuk menghindari prompt yang tanpa sadar dicocokkan ke label; keputusan saya), Dokumen magang §11 menyarankan 2 penilai plus Cohen's kappa. Minimumnya 1 penilai (pemilik). Jika ada penilai kedua, kappa dihitung dan dilaporkan. Format file: `data/labels/<job_id>.csv` dengan kolom `cv_id, rater, score`.

## 4. Arsitektur

### 4.1 Dua penilai yang dibandingkan

1. **Baseline:** satu panggilan LLM per (JD, CV) → skor 1–5 + alasan, dengan structured output. Baseline **menerima kriteria yang sama dari Planner**, sehingga perbandingannya mengisolasi efek struktur multi-agent (parse → skor → verifikasi → judge), bukan efek pemecahan kriteria. *(Keputusan saya.)* Arm ketiga, "baseline dengan JD mentah", boleh ditambahkan jika anggaran masih ada.
2. **Multi-agent (graf LangGraph):**

```
JD ──► Planner ──► kriteria (3–6, berbobot, masing-masing dengan definisi "bukti")
                     │
          per CV (fan-out, LangGraph Send)
                     ▼
     Parser worker ──► CV terstruktur (pengalaman, skill, pendidikan, link)
                     ▼
     Scorer worker (per kriteria) ──► skor kriteria + kutipan bukti dari CV
                     ▼
     Verifier worker ──► cek kutipan benar ada di teks CV (deterministik)
                     ▼
     Judge ──► terima │ tolak + umpan balik ──► kembali ke Scorer (maks N retry)
                     ▼
              skor akhir = rata-rata berbobot + alasan
```

- **Planner** dijalankan sekali per JD, dan hasilnya di-cache, supaya kedua penilai dibandingkan dengan kriteria yang stabil.
- **Verifier** sengaja berupa kode biasa, bukan LLM. Ia memeriksa bahwa setiap kutipan bukti benar-benar substring (setelah normalisasi spasi) dari teks CV. Inilah pemeriksaan objektif yang membedakan multi-agent dari baseline.
- **Judge** (LLM) memeriksa konsistensi: apakah skor cocok dengan bukti, dan apakah ada kriteria yang dinilai dengan bukti kriteria lain. Judge boleh menolak dan memberi umpan balik ke Scorer.

### 4.2 Alasan berhenti (`StopReason`)

Setiap worker dan setiap run (per CV) berakhir dengan tepat satu alasan:

| Nilai | Artinya | Sumber teknis |
|---|---|---|
| `completed` | Selesai normal, judge menerima | jalur normal |
| `judge_rejected` | Judge masih menolak setelah N retry | penghitung retry di state |
| `step_limit` | Graf melewati batas langkah | `recursion_limit` LangGraph → `GraphRecursionError` |
| `tool_error` | Panggilan LLM/tool gagal setelah retry | exception provider |
| `parse_failed` | CV tidak bisa diubah ke struktur yang valid | validasi Pydantic gagal |
| `invalid_evidence` | Kutipan bukti tidak ditemukan di CV setelah N retry | Verifier |
| `timeout` | Melewati batas waktu per CV | batas waktu wall-clock |
| `budget_exceeded` | Melewati batas token per CV | penghitung token |

Detail tambahan (pesan error, jumlah retry) disimpan di field `detail`, tetapi `reason` selalu salah satu nilai enum di atas, supaya bisa dihitung.

**Aturan worker vs run** *(keputusan saya)*:
- Setiap **worker** memancarkan tepat satu event `status: "stopped"` dengan `reason`. Event lain (`rejected`, `retry`) adalah langkah antara.
- **Run** (satu CV) punya `final.reason`: `completed` jika semua worker `completed`. Jika tidak, nilainya adalah `reason` worker pertama yang gagal, sesuai urutan waktu.
- Run yang tidak `completed` mendapat `final.score = null`, **tanpa skor cadangan**. Di scorecard, run seperti ini dihitung di "% gagal" per scorer. ρ dan top-10 dihitung pada CV yang dinilai oleh **kedua** scorer, dan jumlah CV yang dikeluarkan ikut dilaporkan.
- Batas token dan waktu per CV memakai penghitung bersama di state graf yang dicek **sebelum** setiap panggilan LLM. Worker yang sedang berjalan tidak dibatalkan di tengah jalan. Begitu batas terlewati, panggilan berikutnya langsung berhenti dengan `budget_exceeded` / `timeout`.

### 4.3 Jejak (`Trace`): kontrak dengan portfolio

Setiap run menulis satu file JSON. Ini **kontrak** untuk pekerjaan C (visual Lab), jadi bentuknya dijaga stabil dan diberi versi:

```json
{
  "schema": "cv-trace/1",
  "run_id": "…", "job_id": "backend-intern", "cv_id": "pub-017", "split": "public",
  "scorer": "multi_agent", "model": "…",
  "final": { "score": 3.8, "reason": "completed" },
  "events": [
    { "t": 0.00, "node": "parser",  "worker": "parser",    "status": "stopped",  "reason": "completed", "tokens": 812 },
    { "t": 2.41, "node": "scorer",  "worker": "c2-python", "status": "scored",   "tokens": 540 },
    { "t": 3.10, "node": "judge",   "worker": "judge",     "status": "rejected", "target": "c2-python", "detail": "skor 5 tanpa bukti proyek" },
    { "t": 4.02, "node": "scorer",  "worker": "c2-python", "status": "stopped",  "reason": "completed", "retry": 1 },
    { "t": 4.60, "node": "judge",   "worker": "judge",     "status": "stopped",  "reason": "completed" }
  ]
}
```

- `split` ∈ `public | private | synthetic`. **Hanya `public` yang boleh diekspor** ke portfolio. Skrip ekspor menolak split lain.
- `t` berupa detik relatif sejak run dimulai, tanpa timestamp absolut.

### 4.4 Evaluasi

Satu perintah, misalnya `uv run screen eval --job backend-intern --scorer baseline,multi_agent`. Outputnya:

- `results/<tanggal>/scorecard.md`: ρ, overlap top-10, detik/CV, token/CV, % gagal parse, per scorer, per split.
- `results/<tanggal>/stop_reasons.md`: sebaran `StopReason` per worker.
- File jejak per run.

**Aturan menang** *(keputusan saya)*: ρ dan top-10 dihitung **per JD dan gabungan**. Jika ada 2 penilai, skor manusia = rata-rata keduanya (seperti §11), dan Cohen's kappa dilaporkan. Interval kepercayaan 95% dihitung dengan *paired bootstrap* (resample CV, 1.000×). Multi-agent hanya disebut "lebih baik" jika interval selisih ρ (multi-agent − baseline) **tidak memuat 0**. Selain itu, hasilnya ditulis "tidak berbeda nyata pada n = …". Dengan n = 50, hasil "tidak berbeda nyata" cukup mungkin, dan itu tetap dilaporkan apa adanya.

**Judge:** dalam perbandingan utama, judge memakai model yang sama dengan scorer, supaya adil. Eksperimen "judge dengan model lebih kuat" boleh ditambahkan sebagai ablation, dilaporkan terpisah. *(Keputusan saya.)*

Hasil `private` dan `synthetic` hanya ditulis di bawah `results/` yang di-gitignore. Scorecard gabungan boleh di-commit, karena hanya berisi angka agregat.

## 5. Keputusan teknis

| Hal | Keputusan | Status |
|---|---|---|
| Bahasa / pengelola paket | Python 3.12 + `uv` | keputusan saya (pemilik sudah memakai Python/FastAPI) |
| Orkestrasi | LangGraph | **keputusan pemilik** |
| Skema | Pydantic v2 untuk semua input/output LLM dan jejak | keputusan saya |
| Tes | pytest. Setiap jalur `StopReason` diuji dengan LLM palsu (fake chat model) supaya deterministik dan gratis | keputusan saya |
| Lint / CI | ruff + pytest di GitHub Actions. CI **tidak pernah** memanggil LLM sungguhan dan tidak menyentuh `data/private/` | keputusan saya |
| Provider LLM | Diakses lewat satu antarmuka yang bisa diganti lewat konfigurasi `.env`. Default **Gemini**, karena pemilik sudah punya pengalaman dan kunci API dari AI CV Screen. Baseline dan multi-agent **wajib memakai model yang sama** di setiap perbandingan | keputusan saya, bisa diganti pemilik |
| Nama repo | `cv-screen-agents`, publik di GitHub pemilik | keputusan saya |
| Lokasi | Repo baru, terpisah dari repo portfolio | **keputusan pemilik** |

## 6. Fase dan syarat selesai

| Fase | Isi | Selesai jika |
|---|---|---|
| **0. Fondasi** (mulai 3 Des) | Repo, `uv`, struktur folder, skema Pydantic (`JobDesc`, `CV`, `Criterion`, `Score`, `StopReason`, `Trace`), `.gitignore` untuk `data/private/` dan `results/private/`, CI, README kerangka, 1 JD + 5 CV publik | `uv run pytest` hijau di CI, dan loader membaca JD + CV contoh |
| **1. Baseline + alat ukur** | Pemilik memberi label 50 CV × 2 JD **lebih dulu**, lalu penilai baseline dan harness evaluasi (§4.4) | `scorecard.md` baseline untuk minimal 1 JD |
| **2. Multi-agent** | Graf §4.1, `StopReason` §4.2, jejak §4.3, tes semua jalur berhenti | Scorecard multi-agent vs baseline pada set yang sama. Tes untuk ke-8 `StopReason` |
| **3. "Kenapa berhenti?"** | Laporan sebaran alasan berhenti, analisis kriteria yang paling sering salah, ekspor jejak `public` untuk portfolio, README berisi hasil apa adanya | README memuat scorecard + temuan, dan `exports/traces/*.json` (public saja) tersedia |
| **4. (Opsional) API + UI** | FastAPI + UI upload, batas biaya per request, CV upload tidak disimpan | Hanya dikerjakan jika pemilik memutuskan setelah fase 2 |

## 7. Batasan

- CV teman tidak pernah meninggalkan mesin pemilik, kecuali dikirim ke provider LLM saat penilaian. Pemilik perlu menyebut hal ini saat meminta izin teman.
- **Anggaran: gratis (hanya free tier), keputusan pemilik.** 50 CV × 2 JD × 2 scorer, ditambah retry, harus muat di kuota gratis. Konsekuensinya:
  - Runner evaluasi wajib mematuhi batas request per menit/hari provider (antrian + backoff), dan bisa **melanjutkan run yang terhenti** tanpa mengulang dari awal.
  - Setiap respons LLM di-cache ke disk (kunci = model + prompt + input), sehingga menjalankan ulang harness atau menghitung ulang metrik tidak memakan kuota.
  - Model dipilih dari yang tersedia di free tier saat fase 0. Ablation (judge lebih kuat, arm JD mentah) hanya dijalankan jika kuota masih tersisa.
  - Batas token per CV (`budget_exceeded`) tetap berlaku sebagai pengaman kuota.
- **Privasi di free tier:** ketentuan layanan gratis provider (termasuk Gemini API) umumnya mengizinkan provider memakai konten untuk meningkatkan produknya. Pemilik perlu memeriksa ketentuan terbaru di fase 0. CV teman wajib dianonimkan **sebelum** dikirim (nama, email, HP, alamat, link profil), dan teman perlu diberi tahu hal ini saat dimintai izin.
- Angka yang tampil di portfolio harus berasal dari `scorecard.md` yang ter-commit (aturan yang sama dengan dokumen magang: setiap angka punya sumber).

## 8. Diserahkan ke builder

- Struktur folder dan modul di dalam repo.
- Nilai N retry, batas langkah, batas waktu, dan batas token (pilih nilai wajar lalu dokumentasikan).
- Prompt planner, scorer, dan judge.
- Cara normalisasi teks CV (PDF → teks) untuk Verifier.
- Format CLI selain perintah `eval`.
