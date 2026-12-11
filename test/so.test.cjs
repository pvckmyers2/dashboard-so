// Uji logika Dashboard SO dengan 5 file asli (tanpa browser, tanpa Supabase).
// Mensimulasikan: baseline sekali -> 4 sesi SO masuk satu per satu (append) ->
// ringkasan gabungan -> simpan (serialisasi JSON) -> muat ulang -> angka harus sama.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execSync } = require('child_process');
const so = require('../app.js');

const DIR = '/home/hatch/workspace/user/files';
const STOCK = path.join(DIR, 'item_bin_location_111226.xlsx');
const CSV_FILES = [
  'PI20260629610-wul-PL.csv',
  'PI20261014002-RAH-LT2.csv',
  'PI20261116014-Rah-LT2.csv',
  'PI20261117018-Rah-LT2.csv',
];

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log('  OK  ' + name + ' = ' + JSON.stringify(actual)); }
  else { fail++; console.log('  GAGAL ' + name + ': dapat ' + JSON.stringify(actual) + ', harap ' + JSON.stringify(expected)); }
}

// 1. Baseline: dump baris xlsx via python (openpyxl) lalu bangun index
console.log('== 1. Baseline stock ==');
const stockJson = execSync(
  `python3 -c "import openpyxl, json; wb=openpyxl.load_workbook('${STOCK}', read_only=True, data_only=True); ws=wb['Sheet1']; print(json.dumps(list(ws.iter_rows(values_only=True))))"`,
  { maxBuffer: 64 * 1024 * 1024 }
).toString();
const stockRows = JSON.parse(stockJson);
const stock = so.buildStockIndex(stockRows);
check('total baris stock', stock.totalRows, 5445);
check('item unik stock', stock.distinctItems, 2991);
check('bin stock', stock.distinctBins, 448);
check('total qty stock', stock.totalQty, 870789.6);

// 2. Sesi masuk satu per satu (append)
console.log('== 2. Sesi SO masuk satu per satu (append) ==');
const sessions = [];
let allResults = [];
const expectedPerFile = {
  'PI20260629610-wul-PL.csv': { cocok: 0, lebih: 0, kurang: 0, tidakAdaDiBin: 1, itemTidakAda: 0 },
  'PI20261014002-RAH-LT2.csv': { cocok: 2, lebih: 3, kurang: 5, tidakAdaDiBin: 0, itemTidakAda: 0 },
  'PI20261116014-Rah-LT2.csv': { cocok: 5, lebih: 0, kurang: 5, tidakAdaDiBin: 0, itemTidakAda: 0 },
  'PI20261117018-Rah-LT2.csv': { cocok: 7, lebih: 2, kurang: 0, tidakAdaDiBin: 0, itemTidakAda: 1 },
};
for (const f of CSV_FILES) {
  const parsed = so.parseCSV(fs.readFileSync(path.join(DIR, f), 'utf8'));
  const out = so.compareSession(stock, parsed, f, '2026-12-11T10:00:00.000Z');
  out.session.id = 'sess-' + f;
  sessions.push(out.session);
  out.results.forEach((r) => { r.sessionId = out.session.id; allResults.push(r); });
  const exp = expectedPerFile[f];
  check(f + ' cocok', out.session.cocok, exp.cocok);
  check(f + ' lebih', out.session.lebih, exp.lebih);
  check(f + ' kurang', out.session.kurang, exp.kurang);
  check(f + ' tdk ada di bin', out.session.tidakAdaDiBin, exp.tidakAdaDiBin);
  check(f + ' item tdk ada', out.session.itemTidakAda, exp.itemTidakAda);
  check(f + ' tanggal SO', out.session.soDate, f.match(/PI(\d{4})(\d{2})(\d{2})/).slice(1).join('-'));
  // dashboard langsung ter-update setelah tiap sesi: total baris kumulatif
  check(f + ' total kumulatif', allResults.length, sessions.reduce((a, s) => a + s.rowCount, 0));
}

// 3. Ringkasan gabungan (semua tanggal)
console.log('== 3. Ringkasan gabungan ==');
const sum = so.computeSummary(allResults, stock);
check('total baris', sum.total, 31);
check('cocok', sum.cocok, 14);
check('lebih', sum.lebih, 5);
check('kurang', sum.kurang, 10);
check('tidak ditemukan', sum.tidakDitemukan, 2);
check('total qty SO', sum.totalQtySO, 10246);
check('total qty sistem di bin', sum.totalQtySistemBin, 9568);
check('item unik SO', sum.distinctSOItems, 30);

