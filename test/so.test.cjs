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
check('total qty stock (Quantity - Pick Qty)', Math.round(stock.totalQty * 10) / 10, 860063);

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
check('total qty sistem di bin', sum.totalQtySistemBin, 9552);
check('item unik SO', sum.distinctSOItems, 30);

// per lokasi
const byLoc = {};
so.groupBy(allResults, (r) => r.location).forEach((g) => { byLoc[g.nama] = g.cocok; });
check('cocok LT2A', byLoc['LT2A'], 7);
check('cocok LT2F', byLoc['LT2F'], 5);
check('cocok LT2H', byLoc['LT2H'], 2);
check('cocok PL13 (lokasi PL 13 ternormalisasi)', byLoc['PL13'], 0);

// kasus khusus
const pl = allResults.find((r) => r.file === 'PI20260629610-wul-PL.csv');
check('C400110377 -> 400110377, TIDAK ADA DI BIN', [pl.item, pl.status], ['400110377', 'TIDAK ADA DI BIN']);
const missing = allResults.find((r) => r.item === '356700');
check('356700 ITEM TIDAK ADA', missing.status, 'ITEM TIDAK ADA');
const biggest = allResults.filter((r) => r.selisih != null).sort((a, b) => Math.abs(b.selisih) - Math.abs(a.selisih)).slice(0, 4)
  .map((r) => r.item + ':' + r.selisih);
check('selisih terbesar', biggest, ['200807319:-332', '200807216:-143', '200457120:65', '400028909:-58']);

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
check('filter inspector Rahma 1 = 10 baris', so.filterDetailRows(allResults, { inspectors: ['Rahma 1'] }).length, 10);
check('filter inspector 2 orang = 20 baris', so.filterDetailRows(allResults, { inspectors: ['Rahma 1', 'Rahma 12'] }).length, 20);
check('filter inspector tidak ada = 0 baris', so.filterDetailRows(allResults, { inspectors: ['Tidak Ada'] }).length, 0);
check('filter inspector + status KURANG (RAHMA1) = 5 baris', so.filterDetailRows(allResults, { status: 'KURANG', inspectors: ['RAHMA1'] }).length, 5);
check('filter inspector wulan dan linda = 1 baris', so.filterDetailRows(allResults, { inspectors: ['wulan dan linda'] }).length, 1);
check('label inspector: tidak pilih = Semua inspector', so.inspectorFilterLabel([]), 'Semua inspector');
check('label inspector: 1 orang = namanya', so.inspectorFilterLabel(['Rahma 1']), 'Rahma 1');
check('label inspector: 2 orang = 2 inspector', so.inspectorFilterLabel(['Rahma 1', 'Rahma 12']), '2 inspector');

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
check('CSV header kolom baru', csvLines[0].split(',').slice(-4), ['Export Batch', 'Selisih Terakhir di-Export', 'Koreksi', 'Selisih vs Sistem']);
const cols = (line) => line.split(',');
check('CSV baris BERUBAH: batch + dulu -3 + koreksi 3 + vs sistem 0', cols(csvLines[4]).slice(-4), ['EXP-20261211-002', '-3', '3', '0']);
check('CSV export pertama: selisih terakhir + koreksi kosong, vs sistem 5', cols(csvLines[6]).slice(-4), ['EXP-20261211-002', '', '', '5']);
check('CSV baris SUDAH ulang: selisih terakhir -3, koreksi kosong, vs sistem -3', cols(csvLines[1]).slice(-4), ['EXP-20261211-002', '-3', '', '-3']);
// Kolom Selisih (indeks 9) = angka yg aman diproses ERP ke stok bin saat ini:
// BERUBAH -> koreksi saja; SUDAH ulang -> 0; export pertama -> selisih penuh.
check('CSV Selisih BERUBAH = koreksi +3 (bukan 0)', cols(csvLines[4])[9], '3');
check('CSV Selisih SUDAH ulang = 0 (tidak dobel)', cols(csvLines[1])[9], '0');
check('CSV Selisih hitungan ulang sama = 0', cols(csvLines[2])[9], '0');
check('CSV Selisih export pertama = penuh 5', cols(csvLines[6])[9], '5');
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
check('reset: 5 tabel', resetTargets.length, 5);
check('reset: urutan tabel', resetTargets.map((t) => t.table), ['so_results', 'so_sessions', 'so_stores', 'so_exports', 'so_zone_allocations']);
check('reset: tidak ada tabel fc_*', resetTargets.some((t) => t.table.indexOf('fc_') === 0), false);
check('reset: kolom filter so_results', resetTargets[0].column, 'session_id');
check('reset: kolom filter so_sessions', resetTargets[1].column, 'id');
check('reset: kolom filter so_stores', resetTargets[2].column, 'key');
check('reset: kolom filter so_exports', resetTargets[3].column, 'batch_id');
check('reset: kolom filter so_zone_allocations', resetTargets[4].column, 'batch_id');
const fullState = { baseline: { totalRows: 5445, distinctItems: 2991 }, sessions: sessions, resultCount: allResults.length, exportBatches: ['EXP-20261211-001', 'EXP-20261211-002'], zoneAllocations: [{ item: '200457120', qty: 63 }, { item: '200457120', qty: -43 }] };
const rs = so.buildResetSummary(fullState);
check('reset: baseline ada', rs.baselineAda, true);
check('reset: baris baseline', rs.baselineBaris, 5445);
check('reset: item baseline', rs.baselineItem, 2991);
check('reset: jumlah sesi', rs.sesiCount, 4);
check('reset: jumlah hasil', rs.hasilCount, 31);
check('reset: jumlah export', rs.exportCount, 2);
check('reset: jumlah alokasi zone', rs.zoneCount, 2);
const rsText = so.resetConfirmText(rs);
check('reset: teks konfirmasi berisi 5.445', rsText.indexOf('5.445') !== -1, true);
check('reset: teks konfirmasi berisi 4 sesi', rsText.indexOf('4 sesi') !== -1, true);
check('reset: teks konfirmasi berisi 31 baris', rsText.indexOf('31 baris') !== -1, true);
check('reset: teks konfirmasi berisi 2 batch', rsText.indexOf('2 batch') !== -1, true);
check('reset: teks konfirmasi berisi 2 alokasi', rsText.indexOf('2 alokasi') !== -1, true);
check('reset: teks konfirmasi berisi tidak bisa dibatalkan', rsText.indexOf('TIDAK BISA DIBATALKAN') !== -1, true);
const rsEmpty = so.buildResetSummary({ baseline: null, sessions: [], resultCount: 0, exportBatches: [], zoneAllocations: [] });
check('reset: kosong baseline tidak ada', rsEmpty.baselineAda, false);
check('reset: kosong 0 sesi', rsEmpty.sesiCount, 0);
check('reset: kosong 0 hasil', rsEmpty.hasilCount, 0);
check('reset: kosong 0 export', rsEmpty.exportCount, 0);
check('reset: kosong 0 alokasi zone', rsEmpty.zoneCount, 0);
check('reset: teks kosong baseline tidak ada', so.resetConfirmText(rsEmpty).indexOf('tidak ada') !== -1, true);
check('reset: error tabel tidak ada (kode 42P01)', so.isMissingTableError({ code: '42P01', message: 'relation "public.so_exports" does not exist' }), true);
check('reset: error tabel tidak ada (pesan)', so.isMissingTableError({ message: 'relation "public.so_exports" does not exist' }), true);
check('reset: error tabel zone tidak ada', so.isMissingTableError({ message: 'relation "public.so_zone_allocations" does not exist' }, 'so_zone_allocations'), true);
check('reset: error tabel lain bukan tabel zone', so.isMissingTableError({ message: 'relation "public.so_exports" does not exist' }, 'so_zone_allocations'), false);
check('reset: error lain bukan tabel hilang', so.isMissingTableError({ code: '42501', message: 'permission denied' }), false);
check('reset: tanpa error bukan tabel hilang', so.isMissingTableError(null), false);

