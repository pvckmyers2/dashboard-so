-- Dashboard SO — migrasi ledger pemakaian stock zone MODA/TATYA
-- (BELUM diterapkan saat commit ini dibuat)
-- Jalankan sekali di Supabase Dashboard > SQL Editor > New query, lalu Run,
-- di project forecasting-lyra (sama seperti supabase/schema.sql dan
-- supabase/migration-export-status.sql).
-- Sampai migrasi ini dijalankan, Export CSV tetap mengunduh file dan status
-- export tetap tersimpan, tetapi pemakaian stock zone TIDAK bisa tercatat
-- (dashboard menampilkan peringatan) dan ketersediaan zone tidak berkurang.
-- Tabel ini TIDAK menyentuh tabel forecasting (fc_*) dan TIDAK mengubah data
-- sesi/baseline/hasil yang sudah ada.
--
-- Model data:
--   so_zone_allocations : 1 baris per alokasi pemakaian stock zone dalam satu
--   export. Tiap export baris LEBIH mengurangi stock zone item itu sebesar
--   selisihnya (koreksi bila ada perubahan; alokasi negatif = stock kembali).
--   location = bin SO baris itu (supaya koreksi per bin dihitung dari yang
--   pernah diambil bin itu). batch_id mengacu ke nomor batch export
--   (EXP-YYYYMMDD-NNN) di so_exports.
--   Yang bisa diambil DIJEPIT pada sisa stock zone item itu: bila zone 8 dan
--   selisih +63, yang terpakai 8, dan 55 sisanya tetap selisih — bukan diambil
--   dari ketiadaan.

create table if not exists public.so_zone_allocations (
  id bigint generated always as identity primary key,
  batch_id text not null,
  item_no text not null,
  location text not null default '',
  zone text not null default 'MODA/TATYA',
  qty numeric not null default 0,
  allocated_at timestamptz not null default now()
);

create index if not exists so_zone_allocations_batch_idx on public.so_zone_allocations (batch_id);
create index if not exists so_zone_allocations_item_idx on public.so_zone_allocations (item_no);
create index if not exists so_zone_allocations_item_bin_idx on public.so_zone_allocations (item_no, location);

alter table public.so_zone_allocations enable row level security;

-- Anon boleh baca + tulis tabel so_zone_allocations (dashboard tanpa login),
-- mengikuti pola so_*_anon_all di schema.sql.
drop policy if exists so_zone_allocations_anon_all on public.so_zone_allocations;
create policy so_zone_allocations_anon_all on public.so_zone_allocations
  for all to anon using (true) with check (true);

grant select, insert, update, delete on public.so_zone_allocations to anon;