// per lokasi
const byLoc = {};
so.groupBy(allResults, (r) => r.location).forEach((g) => { byLoc[g.nama] = g.cocok; });
check('cocok LT2A', byLoc['LT2A'], 7);
check('cocok LT2F', byLoc['LT2F'], 5);
check('cocok LT2H', byLoc['LT2H'], 2);
check('cocok PL 13', byLoc['PL 13'], 0);

// kasus khusus
const pl = allResults.find((r) => r.file === 'PI20260629610-wul-PL.csv');
check('C400110377 -> 400110377, TIDAK ADA DI BIN', [pl.item, pl.status], ['400110377', 'TIDAK ADA DI BIN']);
const missing = allResults.find((r) => r.item === '356700');
check('356700 ITEM TIDAK ADA', missing.status, 'ITEM TIDAK ADA');
const biggest = allResults.filter((r) => r.selisih != null).sort((a, b) => Math.abs(b.selisih) - Math.abs(a.selisih)).slice(0, 4)
  .map((r) => r.item + ':' + r.selisih);
check('selisih terbesar', biggest, ['200807319:-332', '200807216:-145', '200457120:63', '400028909:-58']);

// tanggal SO berbeda-beda (4 tanggal) — filter per tanggal bekerja
const dates = [...new Set(sessions.map((s) => s.soDate))].sort();
check('jumlah tanggal SO', dates.length, 4);
const nov17 = allResults.filter((r) => r.sessionId === 'sess-PI20261117018-Rah-LT2.csv');
check('filter tgl 2026-11-17 total', so.computeSummary(nov17, stock).total, 10);

// 4. Simpan -> muat ulang (serialisasi JSON seperti ke Supabase) -> angka sama
console.log('== 4. Simpan & muat ulang (round-trip) ==');
const saved = JSON.stringify({ sessions, results: allResults });
const loaded = JSON.parse(saved);
const sum2 = so.computeSummary(loaded.results, stock);
check('setelah muat ulang cocok', sum2.cocok, 14);
check('setelah muat ulang kurang', sum2.kurang, 10);
check('setelah muat ulang total', sum2.total, 31);
check('sesi tersimpan', loaded.sessions.length, 4);

// 5. Baseline terkompresi (gzip+base64, format yang dipakai so_stores) bisa dibaca kembali
console.log('== 5. Baseline gzip round-trip ==');
const gz = zlib.gzipSync(JSON.stringify(stock.compactRows));
const b64 = gz.toString('base64');
const back = JSON.parse(zlib.gunzipSync(Buffer.from(b64, 'base64')).toString());
const stock2 = so.buildStockIndexFromCompact(back);
check('baseline gzip: baris', stock2.totalRows, 5445);
check('baseline gzip: item unik', stock2.distinctItems, 2991);
check('baseline gzip: ukuran b64 (KB)', Math.round(b64.length / 1024) < 400, true);

// 6. Semua Item Stock: semua item baseline + tanda Sudah/Belum di-SO
console.log('== 6. Semua Item Stock ==');
const stockList = so.buildStockItemList(stock, allResults, sessions);
check('semua item stock', stockList.length, 2991);
// 30 item unik SO, TETAPI 1 di antaranya (356700) tidak ada di stock,
// jadi yang bisa bertanda Sudah di daftar stock hanya 29.
check('sudah di-SO', stockList.filter((r) => r.sudahSO).length, 29);
check('belum di-SO', stockList.filter((r) => !r.sudahSO).length, 2962);
const sudah200387200 = stockList.find((r) => r.item === '200387200');
check('200387200 sudah di-SO', sudah200387200.sudahSO, true);
check('200387200 SO terakhir', [sudah200387200.lastSO.soDate, sudah200387200.lastSO.file, sudah200387200.lastSO.location, sudah200387200.lastSO.qtySO, sudah200387200.lastSO.qtySistemBin, sudah200387200.lastSO.selisih, sudah200387200.lastSO.status],
  ['2026-10-14', 'PI20261014002-RAH-LT2.csv', 'LT2H', 209, 209, 0, 'COCOK']);