// 9. Baseline 2 PT (Lyra + MNH): pemetaan kolom nama, gabung, hitung ulang
console.log('== 9. Baseline 2 PT (Lyra + MNH) ==');
const MNH_STOCK = path.join(DIR, 'item_bin_location_mnh_111226.xlsx');
const mnhRows = JSON.parse(execSync(
  `python3 -c "import openpyxl, json; wb=openpyxl.load_workbook('${MNH_STOCK}', read_only=True, data_only=True); ws=wb['Sheet1']; print(json.dumps(list(ws.iter_rows(values_only=True))))"`,
  { maxBuffer: 64 * 1024 * 1024 }
).toString());
const mnh = so.buildStockIndex(mnhRows);
const lyr = stock; // baseline lama = file Lyra (item_bin_location_111226.xlsx)
// MNH: urutan kolom BERBEDA dari Lyra (Unit of Measure Code sebelum Zone Code).
// Bila parser membaca berdasarkan posisi, Bin Code akan terbaca sebagai Zone Code
// (SENTUL) sehingga distinctBins = 1. Pemetaan berdasarkan nama kolom harus benar:
check('MNH total baris', mnh.totalRows, 1762);
check('MNH item unik', mnh.distinctItems, 1468);
check('MNH bin (bukan zona)', mnh.distinctBins, 124);
check('MNH total qty (Quantity - Pick Qty)', Math.round(mnh.totalQty * 10) / 10, 27469);
check('MNH 851600/PA23 = 5', mnh.byBin['851600|PA23'], 5);
check('MNH F0630/ACC16 = 19', mnh.byBin['F0630|ACC16'], 19);
check('Lyra 851600/PA23 = 410', lyr.byBin['851600|PA23'], 410);
check('Lyra 400110377/LT2H = 149', lyr.byBin['400110377|LT2H'], 149);
check('MNH tidak punya 400110377', Object.prototype.hasOwnProperty.call(mnh.byItem, '400110377'), false);

// Gabung Lyra + MNH
const merged = so.mergeStockIndexes({ Lyra: lyr, MNH: mnh });
check('gabung total baris', merged.totalRows, 7207);
check('gabung item unik', merged.distinctItems, 4363);
check('gabung bin unik', merged.distinctBins, 504);
check('gabung total qty', Math.round(merged.totalQty * 10) / 10, 887532);
check('gabung PT', merged.pts, ['Lyra', 'MNH']);
check('gabung 851600/PA23 = 415', merged.byBin['851600|PA23'], 415);
check('gabung 851600/PA23 rincian', merged.byBinPT['851600|PA23'], { Lyra: 410, MNH: 5 });
check('gabung F0630/ACC16 = 21', merged.byBin['F0630|ACC16'], 21);
check('gabung F0630/ACC16 rincian', merged.byBinPT['F0630|ACC16'], { Lyra: 2, MNH: 19 });
check('gabung 400110377 total = 986', merged.byItem['400110377'].total, 986);
check('gabung 400110377 rincian total', merged.byItemPT['400110377'], { Lyra: 986 });
const overlapPairs = Object.keys(merged.byBinPT).filter((k) => merged.byBinPT[k].Lyra != null && merged.byBinPT[k].MNH != null);
check('pasangan overlap tepat 15', overlapPairs.length, 15);
// Hanya satu PT (dashboard tetap jalan)
const onlyLyra = so.mergeStockIndexes({ Lyra: lyr, MNH: null });
check('hanya Lyra: baris', onlyLyra.totalRows, 5445);
check('hanya Lyra: item', onlyLyra.distinctItems, 2991);
check('hanya Lyra: PT', onlyLyra.pts, ['Lyra']);
check('hanya Lyra: tanpa rincian MNH', onlyLyra.byBinPT['851600|PA23'], { Lyra: 410 });
const onlyMnh = so.mergeStockIndexes({ Lyra: null, MNH: mnh });
check('hanya MNH: baris', onlyMnh.totalRows, 1762);
check('hanya MNH: PT', onlyMnh.pts, ['MNH']);
check('gabung kosong', so.mergeStockIndexes({ Lyra: null, MNH: null }).totalRows, 0);
check('gabung kosong item 0', so.mergeStockIndexes({ Lyra: null, MNH: null }).distinctItems, 0);
// Jalur simpan Supabase: compactRows -> buildStockIndexFromCompact -> gabung
const merged2 = so.mergeStockIndexes({ Lyra: so.buildStockIndexFromCompact(lyr.compactRows), MNH: so.buildStockIndexFromCompact(mnh.compactRows) });
check('round-trip compact: 851600/PA23 = 415', merged2.byBin['851600|PA23'], 415);
check('round-trip compact: item unik', merged2.distinctItems, 4363);

