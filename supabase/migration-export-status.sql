-- Dashboard SO — migrasi Status Export (BELUM diterapkan saat commit ini dibuat)
-- Jalankan sekali di Supabase Dashboard > SQL Editor > New query, lalu Run,
-- di project forecasting-lyra (sama seperti supabase/schema.sql).
-- Sampai migrasi ini dijalankan, Export CSV tetap mengunduh file seperti biasa,
-- tetapi status export TIDAK bisa tersimpan permanen dan dashboard menampilkan
-- peringatan "File terunduh, tetapi status export gagal tersimpan".
-- Tabel ini TIDAK menyentuh tabel forecasting (fc_*) dan TIDAK mengubah data
-- sesi/baseline yang sudah ada (baris so_results lama tampil sebagai
-- "Belum di-export" karena kolom barunya NULL).
--
-- Model data:
--   so_exports : 1 baris per export (batch). batch_id = EXP-YYYYMMDD-NNN.
--   so_results : 2 kolom baru — export_batch_id + exported_at — menandai
--                batch terakhir yang mengekspor baris itu (NULL = belum pernah).

create table if not exists public.so_exports (
  batch_id text primary key,
  exported_at timestamptz not null default now(),
  row_count integer not null default 0,
  file_names text not null default ''
);

alter table public.so_results add column if not exists export_batch_id text;
alter table public.so_results add column if not exists exported_at timestamptz;

create index if not exists so_results_export_idx on public.so_results (export_batch_id);

alter table public.so_exports enable row level security;

-- Anon boleh baca + tulis tabel so_exports (dashboard tanpa login),
-- mengikuti pola so_*_anon_all di schema.sql.
drop policy if exists so_exports_anon_all on public.so_exports;
create policy so_exports_anon_all on public.so_exports
  for all to anon using (true) with check (true);

grant select, insert, update, delete on public.so_exports to anon;