check('200387200 total qty + bin', [sudah200387200.totalQty, sudah200387200.binCount], [218, 3]);
const belum24100 = stockList.find((r) => r.item === '24100');
check('24100 belum di-SO', [belum24100.sudahSO, belum24100.lastSO], [false, null]);
check('24100 total qty + bin', [belum24100.totalQty, belum24100.binCount], [17, 1]);
// item yang di-SO di 2 lokasi: SO terakhir = tanggal SO terbaru (LT2H 2026-10-14, bukan PL 13 2026-06-29)
const item400110377 = stockList.find((r) => r.item === '400110377');
check('400110377 sudah di-SO', item400110377.sudahSO, true);
check('400110377 SO terakhir LT2H', [item400110377.lastSO.soDate, item400110377.lastSO.location, item400110377.lastSO.qtySO, item400110377.lastSO.status],
  ['2026-10-14', 'LT2H', 142, 'KURANG']);
// lingkup filter: hanya sesi LT2A -> Sudah = 9 (10 baris, 1 item tidak ada di stock)
const lt2aResults = allResults.filter((r) => r.sessionId === 'sess-PI20261117018-Rah-LT2.csv');
const lt2aSessions = sessions.filter((s) => s.id === 'sess-PI20261117018-Rah-LT2.csv');
const lt2aList = so.buildStockItemList(stock, lt2aResults, lt2aSessions);
check('lingkup LT2A: sudah di-SO', lt2aList.filter((r) => r.sudahSO).length, 9);
check('lingkup LT2A: total tetap 2991', lt2aList.length, 2991);
// tanpa hasil SO -> semua Belum; tanpa stock -> daftar kosong
check('tanpa SO: sudah 0', so.buildStockItemList(stock, [], []).filter((r) => r.sudahSO).length, 0);
check('stock null -> daftar kosong', so.buildStockItemList(null, allResults, sessions), []);

// 7. Export CSV mengikuti filter tabel detail (status + lokasi + pencarian)
console.log('== 7. Export mengikuti filter tabel ==');
const kurang = so.filterDetailRows(allResults, { status: 'KURANG', location: '', query: '' });
check('filter status KURANG', kurang.length, 10);
check('filter KURANG semua berstatus KURANG', kurang.every((r) => r.status === 'KURANG'), true);
check('filter KURANG bukan 31 baris', kurang.length !== 31, true);
check('filter lokasi LT2H + KURANG', so.filterDetailRows(allResults, { status: 'KURANG', location: 'LT2H', query: '' }).length, 5);
check('filter cari 200807319', so.filterDetailRows(allResults, { status: '', location: '', query: '200807319' }).length, 1);
check('filter cari + status KURANG', so.filterDetailRows(allResults, { status: 'KURANG', location: '', query: '200807319' }).map((r) => r.item), ['200807319']);
check('tanpa filter = 31 baris', so.filterDetailRows(allResults, { status: '', location: '', query: '' }).length, 31);

