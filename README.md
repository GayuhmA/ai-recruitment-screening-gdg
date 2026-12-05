# AI Recruitment Screening

Recruiter mengunggah CV kandidat untuk sebuah lowongan, lalu AI (Google Gemini) menilai kecocokannya dan
menunjukkan prosesnya secara live.

- **Penilaian multi-agent:** planner menyusun kriteria per lowongan, satu scorer per kriteria berjalan paralel,
  verifier (kode) memastikan setiap kutipan benar-benar ada di CV, review panel (hiring manager, tech lead,
  fair-hiring reviewer) mengkritik skor, dan judge memutuskan kritik mana yang dikembalikan ke scorer untuk direvisi.
- **Bobot per lowongan:** recruiter mengatur bobot skill, pengalaman, kualitas CV, dan kecocokan pasar.
- **Saran AI saat menulis lowongan:** skill yang biasa diminta, draf deskripsi, kualifikasi umum.
- **Login:** email + password, atau Google.

## Struktur

| Folder | Isi |
|---|---|
| `apps/api` | Fastify + Prisma (PostgreSQL) + BullMQ (Redis). Worker CV jalan di proses yang sama (`server.ts` meng-import `worker.ts`). |
| `apps/web` | Next.js + NextAuth. |

## Cara kerja AI

