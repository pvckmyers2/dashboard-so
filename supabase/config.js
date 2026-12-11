// Dashboard SO — konfigurasi Supabase.
// Memakai project Supabase yang sama dengan forecasting-lyra (milik Salim),
// tetapi tabelnya TERPISAH khusus SO (so_*) — data forecasting tidak tersentuh.
// Publishable/anon key aman di frontend: akses dijaga Row Level Security (lihat supabase/schema.sql).
// Tanpa login: anon key dipakai untuk baca/tulis tabel so_* saja.
window.SO_CONFIG = {
  SUPABASE_URL: "https://cuanypserdynogmdlqwg.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_EQuSFln8SmlqhTx44Pp8Jg_aMZnhEOE"
};