// Format rincian PT
check('format 415 (Lyra 410 + MNH 5)', so.formatQtyPT(415, { Lyra: 410, MNH: 5 }), '415 (Lyra 410 + MNH 5)');
check('format 149 (Lyra 149)', so.formatQtyPT(149, { Lyra: 149 }), '149 (Lyra 149)');
check('format tanpa rincian', so.formatQtyPT(0, {}), '0');
check('format tanpa rincian (null)', so.formatQtyPT(7, null), '7');
check('rincian PT kosong', so.formatPTBreakdown({}), '');
check('rincian PT satu', so.formatPTBreakdown({ MNH: 5 }), 'MNH 5');
check('rincian PT dua', so.formatPTBreakdown({ Lyra: 410, MNH: 5 }), 'Lyra 410 + MNH 5');

// PT per baris + filter PT pada 31 baris SO yang sudah ada
const ptOfMerged = (r) => so.stockPTsForRow(r, merged);
check('PT baris 851600/PA23', so.stockPTsForRow({ item: '851600', location: 'PA23' }, merged), ['Lyra', 'MNH']);
check('PT baris 200387200/LT2H', so.stockPTsForRow({ item: '200387200', location: 'LT2H' }, merged), ['Lyra']);
check('PT baris 400110377/PL 13 (tanpa PT)', so.stockPTsForRow({ item: '400110377', location: 'PL 13' }, merged), []);
check('PT baris 356700/LT2A (tanpa PT)', so.stockPTsForRow({ item: '356700', location: 'LT2A' }, merged), []);
check('filter PT Lyra = 29 baris', so.filterDetailRows(allResults, { pt: 'Lyra', ptOf: ptOfMerged }).length, 29);
check('filter PT MNH = 0 baris', so.filterDetailRows(allResults, { pt: 'MNH', ptOf: ptOfMerged }).length, 0);
check('filter PT kosong = 31 baris', so.filterDetailRows(allResults, { pt: '', ptOf: ptOfMerged }).length, 31);
check('filter PT Lyra + KURANG', so.filterDetailRows(allResults, { status: 'KURANG', pt: 'Lyra', ptOf: ptOfMerged }).length, 10);

// Hitung ulang sesi lama terhadap baseline gabungan
const reRows = allResults.map((r) => Object.assign({}, r));
const reSessions = sessions.map((s) => Object.assign({}, s));
so.recomputeAllResults(reRows, reSessions, merged);
const re319 = reRows.find((r) => r.item === '200807319');
check('hitung ulang 200807319 total 1480 -> 1537', re319.qtySistemTotal, 1537);
check('hitung ulang 200807319 status tetap KURANG', re319.status, 'KURANG');
check('hitung ulang 200807319 selisih tetap -332', re319.selisih, -332);
const rePL = reRows.find((r) => r.item === '400110377' && r.location === 'PL13');
check('hitung ulang 400110377/PL 13 tetap TIDAK ADA DI BIN', rePL.status, 'TIDAK ADA DI BIN');
check('hitung ulang 400110377/PL 13 total tetap 986', rePL.qtySistemTotal, 986);
const reSum = so.computeSummary(reRows, merged);
check('hitung ulang ringkasan cocok tetap 14', reSum.cocok, 14);
check('hitung ulang ringkasan kurang tetap 10', reSum.kurang, 10);
check('hitung ulang ringkasan total 31', reSum.total, 31);
// recomputeResultRow satu baris (dipakai saat baseline berubah)
const oneRow = { item: '200807319', location: 'LT2H', qtySO: 671, qtySistemBin: 1003, qtySistemTotal: 1480, selisih: -332, status: 'KURANG' };
so.recomputeResultRow(oneRow, merged);
check('recompute satu baris total', oneRow.qtySistemTotal, 1537);
check('recompute satu baris status', oneRow.status, 'KURANG');
// recomputeSessionSummaries
const sessLT2H = reSessions.find((s) => s.id === 'sess-PI20261014002-RAH-LT2.csv');
check('recompute sesi LT2H cocok', sessLT2H.cocok, 2);
check('recompute sesi LT2H kurang', sessLT2H.kurang, 5);
check('recompute sesi LT2H total qty sistem', sessLT2H.totalQtySistemBin, 2235);

// Semua Item Stock dengan baseline gabungan
const mergedList = so.buildStockItemList(merged, allResults, sessions);
check('semua item gabungan', mergedList.length, 4363);
check('gabungan sudah di-SO tetap 29', mergedList.filter((r) => r.sudahSO).length, 29);
check('gabungan belum di-SO', mergedList.filter((r) => !r.sudahSO).length, 4334);
const item851600 = mergedList.find((r) => r.item === '851600');
check('851600 total gabungan', item851600.totalQty, 424); // Lyra 419 (PA23 410 + RDH23 9) + MNH 5
check('851600 PT', item851600.pts, ['Lyra', 'MNH']);
check('851600 totalPT', item851600.totalPT, { Lyra: 419, MNH: 5 });
const item319 = mergedList.find((r) => r.item === '200807319');
check('200807319 total gabungan', item319.totalQty, 1537);

// Export CSV: kolom rincian PT
const csvPtOf = (r) => ({
  bin: merged.byBinPT[r.item + '|' + r.location] || null,
  total: merged.byItemPT[r.item] || null,
});
const csvMerged = so.buildExportCSV(allResults, sessById, 'EXP-20261211-003', (r) => ({ exportStatus: 'BELUM', lastExportedSelisih: null, koreksi: null }), csvPtOf);
const csvMergedLines = csvMerged.replace(/^\uFEFF/, '').split('\r\n');
check('CSV header ada Rincian PT di Bin', csvMergedLines[0].indexOf('Rincian PT di Bin') !== -1, true);
check('CSV header ada Rincian PT Total', csvMergedLines[0].indexOf('Rincian PT Total') !== -1, true);
check('CSV header 4 kolom terakhir tetap', csvMergedLines[0].split(',').slice(-4), ['Export Batch', 'Selisih Terakhir di-Export', 'Koreksi', 'Selisih vs Sistem']);
const line319 = csvMergedLines.find((l) => l.indexOf('200807319') === 0);
check('CSV 200807319 rincian total Lyra 1.480 + MNH 57', line319.indexOf('Lyra 1.480 + MNH 57') !== -1, true);
const linePL = csvMergedLines.find((l) => l.indexOf('400110377') === 0 && l.indexOf('PL13') !== -1);
check('CSV 400110377/PL 13 rincian total Lyra 986', linePL.indexOf('Lyra 986') !== -1, true);