// 8. Status Export: deteksi perubahan, nomor batch, kolom CSV
console.log('== 8. Status Export ==');
// Sesi sintetis: A (10:00) -> B (14:00) -> C (15:00), item+bin yang sama.
const sessA = { id: 'sess-A', fileName: 'PI20261211001-Rah-LT2.csv', soDate: '2026-12-11', uploadedAt: '2026-12-11T10:00:00.000Z' };
const sessB = { id: 'sess-B', fileName: 'PI20261211002-Rah-LT2.csv', soDate: '2026-12-11', uploadedAt: '2026-12-11T14:00:00.000Z' };
const sessC = { id: 'sess-C', fileName: 'PI20261211003-Rah-LT2.csv', soDate: '2026-12-11', uploadedAt: '2026-12-11T15:00:00.000Z' };
const expSessions = [sessA, sessB, sessC];
function expRow(sessionId, file, item, location, selisih, batchId) {
  return { sessionId, file, item, location, selisih, exportBatchId: batchId || null, exportedAt: batchId ? '2026-12-11T10:30:00.000Z' : null };
}
// Contoh dari diskusi: selisih -3 sudah di-export, hasil baru 0 -> koreksi +3.
// Dua grup terpisah: 200457120 (hasil baru selisih SAMA -> tetap SUDAH) dan
// 400028909 (hasil baru selisih BEDA -> Ada perubahan).
const expRows = [
  expRow('sess-A', 'PI20261211001-Rah-LT2.csv', '200457120', 'LT2H', -3, 'EXP-20261211-001'),
  expRow('sess-B', 'PI20261211002-Rah-LT2.csv', '200457120', 'LT2H', -3, null),
  expRow('sess-A', 'PI20261211001-Rah-LT2.csv', '400028909', 'LT2H', -3, 'EXP-20261211-001'),
  expRow('sess-C', 'PI20261211003-Rah-LT2.csv', '400028909', 'LT2H', 0, null),
  expRow('sess-A', 'PI20261211001-Rah-LT2.csv', '200387200', 'LT2H', 0, 'EXP-20261211-001'),
  expRow('sess-A', 'PI20261211001-Rah-LT2.csv', '999999999', 'LT2H', 5, null),
  expRow('sess-B', 'PI20261211002-Rah-LT2.csv', '200457120', 'LT2F', 5, null),
];
const ann = so.computeExportStatus(expRows, expSessions);
const key = (r) => so.exportRowKey(r);
check('baris yg di-export -> SUDAH', ann[key(expRows[0])].exportStatus, 'SUDAH');
check('baris yg di-export: selisih terakhir', ann[key(expRows[0])].lastExportedSelisih, -3);
check('hasil baru selisih SAMA -> tetap SUDAH', ann[key(expRows[1])].exportStatus, 'SUDAH');
check('hasil baru selisih sama: batch lama', ann[key(expRows[1])].exportBatchId, 'EXP-20261211-001');
check('hasil baru selisih BEDA -> Ada perubahan', ann[key(expRows[3])].exportStatus, 'BERUBAH');
check('perubahan: dulu -3 kini 0', ann[key(expRows[3])].lastExportedSelisih, -3);
check('perubahan: koreksi +3', ann[key(expRows[3])].koreksi, 3);
check('baris tanpa riwayat -> BELUM', ann[key(expRows[5])].exportStatus, 'BELUM');
check('bin lain tanpa riwayat -> BELUM', ann[key(expRows[6])].exportStatus, 'BELUM');
check('baris di-export sendiri -> SUDAH', ann[key(expRows[4])].exportStatus, 'SUDAH');
// Nomor batch berurutan per hari
check('batch pertama hari itu', so.nextBatchId([], '2026-12-11'), 'EXP-20261211-001');
check('batch berurutan', so.nextBatchId(['EXP-20261211-001', 'EXP-20261211-002'], '2026-12-11'), 'EXP-20261211-003');
check('hari baru mulai 001', so.nextBatchId(['EXP-20261211-002'], '2026-12-12'), 'EXP-20261212-001');
check('batch 009 -> 010', so.nextBatchId(['EXP-20261211-009', 'EXP-20261211-010'], '2026-12-11'), 'EXP-20261211-011');
// CSV export: kolom baru + isi koreksi
const sessById = { 'sess-A': sessA, 'sess-B': sessB, 'sess-C': sessC };
const annOf = (r) => ann[key(r)];
const csv = so.buildExportCSV(expRows, sessById, 'EXP-20261211-002', annOf);
const csvLines = csv.replace(/^\uFEFF/, '').split('\r\n');
check('CSV header kolom baru', csvLines[0].split(',').slice(-3), ['Export Batch', 'Selisih Terakhir di-Export', 'Koreksi']);
const cols = (line) => line.split(',');
check('CSV baris BERUBAH: batch + dulu -3 + koreksi 3', cols(csvLines[4]).slice(-3), ['EXP-20261211-002', '-3', '3']);
check('CSV export pertama: selisih terakhir + koreksi kosong', cols(csvLines[6]).slice(-3), ['EXP-20261211-002', '', '']);
check('CSV baris SUDAH ulang: selisih terakhir -3, koreksi kosong', cols(csvLines[1]).slice(-3), ['EXP-20261211-002', '-3', '']);
// Filter status export (dipakai renderTable + exportCSV)
const withStatus = expRows.map((r) => Object.assign({}, r, { exportStatus: ann[key(r)].exportStatus }));
check('filter Ada perubahan', so.filterDetailRows(withStatus, { exportStatus: 'BERUBAH' }).length, 1);
check('filter Sudah di-export', so.filterDetailRows(withStatus, { exportStatus: 'SUDAH' }).length, 4);
check('filter Belum di-export', so.filterDetailRows(withStatus, { exportStatus: 'BELUM' }).length, 2);
check('filter export via fungsi', so.filterDetailRows(expRows, { exportStatus: 'BERUBAH', exportStatusOf: (r) => ann[key(r)].exportStatus }).length, 1);
// Data asli (31 baris, belum ada yang di-export) -> semua BELUM
const realAnn = so.computeExportStatus(allResults, sessions);
const realBelum = allResults.filter((r) => realAnn[so.exportRowKey(r)].exportStatus === 'BELUM').length;
check('data asli: semua BELUM di-export', realBelum, 31);
check('data asli: SUDAH 0', allResults.filter((r) => realAnn[so.exportRowKey(r)].exportStatus === 'SUDAH').length, 0);

