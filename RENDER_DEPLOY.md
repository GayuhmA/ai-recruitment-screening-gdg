# Deploy API ke Render (gratis): Neon + Upstash + Cloudflare R2

Pengganti Railway. API berjalan di Render; worker BullMQ ikut di proses yang sama (`server.ts` meng-import `worker.ts`).

| Komponen | Layanan | Paket gratis |
|---|---|---|
| API (Docker) | Render | 512 MB RAM, tidur setelah 15 menit tanpa request, bangun ±1 menit |
| PostgreSQL | Neon | ±0.5–1 GB per project, compute tidur setelah 5 menit |
| Redis (BullMQ) | Upstash | 256 MB, 500 ribu perintah/bulan |
| File CV | Cloudflare R2 | 10 GB, egress gratis |

Urutan: siapkan Neon, Upstash dan R2 dulu (kumpulkan nilainya), baru buat Blueprint di Render.

## 1. Neon (PostgreSQL)

1. Daftar di https://neon.tech → **New Project**, region **AWS Asia Pacific (Singapore)**.
2. Dashboard → **Connect** → matikan **Connection pooling**, lalu salin connection string-nya.
   Pakai yang *direct* (host tanpa `-pooler`), karena `start.sh` menjalankan `prisma migrate deploy` dan migrasi Prisma butuh koneksi langsung.
3. Nilai ini menjadi `DATABASE_URL`:
   ```
   postgresql://<user>:<password>@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
   ```

Tabel dibuat otomatis oleh `prisma migrate deploy` saat container pertama kali start.

## 2. Upstash (Redis)

1. Daftar di https://upstash.com → **Create Database**, region **ap-southeast-1 (Singapore)**.
2. Biarkan **Eviction** mati: BullMQ butuh `noeviction`, kalau tidak job bisa hilang.
3. Di halaman database, salin URL yang diawali `rediss://` (dua huruf s = TLS). Ini menjadi `REDIS_URL`:
   ```
   rediss://default:<password>@<nama>.upstash.io:6379
   ```

Pantau **Commands** di dashboard Upstash. Worker BullMQ terus mengirim perintah selama server menyala, jadi kuota 500 ribu/bulan bisa habis kalau server jarang tidur.

## 3. Cloudflare R2 (file CV)

1. Dashboard Cloudflare → **R2 Object Storage** → aktifkan R2. Cloudflare meminta metode pembayaran untuk mengaktifkan R2, tapi tidak ditagih selama di bawah 10 GB.
2. **Create bucket** → nama `cv-docs`, lokasi otomatis.
3. R2 → **Manage API tokens** → **Create API token** → izin **Object Read & Write**, batasi ke bucket `cv-docs`.
4. Salin tiga nilai yang muncul (secret hanya tampil sekali):
   - **Access Key ID** → `S3_ACCESS_KEY_ID`
   - **Secret Access Key** → `S3_SECRET_ACCESS_KEY`
   - **Endpoint** `https://<account-id>.r2.cloudflarestorage.com` → `S3_ENDPOINT`

## 4. Render (API)

1. Daftar di https://render.com dengan akun GitHub yang punya akses ke repo ini.
2. **New** → **Blueprint** → pilih repo ini. Render membaca `render.yaml` di root.
3. Render meminta nilai untuk env yang bertanda `sync: false`. Isi dari langkah 1–3 dan API key Gemini (https://aistudio.google.com/apikey).
4. **Apply**. Build pertama memakan beberapa menit.
5. Cek `https://ai-recruitment-api.onrender.com/health` (nama bisa berbeda) → harus `{"ok":true}`.
6. Arahkan frontend ke API baru: set `NEXT_PUBLIC_API_URL=https://<nama-service>.onrender.com` di hosting frontend, lalu redeploy frontend.

## Daftar environment variable

| Variabel | Nilai | Sumber |
|---|---|---|
| `NODE_ENV` | `production` | sudah diisi `render.yaml` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | sudah diisi `render.yaml` |
| `S3_BUCKET` | `cv-docs` | sudah diisi `render.yaml` |
| `S3_REGION` | `auto` | sudah diisi `render.yaml` |
| `S3_FORCE_PATH_STYLE` | `true` | sudah diisi `render.yaml` |
| `DATABASE_URL` | `postgresql://…neon.tech/neondb?sslmode=require` | Neon (langkah 1) |
| `REDIS_URL` | `rediss://default:…@….upstash.io:6379` | Upstash (langkah 2) |
| `S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` | R2 (langkah 3) |
| `S3_ACCESS_KEY_ID` | dari token R2 | R2 (langkah 3) |
| `S3_SECRET_ACCESS_KEY` | dari token R2 | R2 (langkah 3) |
| `GEMINI_API_KEY` | API key Google AI Studio | Google AI Studio |

`PORT` tidak perlu diisi: Render mengisinya sendiri dan `server.ts` membacanya.

Jangan tulis nilai rahasia ke file yang di-commit. Isi hanya di dashboard Render.