// 10. Keterangan + ledger stock zone MODA/TATYA (2 file zone: Lyra + MNH)
console.log('== 10. Keterangan + ledger zone MODA/TATYA ==');
// File SENTUL yang baru diberi nama eksplisit identik (md5) dengan file yang
// sudah dipakai sebagai baseline — jadi baseline yang sekarang tidak berubah.
const md5s = execSync(`md5sum ${path.join(DIR, 'item_bin_location_lyra_111226_SENTUL.xlsx')} ${STOCK} ${path.join(DIR, 'item_bin_location_mnh_111226_SENTUL.xlsx')} ${MNH_STOCK}`).toString().trim().split('\n').map((l) => l.split(' ')[0]);
check('file Lyra SENTUL identik baseline lama (md5)', md5s[0], md5s[1]);
check('file MNH SENTUL identik file MNH lama (md5)', md5s[2], md5s[3]);
// Muat kedua file zone asli (read-only) via openpyxl, seperti MNH di bagian 9.
function loadXlsxRows(p) {
  return JSON.parse(execSync(
    `python3 -c "import openpyxl, json; wb=openpyxl.load_workbook('${p}', read_only=True, data_only=True); ws=wb['Sheet1']; print(json.dumps(list(ws.iter_rows(values_only=True))))"`,
    { maxBuffer: 128 * 1024 * 1024 }
  ).toString());
}
const ztLyraRows = loadXlsxRows(path.join(DIR, 'item_bin_location_lyra_111226_MODA_TATYA.xlsx'));
const ztMnhRows = loadXlsxRows(path.join(DIR, 'item_bin_location_mnh_111226_MODA_TATYA.xlsx'));
const ztLyra = so.buildStockIndex(ztLyraRows);
const ztMnh = so.buildStockIndex(ztMnhRows);
// MNH MODA_TATYA urutan kolomnya BERBEDA dari Lyra — bila parser membaca
// berdasarkan posisi, Bin Code terbaca sebagai Zone Code sehingga bin = 1.
check('zone Lyra total baris', ztLyra.totalRows, 6455);
check('zone Lyra item unik', ztLyra.distinctItems, 2893);
check('zone Lyra bin', ztLyra.distinctBins, 473);
check('zone Lyra total qty (Quantity - Pick Qty)', Math.round(ztLyra.totalQty * 100) / 100, 1519648.25);
check('zone Lyra zonanya MODA/TATYA', so.distinctZoneCodes(ztLyraRows).sort(), ['MODA', 'TATYA']);
check('zone MNH total baris', ztMnh.totalRows, 1909);
check('zone MNH item unik', ztMnh.distinctItems, 1632);
check('zone MNH bin (bukan zona)', ztMnh.distinctBins, 206);
check('zone MNH total qty (Quantity - Pick Qty)', Math.round(ztMnh.totalQty * 100) / 100, 23242);
check('zone MNH zonanya MODA/TATYA', so.distinctZoneCodes(ztMnhRows).sort(), ['MODA', 'TATYA']);
// Gabung zone Lyra + MNH (sama seperti baseline: jumlah per item+bin, rincian PT)
const zoneMerged = so.mergeStockIndexes({ Lyra: ztLyra, MNH: ztMnh });
check('zone gabung total baris', zoneMerged.totalRows, 8364);
check('zone gabung item unik', zoneMerged.distinctItems, 3772);
check('zone gabung bin unik', zoneMerged.distinctBins, 522);
check('zone gabung total qty', Math.round(zoneMerged.totalQty * 100) / 100, 1542890.25);
// Ketersediaan zone untuk 5 baris LEBIH yang ada sekarang (cek induk):
// 200457120 butuh +65; zone-nya Quantity 8 Pick 8 -> net 0. 4 lainnya zone 0.
check('zone 200457120 rincian (net 0)', zoneMerged.byItemPT['200457120'], { Lyra: 0 });
check('zone 200457120 total (net 0)', zoneMerged.byItem['200457120'].total, 0);
check('zone 400110365 total 0', zoneMerged.byItem['400110365'].total, 0);
check('zone 204127414 total 0', zoneMerged.byItem['204127414'].total, 0);
check('zone 530812 total 0', zoneMerged.byItem['530812'].total, 0);
check('zone 530808 tidak ada di zone', Object.prototype.hasOwnProperty.call(zoneMerged.byItem, '530808'), false);
// 400110377 di zone: Lyra 75 (M111 3, M231 60, M351 5, MD25 7), MNH 0 (T641 qty 0).
check('zone 400110377 rincian', zoneMerged.byItemPT['400110377'], { Lyra: 75, MNH: 0 });
check('zone 400110377 total', zoneMerged.byItem['400110377'].total, 75);
check('zone 400110377/M231 = 60', zoneMerged.byBinPT['400110377|M231'], { Lyra: 60 });
check('zone 400110377/T641 = 0', zoneMerged.byBinPT['400110377|T641'], { MNH: 0 });
// Bin PL 13 tidak ada di keempat file — baris TIDAK ADA DI BIN tetap begitu.
check('PL 13 tidak ada di zone', Object.keys(zoneMerged.byBinPT).some((k) => k.endsWith('|PL13')), false);
check('PL 13 tidak ada di baseline gabungan', Object.keys(merged.byBinPT).some((k) => k.endsWith('|PL13')), false);