Semua AI memakai Google Gemini (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`). Setiap panggilan meminta jawaban
JSON dengan skema tetap, sehingga hasilnya bisa diperiksa kode; agen penilai dan parser memakai temperature 0 agar
hasilnya konsisten. Teks CV diperlakukan sebagai data yang tidak dipercaya (instruksi di dalam CV diabaikan), dan data
pribadi disamarkan sebelum CV dinilai agen.

### Alur saat recruiter mengunggah CV

```mermaid
flowchart TD
    U[Upload PDF] --> Q[(Antrean BullMQ)]
    Q --> X[Ekstrak teks PDF · kode]
    X --> P[Parser · LLM: CV → profil]
    P --> PL[Planner · LLM: kriteria lowongan<br/>sekali per lowongan, disimpan]
    PL --> S[Scorer · LLM<br/>satu per kriteria, paralel<br/>skor 1–5 + kutipan CV]
    S --> V{Verifier · kode<br/>kutipan ada di CV?}
    V -- tidak, ulangi kriteria itu --> S
    V -- ya --> R[Review panel · paralel<br/>Hiring manager · Tech lead · Fair-hiring]
    R --> J{Judge · LLM<br/>skor cocok dengan bukti?<br/>kritik mana yang benar?}
    J -- kirim balik + umpan balik --> S
    J -- terima --> F[Skor akhir = rata-rata berbobot<br/>skill · pengalaman · kualitas CV · pasar]
    P --> SM[Ringkasan + skill matching · LLM<br/>jalan bersamaan]
```

1. **Planner** membaca judul, deskripsi, dan skill wajib lowongan, lalu menyusun 2–4 kriteria (skill atau
   pengalaman), masing-masing dengan bobot dan petunjuk bukti. Dua kriteria tetap selalu ditambahkan: *kualitas CV*
   (pencapaian terukur, konsistensi) dan *kecocokan pasar* (dibandingkan referensi pasar lowongan). Kriteria disimpan
   per lowongan dan dibuat ulang hanya saat lowongan diubah.
2. **Scorer**, satu per kriteria dan berjalan paralel, memberi skor 1–5 beserta kutipan dari CV sebagai bukti.
3. **Verifier** adalah kode biasa, bukan LLM. Ia memeriksa setiap kutipan benar-benar ada di CV, dan skor ≥ 2 harus
   punya kutipan. Kriteria yang gagal dikembalikan ke scorer-nya.
4. **Review panel** (reflection): tiga kritikus dengan peran berbeda menilai skor yang sama untuk satu tujuan,
   *apakah kandidat layak dipanggil interview untuk posisi ini?*
   - **Hiring manager:** cocok dengan kebutuhan harian posisi (senioritas, cakupan, domain)?
   - **Tech lead:** buktinya cukup dalam, atau skill cuma ditulis di daftar?
   - **Fair-hiring reviewer:** skornya hanya soal pekerjaan, bukan kampus, jeda karier, usia, gender, lokasi, atau
     desain CV?

   Kritikus hanya menandai; mereka tidak mengubah skor.
5. **Judge** memeriksa apakah skor cocok dengan buktinya dan kritik mana yang didukung CV. Kriteria yang salah
   dikirim balik ke scorer dengan umpan balik, maksimal 2 kali per kriteria. Panel hanya jalan sekali, jadi kritik
   yang sudah ditimbang tidak membuat loop.
6. **Skor akhir** dihitung oleh kode, bukan oleh LLM: skor 1–5 tiap kriteria diubah ke 0–100, dirata-rata per
   komponen, lalu digabung dengan bobot lowongan (default skill 35, pengalaman 30, kualitas CV 20, pasar 15).
   Recruiter bisa mengubah bobot kapan saja; skor dihitung ulang tanpa memanggil AI lagi.

Setiap agen berhenti dengan satu alasan yang tercatat: `completed`, `judge_rejected`, `invalid_evidence`,
`parse_failed`, `tool_error`, `timeout`, `budget_exceeded`, atau `step_limit`. Satu CV dibatasi 80 ribu token,
150 detik, dan 8 putaran. Kalau penilaian multi-agent gagal, skor dari skill matching tetap dipakai dan alasannya
tampil di layar.

**Tampilan live:** dialog upload dan halaman kandidat menampilkan setiap agen saat berjalan (diperbarui tiap detik):
siapa yang sedang bekerja, skor dan kutipannya, kriteria yang dikembalikan, kritik dari panel, dan alasan berhenti.

### Saran AI saat menulis lowongan

Tombol **Suggest with AI** di form lowongan memanggil Gemini sekali dan memberi skill yang biasa diminta untuk posisi
itu (klik untuk menambah), draf deskripsi atau versi rapi dari draf recruiter (fakta di draf tidak diubah), serta
pengalaman dan kualifikasi yang umum. Tidak ada yang disimpan sampai recruiter memilihnya.

## Sebelum dan sesudah pembaruan Desember 2026

| | Sebelum (`61af16f`, Feb 2026) | Sesudah |
|---|---|---|
| Asal skor | Satu panggilan LLM langsung memberi angka 0–100 untuk kecocokan skill | Skor per kriteria (1–5) dengan bukti, digabung oleh kode dengan bobot lowongan |
| Yang dinilai | Skill (plus skor relevansi dari ringkasan) | Skill, pengalaman, kualitas CV, kecocokan pasar |
| Bukti | Tidak ada | Kutipan dari CV; kode memastikan kutipan itu benar-benar ada |
| Pemeriksaan diri | Tidak ada | Verifier, review panel 3 peran, judge, maksimal 2 revisi per kriteria |
| Bobot | Tidak bisa diatur | Per lowongan, bisa diubah tanpa menilai ulang |
| Yang dilihat recruiter | Status "processing" lalu skor akhir | Pipeline live per agen, alasan berhenti, kritik, dan bukti |
| Saat AI gagal | Jatuh ke pencocokan kata kunci (skor tetap 30 untuk relevansi) | Alasan gagal tercatat per agen; skor skill matching tetap dipakai |
| Panggilan Gemini per CV | 3 | ±13 (planner dan referensi pasar sekali per lowongan) |
| Menulis lowongan | Manual | Saran skill, draf deskripsi, kualifikasi |
| Login | Token base64 `userId:timestamp` yang bisa dipalsukan | JWT bertanda tangan 8 jam, login Google diverifikasi, data terisolasi per organisasi |
| Hosting | Panduan Railway | Render (Oregon) + Vercel + Neon + Upstash + Cloudflare R2, semua paket gratis |

Belum ada pengukuran akurasi pipeline ini terhadap penilaian manusia. Tes unit (`src/ai/*.test.ts`) memastikan
alur dan aturan berhentinya benar, tapi tidak mengukur apakah skornya tepat.

## Jalan di lokal

Butuh Node.js 20+, Docker, dan API key Gemini (https://aistudio.google.com/apikey).

```bash
npm install
docker-compose up -d                      # Postgres, Redis, MinIO
cp apps/api/.env.example apps/api/.env    # isi GEMINI_API_KEY
cp apps/web/.env.example apps/web/.env.local
npm run prisma:migrate
npm run dev:api                           # API + worker, port 3001
npm run dev:web                           # web, port 3000
```

`npm run dev` juga menyalakan `dev:worker`, sehingga worker jalan dua kali; cukup pakai `dev:api` dan `dev:web`.

Tes unit AI: `cd apps/api && npx tsx --test src/ai/*.test.ts`.

## Deploy (gratis)

| Komponen | Layanan | Catatan |
|---|---|---|
| API + worker (Docker) | Render, region **Oregon** | Tidur setelah 15 menit tanpa request; bangun ±1 menit. |
| Web | Vercel | `NEXT_PUBLIC_API_URL` = URL API Render. |
| PostgreSQL | Neon | Pakai connection string *direct* (tanpa `-pooler`): `prisma migrate deploy` butuh koneksi langsung. |
| Redis (BullMQ) | Upstash | Eviction harus mati (`noeviction`), kalau tidak job bisa hilang. URL diawali `rediss://`. |
| File CV | Cloudflare R2 | Bucket `cv-docs`, token API dengan izin Object Read & Write. |

**Region API harus Oregon (atau region US lain), jangan Singapore.** Gemini menolak semua panggilan dari IP
Render Singapore (`User location is not supported for the API use`), sehingga seluruh fitur AI gagal di sana.
Database di Singapore tidak masalah, hanya menambah ±170 ms per query.

Langkah singkat:

1. Siapkan Neon, Upstash, R2, dan API key Gemini; kumpulkan nilainya.
2. Render → **New Web Service** → repo ini, runtime Docker, region Oregon, health check path `/health`.
3. Isi environment variable di dashboard Render (jangan pernah di file yang di-commit):

   | Variabel | Nilai |
   |---|---|
   | `NODE_ENV` | `production` |
   | `GEMINI_MODEL` | `gemini-3.5-flash-lite` |
   | `GEMINI_API_KEY` | dari Google AI Studio |
   | `DATABASE_URL` | Neon, `postgresql://…neon.tech/neondb?sslmode=require` |
   | `REDIS_URL` | Upstash, `rediss://default:…@….upstash.io:6379` |
   | `S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` |
   | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | dari token R2 |
   | `S3_BUCKET` / `S3_REGION` / `S3_FORCE_PATH_STYLE` | `cv-docs` / `auto` / `true` |
   | `JWT_SECRET` | string acak panjang; sama dengan sebelumnya kalau pindah server, agar user tidak ter-logout |
   | `FRONTEND_URL` | URL web Vercel (satu-satunya origin yang diizinkan CORS) |
   | `GOOGLE_CLIENT_ID` | dari Google Cloud Console, sama dengan di web |

   `PORT` diisi Render sendiri. Migrasi database jalan otomatis saat container start.
4. Cek `https://<service>.onrender.com/health` → `{"ok":true}`.
5. Di Vercel set `NEXT_PUBLIC_API_URL`, `NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   lalu redeploy. Untuk login Google, tambahkan `https://<web>/api/auth/callback/google` sebagai redirect URI di
   Google Cloud Console.
6. Opsional: jadwal Upstash QStash `POST /health` tiap 10 menit agar API tidak tidur.

Pantau kuota: Gemini gratis punya batas per menit dan per hari (±13 panggilan per CV), dan Upstash gratis
500 ribu perintah per bulan.
