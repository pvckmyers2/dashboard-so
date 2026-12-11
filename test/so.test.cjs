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

console.log(`\nHasil: ${pass} lolos, ${fail} gagal`);
process.exit(fail ? 1 : 0);