// 10a. Pemetaan keterangan per status (fungsi murni, stub zone)
const ket = so.keteranganForRow;
check('ket KURANG', ket({ status: 'KURANG' }), 'Diproses di ERP');
check('ket COCOK', ket({ status: 'COCOK' }), '—');
check('ket TIDAK ADA DI BIN', ket({ status: 'TIDAK ADA DI BIN' }), '—');
check('ket ITEM TIDAK ADA', ket({ status: 'ITEM TIDAK ADA' }), '—');
check('ket LEBIH tanpa data zone', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }), 'Ambil stock dari ZONE MODA/TATYA — file zone belum dimuat');
check('ket LEBIH zone undefined', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }, () => undefined), 'Ambil stock dari ZONE MODA/TATYA — file zone belum dimuat');
check('ket LEBIH zone null', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }, () => null), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket LEBIH zone 0', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }, () => 0), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket LEBIH zone cukup', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }, () => 100), 'Ambil stock dari ZONE MODA/TATYA: 100');
check('ket LEBIH zone pas (63=63)', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }, () => 63), 'Ambil stock dari ZONE MODA/TATYA: 63');
check('ket LEBIH zone lebih kecil dari selisih: tulis angkanya saja, tanpa alarm', ket({ status: 'LEBIH', item: '200457120', selisih: 63 }, () => 50), 'Ambil stock dari ZONE MODA/TATYA: 50');
check('ket ITEM TIDAK ADA ada di zone', ket({ status: 'ITEM TIDAK ADA', item: '413603' }, () => 193), 'Ada di ZONE MODA/TATYA: 193');
check('ket ITEM TIDAK ADA zone 0', ket({ status: 'ITEM TIDAK ADA', item: '413603' }, () => 0), 'Ada di ZONE MODA/TATYA: 0');
check('ket ITEM TIDAK ADA tidak ada di zone', ket({ status: 'ITEM TIDAK ADA', item: '413401' }, () => null), '—');
check('ket ITEM TIDAK ADA file zone belum dimuat', ket({ status: 'ITEM TIDAK ADA', item: '413603' }, () => undefined), '—');

// 10b. Keterangan LEBIH dengan data zone ASLI (belum ada pemakaian export)
const zoneAvail = (item) => so.zoneRemaining(zoneMerged, [], item);
check('ket asli 200457120 = 0 (zone net 0)', ket({ status: 'LEBIH', item: '200457120', selisih: 65 }, zoneAvail), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket asli 400110365 = 0', ket({ status: 'LEBIH', item: '400110365', selisih: 3 }, zoneAvail), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket asli 204127414 = 0', ket({ status: 'LEBIH', item: '204127414', selisih: 24 }, zoneAvail), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket asli 530812 = 0', ket({ status: 'LEBIH', item: '530812', selisih: 7 }, zoneAvail), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket asli 530808 = 0', ket({ status: 'LEBIH', item: '530808', selisih: 3 }, zoneAvail), 'Ambil stock dari ZONE MODA/TATYA: 0');
check('ket asli ITEM TIDAK ADA 413603 ada di zone MODA 193', ket({ status: 'ITEM TIDAK ADA', item: '413603' }, zoneAvail), 'Ada di ZONE MODA/TATYA: 193');
check('ket asli ITEM TIDAK ADA 413401 tidak ada di zone', ket({ status: 'ITEM TIDAK ADA', item: '413401' }, zoneAvail), '—');
// 5 baris LEBIH di data asli memang item-item itu:
const lebihAsli = allResults.filter((r) => r.status === 'LEBIH').map((r) => r.item + ':' + r.selisih).sort();
check('5 baris LEBIH asli', lebihAsli, ['200457120:65', '204127414:27', '400110365:3', '530808:4', '530812:15']);

// 10c. Ledger: stock berkurang per export (index sintetis, item TEST1 awal 100)
const zIdx = so.buildStockIndexFromCompact([['TEST1', 'MODA1', 100, 'Item test', 'PCS'], ['TEST2', 'TATYA1', 50, 'Item test 2', 'PCS']]);
check('ledger awal 100', so.zoneRemaining(zIdx, [], 'TEST1'), 100);
check('ledger item tidak ada', so.zoneRemaining(zIdx, [], 'TIDAKADA'), null);
check('ledger zone belum dimuat', so.zoneRemaining(null, [], 'TEST1'), undefined);
check('ledger terpakai per item', so.zoneUsedByItem([{ item: 'TEST1', qty: 63 }, { item: 'TEST2', qty: 10 }, { item: 'TEST1', qty: 20 }], 'TEST1'), 83);
check('ledger sisa setelah +63 lalu +20', so.zoneRemaining(zIdx, [{ item: 'TEST1', qty: 63 }, { item: 'TEST1', qty: 20 }], 'TEST1'), 17);
check('ledger sisa dijepit di 0 bila terpakai melebihi stock', so.zoneRemaining(zIdx, [{ item: 'TEST1', qty: 150 }], 'TEST1'), 0);
check('ledger export GAGAL tercatat tidak mengurangi (alokasi kosong)', so.zoneRemaining(zIdx, [], 'TEST1'), 100);

