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
