# Terraloka — versi Vercel sederhana

Proyek ini hasil adaptasi dari `Terraloka_Revisi_9_Analisis_Spasial_Lengkap.zip`.
**Tampilan dan JavaScript dipertahankan**, serta semua API FastAPI dan sembilan jenis analisis spasial masih berada pada source code yang sama.

## Struktur yang diunggah ke GitHub

```text
Terraloka_Vercel_Sederhana/
├── public/                 ← halaman WebGIS HTML/CSS/JS, tanpa npm atau React
│   ├── index.html
│   ├── app.js, spatial.js, digitasi.js
│   └── berkas CSS + aset
├── app.py                  ← entrypoint FastAPI yang dikenali Vercel
├── backend/
│   ├── app/main.py         ← seluruh endpoint Terraloka
│   └── data/               ← arsip Shapefile asli + graph jalan
├── requirements.txt        ← dependencies Python
├── vercel.json              ← Vercel Functions + routing halaman
├── .env.example             ← daftar variabel (tidak berisi kredensial)
└── SETUP-VERCEL.ps1         ← mengisi database sekali saja
```

## Langkah deployment

1. Unggah **isi folder ini** ke root repo GitHub (bukan parent ZIP atau hanya folder `backend`).
2. Vercel → Add New Project → Import repo → **Root Directory `./`** (jangan `frontend`/`backend`). Framework **FastAPI / auto-detect**; jangan isi Build Command atau Output Directory. Pilih Python 3.12 bila diminta.
3. Buat PostgreSQL **dengan PostGIS** di layanan database eksternal, misalnya Neon. Database perlu koneksi yang bisa diakses Vercel. Aktifkan ekstensi `CREATE EXTENSION IF NOT EXISTS postgis;` menggunakan SQL Editor dengan role yang diizinkan.
4. Vercel → Project Settings → Environment Variables: isi `DATABASE_URL`, `JWT_SECRET` (≥32 karakter acak), `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD` (≥12 karakter unik), dan `TERRALOKA_SETUP_KEY` (≥24 karakter acak). Jangan commit nilai aslinya ke GitHub.
5. Deploy / Redeploy. Lihat `/` untuk tampilan situs, `/api/health` untuk pemeriksaan database. Jika database belum dikonfigurasi, **frontend tetap harus terbuka**, sementara API akan mengembalikan 503.
6. Buka `https://URL-ANDA.vercel.app/setup.html`, masukkan TERRALOKA_SETUP_KEY, klik **Setup akun dan 6 layer**. Tidak perlu PowerShell. Jika hanya ingin menguji login, klik **Setup akun saja** terlebih dahulu.
7. Setelah setup sukses, **hapus `TERRALOKA_SETUP_KEY` dari Vercel**, lalu Redeploy. Login menggunakan email dan password Superadmin yang Anda buat. Jangan memakai akun demo lama di publik.

## Perbaikan yang penting dari ZIP lokal

- **Tidak memulai koneksi/migrasi/impor besar saat cold start Vercel.** Penyebab error `FUNCTION_INVOCATION_FAILED` dari konfigurasi lama dihindari.
- Backend dan frontend satu proyek Vercel: `/` untuk HTML dan `/api/*` untuk FastAPI.
- Dapat dipakai tanpa Docker, Nginx, atau instalasi Node.
- Form login, digitasi, pencarian persil, unduhan data dan 9 analisis tetap memakai backend asli.
- Database PostGIS **tetap harus eksternal** karena Vercel Functions bukan server PostgreSQL yang menyimpan data secara permanen.

## Batasan hosting gratis yang tidak bisa dihapus hanya dengan memindah file

- Batas payload request/response Vercel Functions lazimnya **4,5 MB**. Ekspor/unggah layer yang melampaui batas dapat gagal HTTP 413; pecah data atau gunakan penyimpanan terpisah.
- Batas durasi Vercel Hobby dan sumber daya masih berlaku. Persil dan perhitungan kompleks dapat memerlukan optimasi database/kueri.
- Semua data asli tetap ada di ZIP, tetapi data hanya akan terlihat di website setelah proses setup/seed dan PostGIS berjalan.
- Jangan publikasikan informasi sensitif kepemilikan tanah tanpa otorisasi; pengguna yang mendaftar masih memiliki kemampuan membaca data persil sesuai perilaku sistem asal. Tinjau izin akses sebelum membuka registrasi untuk publik.

## Pemeriksaan

- `https://URL-ANDA.vercel.app/` → halaman beranda.
- `https://URL-ANDA.vercel.app/app.js` → aset JavaScript.
- `https://URL-ANDA.vercel.app/api/health` → status PostGIS dan schema_ready; 503 jika koneksi/ekstensi gagal.
- Login Superadmin → buka peta → lihat seluruh layer → uji 9 analisis dan format ekspor.

MIT license sumber desain dipertahankan dalam `FIRELENS_LICENSE.txt`.

**Penting:** Paket ini sudah disesuaikan dan diuji secara lokal pada level struktur/sintaks; deployment sungguhan, jalannya PostGIS cloud, dan uji integrasi semua fitur tetap perlu dilakukan di akun Vercel dan database milik Anda.