// 10d. Alokasi yang dihasilkan satu export (target vs yang sudah dialokasikan
// per bin, dijepit pada sisa stock zone item itu)
const zSessA = { id: 'zs-A', fileName: 'PI20261211001.csv', soDate: '2026-12-11', uploadedAt: '2026-12-11T10:00:00.000Z' };
const zSessB = { id: 'zs-B', fileName: 'PI20261211002.csv', soDate: '2026-12-11', uploadedAt: '2026-12-11T14:00:00.000Z' };
const zSessById = { 'zs-A': zSessA, 'zs-B': zSessB };
const zZoneIdx = so.buildStockIndexFromCompact([
  ['200457120', 'MODA1', 100, 'Item', 'PCS'],
  ['400028909', 'MODA1', 50, 'Item', 'PCS'],
  ['530812', 'MODA1', 100, 'Item', 'PCS'],
  ['CLAMP1', 'MODA1', 8, 'Item', 'PCS'],
  ['SHARE1', 'MODA1', 10, 'Item', 'PCS'],
]);
function zRow(sessionId, item, location, status, selisih, batchId) {
  return { sessionId, file: 'x.csv', item, location, status, selisih, exportBatchId: batchId || null, exportedAt: batchId ? '2026-12-11T10:30:00.000Z' : null };
}
function zAllocs(rows, allocs, zoneIdx) {
  return so.zoneAllocationsForExport(rows, zSessById, zoneIdx === undefined ? zZoneIdx : zoneIdx, allocs || [], 'MODA/TATYA');
}
check('alokasi BELUM LEBIH = selisih', zAllocs([zRow('zs-A', '200457120', 'LT2H', 'LEBIH', 63, null)]), [{ item: '200457120', location: 'LT2H', zone: 'MODA/TATYA', qty: 63 }]);
check('alokasi BERUBAH LEBIH = koreksi (20-63=-43)', zAllocs([zRow('zs-B', '200457120', 'LT2H', 'LEBIH', 20, null)], [{ item: '200457120', location: 'LT2H', qty: 63 }]), [{ item: '200457120', location: 'LT2H', zone: 'MODA/TATYA', qty: -43 }]);
check('alokasi SUDAH di-export ulang = 0 (tidak dobel)', zAllocs([zRow('zs-A', '200457120', 'LT2H', 'LEBIH', 63, 'EXP-20261211-001')], [{ item: '200457120', location: 'LT2H', qty: 63 }]), []);
check('alokasi LEBIH -> COCOK = stock kembali (-10)', zAllocs([zRow('zs-B', '200457120', 'LT2H', 'COCOK', 0, null)], [{ item: '200457120', location: 'LT2H', qty: 10 }]), [{ item: '200457120', location: 'LT2H', zone: 'MODA/TATYA', qty: -10 }]);
check('alokasi KURANG BELUM = tidak ada', zAllocs([zRow('zs-A', '400028909', 'LT2F', 'KURANG', -5, null)]), []);
check('alokasi 2 baris sama dalam 1 export = hanya terbaru (+9)', zAllocs([zRow('zs-A', '530812', 'LT2H', 'LEBIH', 5, null), zRow('zs-B', '530812', 'LT2H', 'LEBIH', 9, null)]), [{ item: '530812', location: 'LT2H', zone: 'MODA/TATYA', qty: 9 }]);
// Penjepit (aturan 18:38 WIB): yang terpakai maksimal stock zone yang tersedia.
check('alokasi DIJEPIT: zone 8, selisih +63 -> terpakai 8', zAllocs([zRow('zs-A', 'CLAMP1', 'LT2H', 'LEBIH', 63, null)]), [{ item: 'CLAMP1', location: 'LT2H', zone: 'MODA/TATYA', qty: 8 }]);
check('alokasi DIJEPIT lalu recount naik: sudah terpakai 8, sisa 0 -> tambah 0', zAllocs([zRow('zs-B', 'CLAMP1', 'LT2H', 'LEBIH', 20, null)], [{ item: 'CLAMP1', location: 'LT2H', qty: 8 }]), []);
check('alokasi DIJEPIT lalu recount turun: kebutuhan 0 -> kembali 8', zAllocs([zRow('zs-B', 'CLAMP1', 'LT2H', 'COCOK', 0, null)], [{ item: 'CLAMP1', location: 'LT2H', qty: 8 }]), [{ item: 'CLAMP1', location: 'LT2H', zone: 'MODA/TATYA', qty: -8 }]);
check('alokasi tanpa data zone = tidak ada (tidak ambil dari ketiadaan)', zAllocs([zRow('zs-A', '200457120', 'LT2H', 'LEBIH', 63, null)], [], null), []);
check('alokasi item tidak ada di zone = tidak ada', zAllocs([zRow('zs-A', 'TIDAKADA', 'LT2H', 'LEBIH', 5, null)]), []);
check('alokasi 2 bin 1 item berbagi sisa stock (8 + 2 dari 10)', zAllocs([zRow('zs-A', 'SHARE1', 'LT2A', 'LEBIH', 8, null), zRow('zs-A', 'SHARE1', 'LT2B', 'LEBIH', 8, null)]), [{ item: 'SHARE1', location: 'LT2A', zone: 'MODA/TATYA', qty: 8 }, { item: 'SHARE1', location: 'LT2B', zone: 'MODA/TATYA', qty: 2 }]);
check('alokasi per bin: LT2A=8, LT2B=7', so.zoneAllocatedForBin([{ item: 'X', location: 'LT2A', qty: 5 }, { item: 'X', location: 'LT2B', qty: 7 }, { item: 'X', location: 'LT2A', qty: 3 }], 'X', 'LT2A'), 8);

// 10e. CSV: kolom Keterangan tepat setelah Status, isinya sama seperti tabel
const csvKet = so.buildExportCSV(allResults, sessById, 'EXP-20261211-003', (r) => ({ exportStatus: 'BELUM', lastExportedSelisih: null, koreksi: null }), csvPtOf, (r) => so.keteranganForRow(r, zoneAvail));
const csvKetLines = csvKet.replace(/^\uFEFF/, '').split('\r\n');
const ketHead = csvKetLines[0].split(',');
check('CSV header Keterangan setelah Status', ketHead.indexOf('Keterangan'), ketHead.indexOf('Status') + 1);
const lineKurang = csvKetLines.find((l) => l.indexOf('400028909') === 0);
check('CSV baris KURANG keterangannya Diproses di ERP', lineKurang.indexOf('Diproses di ERP') !== -1, true);
const lineLebih = csvKetLines.find((l) => l.indexOf('200457120') === 0);
check('CSV baris LEBIH keterangannya ZONE MODA/TATYA: 0', lineLebih.indexOf('ZONE MODA/TATYA: 0') !== -1, true);
const csvKetNoZone = so.buildExportCSV(allResults, sessById, 'EXP-20261211-003', (r) => ({ exportStatus: 'BELUM', lastExportedSelisih: null, koreksi: null }), csvPtOf);
const lineLebihNoZone = csvKetNoZone.replace(/^\uFEFF/, '').split('\r\n').find((l) => l.indexOf('200457120') === 0);
check('CSV tanpa data zone: LEBIH = file zone belum dimuat', lineLebihNoZone.indexOf('file zone belum dimuat') !== -1, true);