// 6. Reset / Hapus Semua Data (hanya logika — TIDAK menghapus Supabase)
console.log('== 6. Reset hapus semua data ==');
const resetTargets = so.resetTableTargets();
check('reset: 4 tabel', resetTargets.length, 4);
check('reset: urutan tabel', resetTargets.map((t) => t.table), ['so_results', 'so_sessions', 'so_stores', 'so_exports']);
check('reset: tidak ada tabel fc_*', resetTargets.some((t) => t.table.indexOf('fc_') === 0), false);
check('reset: kolom filter so_results', resetTargets[0].column, 'session_id');
check('reset: kolom filter so_sessions', resetTargets[1].column, 'id');
check('reset: kolom filter so_stores', resetTargets[2].column, 'key');
check('reset: kolom filter so_exports', resetTargets[3].column, 'batch_id');
const fullState = { baseline: { totalRows: 5445, distinctItems: 2991 }, sessions: sessions, resultCount: allResults.length, exportBatches: ['EXP-20261211-001', 'EXP-20261211-002'] };
const rs = so.buildResetSummary(fullState);
check('reset: baseline ada', rs.baselineAda, true);
check('reset: baris baseline', rs.baselineBaris, 5445);
check('reset: item baseline', rs.baselineItem, 2991);
check('reset: jumlah sesi', rs.sesiCount, 4);
check('reset: jumlah hasil', rs.hasilCount, 31);
check('reset: jumlah export', rs.exportCount, 2);
const rsText = so.resetConfirmText(rs);
check('reset: teks konfirmasi berisi 5.445', rsText.indexOf('5.445') !== -1, true);
check('reset: teks konfirmasi berisi 4 sesi', rsText.indexOf('4 sesi') !== -1, true);
check('reset: teks konfirmasi berisi 31 baris', rsText.indexOf('31 baris') !== -1, true);
check('reset: teks konfirmasi berisi 2 batch', rsText.indexOf('2 batch') !== -1, true);
check('reset: teks konfirmasi berisi tidak bisa dibatalkan', rsText.indexOf('TIDAK BISA DIBATALKAN') !== -1, true);
const rsEmpty = so.buildResetSummary({ baseline: null, sessions: [], resultCount: 0, exportBatches: [] });
check('reset: kosong baseline tidak ada', rsEmpty.baselineAda, false);
check('reset: kosong 0 sesi', rsEmpty.sesiCount, 0);
check('reset: kosong 0 hasil', rsEmpty.hasilCount, 0);
check('reset: kosong 0 export', rsEmpty.exportCount, 0);
check('reset: teks kosong baseline tidak ada', so.resetConfirmText(rsEmpty).indexOf('tidak ada') !== -1, true);
check('reset: error tabel tidak ada (kode 42P01)', so.isMissingTableError({ code: '42P01', message: 'relation "public.so_exports" does not exist' }), true);
check('reset: error tabel tidak ada (pesan)', so.isMissingTableError({ message: 'relation "public.so_exports" does not exist' }), true);
check('reset: error lain bukan tabel hilang', so.isMissingTableError({ code: '42501', message: 'permission denied' }), false);
check('reset: tanpa error bukan tabel hilang', so.isMissingTableError(null), false);

console.log(`\nHasil: ${pass} lolos, ${fail} gagal`);
process.exit(fail ? 1 : 0);
