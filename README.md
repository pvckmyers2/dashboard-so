# Dashboard SO — Stock Opname vs Stock Sistem

Dashboard web statis (tanpa login) untuk membandingkan hasil hitung Stock Opname
dengan stock sistem. File di-upload di browser, perhitungan dilakukan di sisi klien,
hasilnya tersimpan di Supabase sehingga tetap tampil saat dibuka lagi besok.

## Cara pakai

1. Buka URL dashboard.
2. **Baseline stock (sekali saja):** upload file item bin location (`.xlsx`).
   Ini acuan perbandingan — tersimpan dan tidak perlu di-upload ulang besok.
3. **File hasil SO (berkali-kali sepanjang hari):** upload file PI\*.csv.
   Tiap file langsung dihitung dan disimpan sebagai **1 sesi** (append, bukan replace).
   Dashboard langsung ter-update — tidak perlu menunggu semua file lengkap.
4. Besok, buka lagi dashboard: baseline + semua sesi SO tetap tampil.
   Pakai filter **Tanggal SO** dan **Sesi** untuk melihat hari/sesi tertentu.

## Model data

- 1 baseline stock + N sesi SO per hari.
- Ringkasan gabungan per tanggal SO + daftar sesi per file + detail per item.
- Kunci pencocokan: `ProductName` di CSV (buang awalan huruf `C`, contoh
  `C400110377` → `400110377`) = `Item No.` di stock; `Location` di CSV =
  `Bin Code` di stock. Barcode **tidak** dipakai sebagai kunci.
- Status per baris: `COCOK` (qty sama), `LEBIH` (SO > sistem), `KURANG`
  (SO < sistem), `TIDAK ADA DI BIN` (item ada tapi tidak di bin itu),
  `ITEM TIDAK ADA` (item tidak ada di stock sama sekali).

## Yang disimpan di Supabase (dan yang tidak)

- Disimpan: baseline terkompresi (`so_stores`, key `baseline`), sesi SO
  (`so_sessions`: nama file, tanggal SO dari nama file PI, waktu upload,
  lokasi, inspector, ringkasan), hasil per baris (`so_results`).
- **Tidak disimpan utuh:** file mentah `.xlsx`/`.csv` — hanya hasil hitungannya
  + metadata. Ini keputusan sadar supaya penyimpanan tetap ringan.
- Project Supabase: sama dengan forecasting-lyra
  (`https://cuanypserdynogmdlqwg.supabase.co`), tetapi tabelnya terpisah
  (`so_*`) — data forecasting tidak tersentuh.
- Akses tanpa login memakai anon (publishable) key, dijaga RLS hanya untuk
  tabel `so_*` (lihat `supabase/schema.sql`).

## Setup Supabase (sekali saja)

1. Buka Supabase Dashboard → project forecasting-lyra → **SQL Editor**.
2. Paste isi `supabase/schema.sql` → **Run**.
3. Selesai — dashboard langsung bisa menyimpan dan membaca kembali.

## Pengembangan lokal

- `index.html` — tampilan (terang, kartu putih, aksen biru).
- `app.js` — logika hitung + simpan/baca Supabase. Fungsi hitung murni
  (`parseCSV`, `buildStockIndex`, `compareSession`, `computeSummary`)
  diekspos sebagai `window.DashboardSO` dan diuji Node di `test/so.test.cjs`.
- `supabase/config.js` — URL + anon key Supabase.
- `supabase/schema.sql` — tabel + RLS.
- Deploy: Vercel, static site (lihat `vercel.json`).

## Uji

```bash
node test/so.test.cjs   # memakai 5 file uji di ~/workspace/user/files/
```

Hasil yang diharapkan dari 5 file uji: Cocok 14, Lebih 5, Kurang 10,
1 item tidak ada di bin (400110377 di PL 13), 1 item tidak ada di stock (356700);
per lokasi LT2A 7/10 cocok, LT2F 5/10, LT2H 2/10, PL 13 0/1;
total qty SO 10.246 vs sistem di bin yang sama 9.568.