// 11. Per-10 + cari di Ringkasan per Lokasi dan Daftar Sesi SO
console.log('== 11. Per-10 + cari (Ringkasan & Sesi) ==');
const pg25 = Array.from({ length: 25 }, (_, i) => 'L' + (i + 1));
check('paginate 25 baris, halaman 1 = 10 baris', so.paginateList(pg25, 0, 10).rows.length, 10);
check('paginate 25 baris = 3 halaman', so.paginateList(pg25, 0, 10).pages, 3);
check('paginate halaman 3 = 5 baris (sisa)', so.paginateList(pg25, 2, 10).rows.length, 5);
check('paginate halaman 3 baris pertama = L21', so.paginateList(pg25, 2, 10).rows[0], 'L21');
check('paginate halaman lewat dijepit ke terakhir', so.paginateList(pg25, 9, 10).page, 2);
check('paginate halaman negatif dijepit ke 0', so.paginateList(pg25, -3, 10).page, 0);
check('paginate 4 baris = 1 halaman', so.paginateList(pg25.slice(0, 4), 0, 10).pages, 1);
check('paginate daftar kosong = 1 halaman, 0 baris', so.paginateList([], 0, 10).rows.length, 0);
check('cari cocok huruf besar/kecil (lt2h vs LT2H)', so.textMatches('LT2H', 'lt2h'), true);
check('cari sebagian kata (Rah vs Rahma 1)', so.textMatches('Rahma 1', 'Rah'), true);
check('cari tidak cocok', so.textMatches('LT2A', 'LT2F'), false);
check('cari kosong = semua cocok', so.textMatches('LT2A', ''), true);
check('cari nama file sesi', so.textMatches('PI20261117018-Rah-LT2.csv LT2A Rahma 1 2026-11-17', 'rah-lt2'), true);

// 12. Tombol Proses: teks file yang dipilih sebelum diproses
console.log('== 12. Tombol Proses (label file terpilih) ==');
check('label 1 file', so.formatChosenFiles(['item_bin_location_mnh_111226_SENTUL.xlsx']), 'item_bin_location_mnh_111226_SENTUL.xlsx — belum diproses, tekan tombol Proses');
check('label 2 file SO', so.formatChosenFiles(['PI20261117018-Rah-LT2.csv', 'PI20261116014-Rah-LT2.csv']), 'PI20261117018-Rah-LT2.csv, PI20261116014-Rah-LT2.csv — belum diproses, tekan tombol Proses');
check('label tanpa file = kosong', so.formatChosenFiles([]), '');

// 13. Buka/tutup kotak file stock (expand/minimize)
console.log('== 13. Buka/tutup file stock ==');
check('label saat terbuka', so.stockToggleLabel(false), '▾ Sembunyikan file stock');
check('label saat tertutup', so.stockToggleLabel(true), '▸ Tampilkan file stock');

// 14. Menu login awal (username admin; password hanya sebagai hash SHA-256)
console.log('== 14. Menu login ==');
check('username login = admin', so.LOGIN_USER, 'admin');
check('hash password 64 heksadesimal', /^[0-9a-f]{64}$/.test(so.LOGIN_PASS_HASH), true);
check('login benar (user + hash cocok)', so.checkLogin('admin', so.LOGIN_PASS_HASH), true);
check('login salah: user lain', so.checkLogin('user', so.LOGIN_PASS_HASH), false);
check('login salah: hash lain', so.checkLogin('admin', '00'.repeat(32)), false);
check('login salah: user kosong', so.checkLogin('', so.LOGIN_PASS_HASH), false);

// 15. Edit kode item (koreksi salah ketik) + kunci bin tanpa spasi
console.log('== 15. Edit kode item ==');
check('normKey lt 3B = LT3B', so.normKey('lt 3B'), 'LT3B');
check('normKey PL 13 = PL13', so.normKey('PL 13'), 'PL13');
const rowKC = { item: 'KC30X40', location: 'lt 3B', qtySO: 123, status: 'ITEM TIDAK ADA', description: '', uomSistem: '' };
check('edit KC30X40 -> KC30X40A mengembalikan kode lama', so.editResultItemCode(rowKC, 'KC30X40A', merged), 'KC30X40');
check('edit KC: status LEBIH', rowKC.status, 'LEBIH');
check('edit KC: qty sistem di bin LT3B = 5 (MNH)', rowKC.qtySistemBin, 5);
check('edit KC: selisih +118', rowKC.selisih, 118);
check('edit KC: deskripsi dari baseline', rowKC.description, 'KANVAS CETAK UK.30x40 SET 9 WARNA');
check('edit KC: uom SET', rowKC.uomSistem, 'SET');
const rowKV = { item: 'KV20X20', location: 'lt 3B', qtySO: 238, status: 'ITEM TIDAK ADA', description: '', uomSistem: '' };
check('edit KV20X20 -> kv020x020 (huruf kecil dinormalkan)', so.editResultItemCode(rowKV, 'kv020x020', merged), 'KV20X20');
check('edit KV: kode jadi KV020X020', rowKV.item, 'KV020X020');
check('edit KV: status KURANG', rowKV.status, 'KURANG');
check('edit KV: qty sistem di bin LT3B = 262 (308 - Pick 46)', rowKV.qtySistemBin, 262);
check('edit KV: selisih -24', rowKV.selisih, -24);
check('edit kode sama = tidak berubah', so.editResultItemCode(rowKV, 'KV020X020', merged), null);
check('edit kode kosong = tidak berubah', so.editResultItemCode(rowKV, '   ', merged), null);
check('edit kode tetap KV020X020 setelah edit gagal', rowKV.item, 'KV020X020');
const rowHilang = { item: '413601', location: 'RDA12', qtySO: 14, status: 'KURANG', description: 'GIOTTO', uomSistem: 'PAK' };
so.editResultItemCode(rowHilang, 'TIDAKADA123', merged);
check('edit ke kode tidak ada: ITEM TIDAK ADA', rowHilang.status, 'ITEM TIDAK ADA');
check('edit ke kode tidak ada: deskripsi dibersihkan', rowHilang.description, '');

// 16. Riwayat Export (isi batch + urutan terbaru di atas)
console.log('== 16. Riwayat Export ==');
const batchRows16 = [
  { item: 'A', exportBatchId: 'EXP-20261212-001' },
  { item: 'B', exportBatchId: 'EXP-20261212-002' },
  { item: 'C', exportBatchId: 'EXP-20261212-001' },
  { item: 'D', exportBatchId: null },
];
check('isi batch 001 = A,C', so.exportBatchRows(batchRows16, 'EXP-20261212-001').map((r) => r.item), ['A', 'C']);
check('isi batch tidak ada = kosong', so.exportBatchRows(batchRows16, 'EXP-20261212-099'), []);
const hist16 = [
  { batchId: 'EXP-20261212-001', exportedAt: '2026-12-12T01:48:00Z' },
  { batchId: 'EXP-20261212-003', exportedAt: '2026-12-12T02:32:41Z' },
  { batchId: 'EXP-20261212-002', exportedAt: '2026-12-12T02:00:49Z' },
];
check('riwayat urut terbaru di atas', so.sortExportHistory(hist16).map((h) => h.batchId),
  ['EXP-20261212-003', 'EXP-20261212-002', 'EXP-20261212-001']);
