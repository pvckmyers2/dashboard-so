-- Dashboard SO — skema Supabase (project forecasting-lyra, tabel terpisah so_*)
-- Jalankan sekali di Supabase Dashboard > SQL Editor > New query, lalu Run.
-- Tabel ini TIDAK menyentuh tabel forecasting (fc_*) sama sekali.
--
-- Model data:
--   so_stores   : baseline stock (1 baris, key='baseline') — JSON terkompresi (gzip+base64)
--                 dari file item bin location, supaya dashboard bisa dibuka lagi tanpa upload ulang.
--   so_sessions : 1 baris per file SO yang masuk (append, bukan replace).
--   so_results  : hasil perbandingan per baris, mengacu ke so_sessions.
-- File mentah (xlsx/csv) TIDAK disimpan utuh — hanya baseline terkompresi + hasil hitungan + metadata.
--
-- Akses: tanpa login, pakai anon (publishable) key. Ini skema paling sederhana yang
-- disetujui Salim (dashboard dipakai internal, tanpa login pengguna). Anon key memang
-- dirancang untuk dipakai di frontend; yang membatasi akses adalah RLS di bawah ini
-- (hanya tabel so_* yang boleh dibaca/ditulis anon).

create table if not exists public.so_stores (
  key text primary key,
  file_name text not null,
  data_b64 text not null,
  compressed boolean not null default true,
  total_rows integer not null default 0,
  distinct_items integer not null default 0,
  distinct_bins integer not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists public.so_sessions (
  id uuid primary key,
  file_name text not null,
  so_date date not null,
  uploaded_at timestamptz not null default now(),
  inspector text not null default '',
  location text not null default '',
  row_count integer not null default 0,
  cocok integer not null default 0,
  lebih integer not null default 0,
  kurang integer not null default 0,
  tidak_ada_di_bin integer not null default 0,
  item_tidak_ada integer not null default 0,
  total_qty_so numeric not null default 0,
  total_qty_sistem numeric not null default 0
);

create table if not exists public.so_results (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.so_sessions(id) on delete cascade,
  item_no text not null,
  description text not null default '',
  barcode text not null default '',
  location text not null default '',
  inspector text not null default '',
  file_name text not null default '',
  qty_so numeric not null default 0,
  qty_sistem_bin numeric,
  selisih numeric,
  status text not null,
  qty_sistem_total numeric not null default 0,
  uom_sistem text not null default ''
);

create index if not exists so_results_session_idx on public.so_results (session_id);
create index if not exists so_sessions_date_idx on public.so_sessions (so_date, uploaded_at desc);

alter table public.so_stores enable row level security;
alter table public.so_sessions enable row level security;
alter table public.so_results enable row level security;

-- Anon boleh baca + tulis tabel so_* (dashboard tanpa login).
drop policy if exists so_stores_anon_all on public.so_stores;
create policy so_stores_anon_all on public.so_stores
  for all to anon using (true) with check (true);
drop policy if exists so_sessions_anon_all on public.so_sessions;
create policy so_sessions_anon_all on public.so_sessions
  for all to anon using (true) with check (true);
drop policy if exists so_results_anon_all on public.so_results;
create policy so_results_anon_all on public.so_results
  for all to anon using (true) with check (true);

grant select, insert, update, delete on public.so_stores to anon;
grant select, insert, update, delete on public.so_sessions to anon;
grant select, insert, update, delete on public.so_results to anon;
grant usage, select on sequence public.so_results_id_seq to anon;