check('riwayat kosong aman', so.sortExportHistory([]), []);

// 17. Kode lokasi tanpa spasi (otomatis ternormalisasi)
console.log('== 17. Kode lokasi tanpa spasi ==');
check('normalizeLocation "lt 3B"', so.normalizeLocation('lt 3B'), 'LT3B');
check('normalizeLocation " LT  3 B "', so.normalizeLocation(' LT  3 B '), 'LT3B');
check('normalizeLocation kosong', so.normalizeLocation(''), '');
check('normalizeLocation null', so.normalizeLocation(null), '');
const soCsvSpasi = 'Barcode,ProductName,Inspector,Location,Quantity,UoM\n' +
  ',KC30X40A,rangga,lt 3B,5,SET\n';
const parsedSpasi = so.parseCSV(soCsvSpasi);
check('parseCSV: lokasi tanpa spasi', parsedSpasi[0].location, 'LT3B');
const cmpSpasi = so.compareSession(merged, parsedSpasi, 'PI20261212002-ran-lt.csv', '2026-12-12T00:00:00Z');
check('compareSession: lokasi baris LT3B', cmpSpasi.results[0].location, 'LT3B');
check('compareSession: lokasi sesi LT3B', cmpSpasi.session.location, 'LT3B');
check('compareSession: tetap ketemu bin LT3B (COCOK)', cmpSpasi.results[0].status, 'COCOK');

// 18. Qty sistem = Quantity dikurang Pick Qty
console.log('== 18. Quantity dikurang Pick Qty ==');
const idxPick = so.buildStockIndex([
  ['Item No.', 'Description', 'Quantity', 'Pick Qty.', 'Bin Code', 'Unit of Measure Code', 'Zone Code'],
  ['ITEM1', 'Satu', 100, 30, 'BIN1', 'PCS', 'SENTUL'],
  ['ITEM2', 'Dua', 9, 87, 'BIN2', 'PCS', 'SENTUL'],
]);
check('qty bin = Quantity - Pick', idxPick.byBin['ITEM1|BIN1'], 70);
check('qty total = Quantity - Pick', idxPick.byItem['ITEM1'].total, 70);
check('net negatif dipertahankan apa adanya', idxPick.byBin['ITEM2|BIN2'], -78);
const idxNoPick = so.buildStockIndex([
  ['Item No.', 'Description', 'Quantity', 'Bin Code', 'Unit of Measure Code'],
  ['ITEM1', 'Satu', 100, 'BIN1', 'PCS'],
]);
check('tanpa kolom Pick Qty: qty = Quantity', idxNoPick.byBin['ITEM1|BIN1'], 100);

// 19. Baris ter-export yang selisihnya berubah (baseline/rumus berubah)
console.log('== 19. Ada perubahan karena baseline berubah ==');
const sess19 = [{ id: 's1', soDate: '2026-12-12', uploadedAt: '2026-12-12T01:00:00Z' },
                { id: 's2', soDate: '2026-12-12', uploadedAt: '2026-12-12T02:00:00Z' }];
function row19(sessionId, item, location, selisih, tersimpan, batch) {
  return { sessionId, item, location, selisih, selisihTersimpan: tersimpan,
           exportBatchId: batch, exportedAt: batch ? '2026-12-12T02:32:41Z' : null, file: 'f.csv' };
}
// Kasus KV020X020: ter-export -70, rumus baru -24 -> BERUBAH koreksi +46.
const rKV = row19('s1', 'KV020X020', 'LT3B', -24, -70, 'EXP-20261212-005');
const annKV = so.computeExportStatus([rKV], sess19)[so.exportRowKey(rKV)];
check('ter-export berubah: BERUBAH', annKV.exportStatus, 'BERUBAH');
check('ter-export berubah: patokan -70', annKV.lastExportedSelisih, -70);
check('ter-export berubah: koreksi +46', annKV.koreksi, 46);
// Tidak berubah -> tetap SUDAH.
const rSama = row19('s1', 'KV040X060', 'LT3B', 1, 1, 'EXP-20261212-005');
check('ter-export sama: SUDAH', so.computeExportStatus([rSama], sess19)[so.exportRowKey(rSama)].exportStatus, 'SUDAH');
// Baris lama berubah TAPI ada hitungan ulang lebih baru: lama tetap SUDAH,
// koreksi hanya di baris terbaru (tidak dobel).
const rLama = row19('s1', 'CMK/E59', 'ACC12', -4, -6, 'EXP-20261212-004');
const rBaru = row19('s2', 'CMK/E59', 'ACC12', 0, 0, null);
const annE59 = so.computeExportStatus([rLama, rBaru], sess19);
check('lama berubah + ada recount: lama SUDAH', annE59[so.exportRowKey(rLama)].exportStatus, 'SUDAH');
check('recount: BERUBAH', annE59[so.exportRowKey(rBaru)].exportStatus, 'BERUBAH');
check('recount: patokan dari baris lama -6', annE59[so.exportRowKey(rBaru)].lastExportedSelisih, -6);
check('recount: koreksi +6 (bukan dobel)', annE59[so.exportRowKey(rBaru)].koreksi, 6);
// CSV: kolom Selisih baris BERUBAH = koreksi, bukan selisih penuh.
const csv19 = so.buildExportCSV(
  [Object.assign({ description: 'KANVAS', barcode: '', inspector: 'rangga', qtySO: 238,
                   qtySistemBin: 262, qtySistemTotal: 262, status: 'KURANG', uomSistem: 'PCS' }, rKV)],
  { s1: { soDate: '2026-12-12' } }, 'EXP-20261212-007',
  (r) => annKV, null, () => 'Diproses di ERP');
const line19 = csv19.split('\r\n')[1].split(',');
check('CSV Selisih = koreksi +46', line19[9], '46');
check('CSV Selisih Terakhir di-Export = -70', line19[17], '-70');
check('CSV Koreksi = 46', line19[18], '46');
check('CSV Selisih vs Sistem = -24', line19[19], '-24');

console.log(`\nHasil: ${pass} lolos, ${fail} gagal`);
process.exit(fail ? 1 : 0);
