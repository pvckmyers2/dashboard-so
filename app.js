/* Dashboard SO — Stock Opname vs Stock Sistem (model: 1 baseline + N sesi SO per hari)
 * Semua perhitungan di sisi klien. File mentah TIDAK diunggah utuh ke server.
 * Yang disimpan di Supabase:
 *  - Baseline stock (sekali upload) sebagai JSON terkompresi di tabel so_stores (key='baseline').
 *  - Setiap file SO menjadi 1 sesi di so_sessions + hasil per baris di so_results (append, bukan replace).
 * Kunci join: ProductName SO (buang satu awalan huruf C bila sisanya diawali angka)
 *   = Item No. di stock. Location SO = Bin Code di stock. Barcode TIDAK dipakai sebagai kunci.
 */
(function (global) {
  'use strict';

  function normStr(v) { return String(v == null ? '' : v).trim(); }
  function normKey(v) { return normStr(v).toUpperCase(); }

  // "C400110377" -> "400110377". Hanya buang satu C di depan bila sisanya diawali angka.
  function normalizeItemNo(raw) {
    var s = normStr(raw).toUpperCase();
    if (s.length > 1 && s.charAt(0) === 'C' && s.charAt(1) >= '0' && s.charAt(1) <= '9') s = s.slice(1);
    return s;
  }

  function parseQty(v) {
    if (v == null || v === '') return 0;
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    var s = String(v).trim().replace(/\s/g, '');
    if (s.indexOf('.') === -1 && s.indexOf(',') !== -1) s = s.replace(',', '.');
    s = s.replace(/,/g, '');
    var n = parseFloat(s);
    return isFinite(n) ? n : 0;
  }

  // Parser CSV sederhana: dukung tanda kutip ganda dan CRLF.
  function parseCSV(text) {
    var rows = [], row = [], cur = '', inQuotes = false, i, ch;
    text = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    for (i = 0; i < text.length; i++) {
      ch = text[i];
      if (inQuotes) {
        if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQuotes = false; }
        else cur += ch;
      } else if (ch === '"') inQuotes = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); cur = ''; rows.push(row); row = [];
      } else cur += ch;
    }
    if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every(function (c) { return normStr(c) === ''; })) rows.pop();
    if (!rows.length) return [];
    var header = rows[0].map(function (h) { return normStr(h).toLowerCase(); });
    function col(name) { for (var k = 0; k < header.length; k++) if (header[k] === name) return k; return -1; }
    var iBarcode = col('barcode'), iProd = col('productname'), iInsp = col('inspector'),
        iLoc = col('location'), iQty = col('quantity'), iUom = col('uom');
    if (iProd === -1 || iLoc === -1 || iQty === -1) return [];
    var out = [];
    for (var r = 1; r < rows.length; r++) {
      var cells = rows[r];
      if (cells.every(function (c) { return normStr(c) === ''; })) continue;
      out.push({
        barcode: iBarcode >= 0 ? normStr(cells[iBarcode]) : '',
        productName: normStr(cells[iProd]),
        inspector: iInsp >= 0 ? normStr(cells[iInsp]) : '',
        location: normStr(cells[iLoc]),
        quantity: parseQty(cells[iQty]),
        uom: iUom >= 0 ? normStr(cells[iUom]) : ''
      });
    }
    return out;
  }

  // Tanggal SO dari nama file PIyyyymmdd... (contoh PI20261116014 -> 2026-11-16).
  // Bila tidak bisa diparse, pakai tanggal upload.
  function parseSoDate(fileName, fallbackDate) {
    var m = /PI(\d{4})(\d{2})(\d{2})/i.exec(fileName || '');
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    return fallbackDate || new Date().toISOString().slice(0, 10);
  }

  function todayLocal() {
    var d = new Date();
    var m = '' + (d.getMonth() + 1), day = '' + d.getDate();
    return d.getFullYear() + '-' + (m.length < 2 ? '0' + m : m) + '-' + (day.length < 2 ? '0' + day : day);
  }

  // rows: array-of-arrays dari SheetJS (header: 1) lembar pertama file stock.
  function buildStockIndex(rows) {
    var headerIdx = -1, header = null;
    for (var r = 0; r < rows.length; r++) {
      var names = (rows[r] || []).map(function (c) { return normStr(c).toLowerCase(); });
      if (names.indexOf('item no.') !== -1) { headerIdx = r; header = names; break; }
    }
    if (headerIdx === -1) return { error: 'Kolom "Item No." tidak ditemukan di file stock.', byBin: {}, byItem: {}, totalRows: 0, distinctItems: 0, distinctBins: 0, totalQty: 0, compactRows: [] };
    function col(name) { for (var k = 0; k < header.length; k++) if (header[k] === name) return k; return -1; }
    var iItem = col('item no.'), iDesc = col('description'), iQty = col('quantity'),
        iBin = col('bin code'), iUom = col('unit of measure code');
    var byBin = {}, byItem = {}, totalQty = 0, dataRows = 0, compactRows = [];
    var bins = {}, descs = {}, uoms = {};
    for (var i = headerIdx + 1; i < rows.length; i++) {
      var cells = rows[i] || [];
      var item = normalizeItemNo(cells[iItem]);
      if (!item) continue;
      var bin = normKey(cells[iBin]);
      var qty = parseQty(cells[iQty]);
      var desc = iDesc >= 0 ? normStr(cells[iDesc]) : '';
      var uom = iUom >= 0 ? normStr(cells[iUom]) : '';
      dataRows++; totalQty += qty; bins[bin] = true;
      if (desc) descs[item] = desc;
      if (uom) uoms[item] = uom;
      compactRows.push([item, bin, qty, desc, uom]);
      var key = item + '|' + bin;
      byBin[key] = (byBin[key] || 0) + qty;
      if (!byItem[item]) byItem[item] = { total: 0 };
      byItem[item].total += qty;
    }
    Object.keys(byItem).forEach(function (it) { byItem[it].description = descs[it] || ''; byItem[it].uom = uoms[it] || ''; });
    return { byBin: byBin, byItem: byItem, totalRows: dataRows, distinctItems: Object.keys(byItem).length,
      distinctBins: Object.keys(bins).length, totalQty: totalQty, compactRows: compactRows };
  }

  // Bangun ulang index dari compactRows hasil simpan ([item, bin, qty, desc, uom]).
  function buildStockIndexFromCompact(compactRows) {
    var byBin = {}, byItem = {}, totalQty = 0, bins = {}, descs = {}, uoms = {};
    (compactRows || []).forEach(function (c) {
      var item = c[0], bin = c[1], qty = +c[2] || 0;
      totalQty += qty; bins[bin] = true;
      if (c[3]) descs[item] = c[3];
      if (c[4]) uoms[item] = c[4];
      byBin[item + '|' + bin] = (byBin[item + '|' + bin] || 0) + qty;
      if (!byItem[item]) byItem[item] = { total: 0 };
      byItem[item].total += qty;
    });
    Object.keys(byItem).forEach(function (it) { byItem[it].description = descs[it] || ''; byItem[it].uom = uoms[it] || ''; });
    return { byBin: byBin, byItem: byItem, totalRows: compactRows.length, distinctItems: Object.keys(byItem).length,
      distinctBins: Object.keys(bins).length, totalQty: totalQty, compactRows: compactRows };
  }

  // soRows: [{barcode, productName, inspector, location, quantity, uom, file}]
  // Mengembalikan { session, results } — session berisi ringkasan, results berisi baris detail.
  function compareSession(stock, soRows, fileName, uploadedAtISO) {
    var uploadedAt = uploadedAtISO || new Date().toISOString();
    var soDate = parseSoDate(fileName, uploadedAt.slice(0, 10));
    var inspector = '', location = '';
    soRows.forEach(function (r) { if (!inspector && r.inspector) inspector = r.inspector; if (!location && r.location) location = r.location; });
    var results = soRows.map(function (so) {
      var item = normalizeItemNo(so.productName);
      var bin = normKey(so.location);
      var inStock = Object.prototype.hasOwnProperty.call(stock.byItem, item);
      var sysBin = inStock ? stock.byBin[item + '|' + bin] : undefined;
      var sysTotal = inStock ? stock.byItem[item].total : 0;
      var status, diff = null;
      if (!inStock) status = 'ITEM TIDAK ADA';
      else if (sysBin === undefined) status = 'TIDAK ADA DI BIN';
      else { diff = so.quantity - sysBin; status = diff === 0 ? 'COCOK' : (diff > 0 ? 'LEBIH' : 'KURANG'); }
      return {
        item: item, description: inStock ? (stock.byItem[item].description || '') : '',
        uomSistem: inStock ? (stock.byItem[item].uom || '') : '',
        barcode: so.barcode, productNameAsli: so.productName, inspector: so.inspector,
        location: normStr(so.location), file: fileName, qtySO: so.quantity, uomSO: so.uom,
        qtySistemBin: sysBin === undefined ? null : sysBin, qtySistemTotal: sysTotal,
        selisih: diff, status: status
      };
    });
    var s = computeSummary(results, stock);
    var session = {
      fileName: fileName, soDate: soDate, uploadedAt: uploadedAt, inspector: inspector, location: location,
      rowCount: results.length, cocok: s.cocok, lebih: s.lebih, kurang: s.kurang,
      tidakAdaDiBin: s.tidakAdaDiBin, itemTidakAda: s.itemTidakAda,
      totalQtySO: s.totalQtySO, totalQtySistemBin: s.totalQtySistemBin
    };
    return { session: session, results: results };
  }

  function computeSummary(results, stock) {
    var s = { total: results.length, cocok: 0, lebih: 0, kurang: 0, tidakAdaDiBin: 0, itemTidakAda: 0, totalQtySO: 0, totalQtySistemBin: 0, distinctSOItems: 0 };
    var items = {};
    results.forEach(function (r) {
      items[r.item] = true;
      s.totalQtySO += r.qtySO;
      if (r.qtySistemBin != null) s.totalQtySistemBin += r.qtySistemBin;
      if (r.status === 'COCOK') s.cocok++;
      else if (r.status === 'LEBIH') s.lebih++;
      else if (r.status === 'KURANG') s.kurang++;
      else if (r.status === 'TIDAK ADA DI BIN') s.tidakAdaDiBin++;
      else if (r.status === 'ITEM TIDAK ADA') s.itemTidakAda++;
    });
    s.tidakDitemukan = s.tidakAdaDiBin + s.itemTidakAda;
    s.distinctSOItems = Object.keys(items).length;
    s.stockDistinctItems = stock ? stock.distinctItems : 0;
    s.cakupanPersen = s.stockDistinctItems ? (s.distinctSOItems / s.stockDistinctItems * 100) : 0;
    return s;
  }

  function groupBy(results, keyFn) {
    var groups = {};
    results.forEach(function (r) {
      var k = keyFn(r) || '(kosong)';
      if (!groups[k]) groups[k] = { nama: k, total: 0, cocok: 0, lebih: 0, kurang: 0, tidakDitemukan: 0, qtySO: 0, qtySistemBin: 0 };
      var g = groups[k];
      g.total++; g.qtySO += r.qtySO;
      if (r.qtySistemBin != null) g.qtySistemBin += r.qtySistemBin;
      if (r.status === 'COCOK') g.cocok++;
      else if (r.status === 'LEBIH') g.lebih++;
      else if (r.status === 'KURANG') g.kurang++;
      else g.tidakDitemukan++;
    });
    return Object.keys(groups).sort().map(function (k) { return groups[k]; });
  }

  // Filter tabel detail (dipakai BERSAMA oleh renderTable dan exportCSV supaya
  // export mengeluarkan persis baris yang sedang tampil).
  // opts: {status, location, query, exportStatus, exportStatusOf} — query dicari di
  // Item No., deskripsi, barcode; exportStatus: '', 'BELUM', 'SUDAH', 'BERUBAH'.
  // exportStatusOf (opsional) adalah fungsi (row) -> status export; bila tidak
  // diberikan, dibaca dari r.exportStatus.
  function filterDetailRows(baseRes, opts) {
    var st = opts.status || '', loc = opts.location || '', q = (opts.query || '').toLowerCase();
    var ex = opts.exportStatus || '';
    return (baseRes || []).filter(function (r) {
      if (st && r.status !== st) return false;
      if (loc && r.location !== loc) return false;
      if (q && (r.item.toLowerCase().indexOf(q) === -1 && r.description.toLowerCase().indexOf(q) === -1 && r.barcode.indexOf(q) === -1)) return false;
      if (ex) {
        var es = opts.exportStatusOf ? opts.exportStatusOf(r) : r.exportStatus;
        if (es !== ex) return false;
      }
      return true;
    });
  }

  // ---------- Status Export ----------
  // Identitas satu baris hasil SO: sesi + item + bin (1 baris = 1 item di 1 bin
  // dari 1 file; baris tidak pernah diubah, jadi identitas ini stabil).
  function exportRowKey(r) { return (r.sessionId || '') + '|' + r.item + '|' + (r.location || ''); }

  // Nomor batch export: EXP-YYYYMMDD-NNN, berurutan per hari (001, 002, ...).
  // existingBatches: daftar batch_id yang sudah pernah dipakai.
  function nextBatchId(existingBatches, dateStr) {
    var d = (dateStr || todayLocal()).replace(/-/g, '');
    var max = 0;
    (existingBatches || []).forEach(function (b) {
      var m = /^EXP-(\d{8})-(\d+)$/.exec(b || '');
      if (m && m[1] === d) max = Math.max(max, parseInt(m[2], 10));
    });
    var n = '' + (max + 1);
    while (n.length < 3) n = '0' + n;
    return 'EXP-' + d + '-' + n;
  }

  // Status export per baris. Dihitung dari SELURUH hasil (bukan hanya yang
  // terfilter tanggal/sesi), karena baris terbaru untuk satu item+bin bisa
  // berada di luar filter yang sedang tampil.
  // results: [{item, location, selisih, sessionId, file, exportBatchId, exportedAt}]
  // sessions: [{id, soDate, uploadedAt}] — untuk menentukan baris terbaru.
  // Mengembalikan peta kunci-baris -> {exportStatus, exportBatchId, exportedAt,
  //   lastExportedSelisih, koreksi} dengan exportStatus:
  //   'BELUM'  — baris ini belum pernah di-export dan tidak ada export
  //              sebelumnya untuk item+bin yang sama.
  //   'SUDAH'  — baris ini pernah di-export, ATAU hasil terbaru untuk item+bin
  //              ini selisihnya SAMA dengan yang terakhir di-export.
  //   'BERUBAH' — hasil terbaru untuk item+bin ini selisihnya BERBEDA dari yang
  //              terakhir di-export; koreksi = selisih baru - selisih lama.
  function computeExportStatus(results, sessions) {
    var sessById = {};
    (sessions || []).forEach(function (s) { sessById[s.id] = s; });
    function rowKey(r) { var s = sessById[r.sessionId] || {}; return [s.soDate || '', s.uploadedAt || '', r.file || ''].join('|'); }
    var groups = {};
    (results || []).forEach(function (r) {
      var k = r.item + '|' + (r.location || '');
      (groups[k] = groups[k] || []).push(r);
    });
    var out = {};
    Object.keys(groups).forEach(function (k) {
      var rows = groups[k].slice().sort(function (a, b) {
        var ka = rowKey(a), kb = rowKey(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      var exported = rows.filter(function (r) { return !!r.exportBatchId; });
      var lastExported = exported.length ? exported[exported.length - 1] : null;
      var newest = rows[rows.length - 1];
      rows.forEach(function (r) {
        var ann = { exportStatus: 'BELUM', exportBatchId: null, exportedAt: null, lastExportedSelisih: null, koreksi: null };
        if (r.exportBatchId) {
          ann.exportStatus = 'SUDAH';
          ann.exportBatchId = r.exportBatchId;
          ann.exportedAt = r.exportedAt || null;
          ann.lastExportedSelisih = r.selisih;
        } else if (lastExported && r === newest) {
          ann.exportBatchId = lastExported.exportBatchId;
          ann.exportedAt = lastExported.exportedAt || null;
          ann.lastExportedSelisih = lastExported.selisih;
          if (r.selisih === lastExported.selisih) {
            ann.exportStatus = 'SUDAH';
          } else {
            ann.exportStatus = 'BERUBAH';
            ann.koreksi = (r.selisih == null || lastExported.selisih == null) ? null : r.selisih - lastExported.selisih;
          }
        }
        out[exportRowKey(r)] = ann;
      });
    });
    return out;
  }

  // Bangun isi CSV export (murni, bisa diuji Node).
  // rows: baris yang diekspor (sudah terfilter); sessById: {sessionId: session};
  // batchId: nomor batch export ini; annOf: fungsi (row) -> anotasi computeExportStatus.
  // Kolom baru: Export Batch, Selisih Terakhir di-Export, Koreksi.
  // "Selisih Terakhir di-Export" kosong bila ini export pertama baris itu;
  // "Koreksi" kosong bila export pertama atau tidak ada perubahan.
  function buildExportCSV(rows, sessById, batchId, annOf) {
    var head = ['Item No.', 'Deskripsi', 'Barcode', 'Lokasi/Bin', 'Inspector', 'File SO', 'Tanggal SO', 'Qty SO', 'Qty Sistem di Bin', 'Selisih', 'Status', 'Qty Sistem Total Semua Bin', 'UoM Sistem', 'Export Batch', 'Selisih Terakhir di-Export', 'Koreksi'];
    function esc(v) { var s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
    var lines = [head.map(esc).join(',')];
    (rows || []).forEach(function (r) {
      var sess = sessById[r.sessionId] || {};
      var ann = annOf ? annOf(r) : null;
      lines.push([r.item, r.description, r.barcode, r.location, r.inspector, r.file, sess.soDate || '',
        r.qtySO, r.qtySistemBin == null ? '' : r.qtySistemBin, r.selisih == null ? '' : r.selisih, r.status,
        r.qtySistemTotal, r.uomSistem, batchId,
        ann && ann.lastExportedSelisih != null ? ann.lastExportedSelisih : '',
        ann && ann.koreksi != null ? ann.koreksi : ''].map(esc).join(','));
    });
    return '\uFEFF' + lines.join('\r\n');
  }

  // ---------- Reset / Hapus Semua Data ----------
  // Urutan hapus: so_results dulu (mengacu ke so_sessions), lalu so_sessions,
  // so_stores, so_exports. Filter memakai kolom yang tidak pernah NULL sehingga
  // menghapus SEMUA baris tabel itu. TIDAK PERNAH menyentuh tabel fc_*.
  var RESET_TABLES = [
    { table: 'so_results', column: 'session_id' },
    { table: 'so_sessions', column: 'id' },
    { table: 'so_stores', column: 'key' },
    { table: 'so_exports', column: 'batch_id' }
  ];
  function resetTableTargets() {
    return RESET_TABLES.map(function (t) { return { table: t.table, column: t.column }; });
  }

  // Ringkasan data yang akan dihapus — dipakai untuk teks konfirmasi.
  // state: {baseline: {totalRows, distinctItems} | null, sessions: [...],
  //   resultCount, exportBatches: [...]}
  function buildResetSummary(state) {
    var s = state || {};
    var sessions = s.sessions || [];
    return {
      baselineAda: !!s.baseline,
      baselineBaris: s.baseline ? (s.baseline.totalRows || 0) : 0,
      baselineItem: s.baseline ? (s.baseline.distinctItems || 0) : 0,
      sesiCount: sessions.length,
      hasilCount: s.resultCount || 0,
      exportCount: (s.exportBatches || []).length
    };
  }

  function resetConfirmText(summary) {
    var lines = ['HAPUS SEMUA DATA DASHBOARD SO?', '',
      'Yang akan dihapus:',
      '- Baseline stock: ' + (summary.baselineAda ? ('ADA — ' + fmt(summary.baselineBaris) + ' baris, ' + fmt(summary.baselineItem) + ' item') : 'tidak ada'),
      '- Sesi SO: ' + fmt(summary.sesiCount) + ' sesi',
      '- Baris hasil SO: ' + fmt(summary.hasilCount) + ' baris',
      '- Riwayat export: ' + fmt(summary.exportCount) + ' batch',
      '',
      'Tindakan ini TIDAK BISA DIBATALKAN. Setelah dihapus, dashboard kembali kosong dan harus upload ulang dari nol.',
      'Lanjutkan hapus semua data?'];
    return lines.join('\n');
  }

  // Apakah error Supabase ini berarti "tabel belum ada" (migrasi belum diterapkan)?
  // Hanya untuk so_exports — tabel itu boleh belum ada, perlakukan sebagai sudah kosong.
  function isMissingTableError(err) {
    if (!err) return false;
    if (err.code === '42P01') return true;
    var m = String(err.message || '').toLowerCase();
    return m.indexOf('does not exist') !== -1 && m.indexOf('so_exports') !== -1;
  }

  // Daftar semua item unik baseline + tanda Sudah/Belum di-SO.
  // stock: hasil buildStockIndex / buildStockIndexFromCompact ({byBin, byItem}).
  // results: baris hasil SO yang sedang tampil (mengikuti filter tanggal/sesi).
  // sessions: sesi yang sedang tampil (untuk tanggal/upload SO terakhir).
  // "SO terakhir" tiap item = baris dengan (soDate, uploadedAt, file) terbaru.
  // Baris ITEM TIDAK ADA (item tidak ada di stock) tidak masuk daftar ini.
  function buildStockItemList(stock, results, sessions) {
    if (!stock || !stock.byItem) return [];
    var sessById = {};
    (sessions || []).forEach(function (s) { sessById[s.id] = s; });
    var binCount = {};
    Object.keys(stock.byBin || {}).forEach(function (key) {
      var item = key.split('|')[0];
      binCount[item] = (binCount[item] || 0) + 1;
    });
    var lastByItem = {};
    (results || []).forEach(function (r) {
      if (!Object.prototype.hasOwnProperty.call(stock.byItem, r.item)) return;
      var s = sessById[r.sessionId] || {};
      var k = [s.soDate || '', s.uploadedAt || '', r.file || ''].join('|');
      var prev = lastByItem[r.item];
      if (!prev || k > prev.key) lastByItem[r.item] = { key: k, row: r, soDate: s.soDate || '', uploadedAt: s.uploadedAt || '' };
    });
    return Object.keys(stock.byItem).sort().map(function (item) {
      var info = stock.byItem[item];
      var last = lastByItem[item] || null;
      return {
        item: item, description: info.description || '', uom: info.uom || '',
        totalQty: info.total, binCount: binCount[item] || 0,
        sudahSO: !!last,
        lastSO: last ? { soDate: last.soDate, uploadedAt: last.uploadedAt, file: last.row.file || '',
          location: last.row.location || '', qtySO: last.row.qtySO,
          qtySistemBin: last.row.qtySistemBin, selisih: last.row.selisih, status: last.row.status } : null
      };
    });
  }

  function fmt(n) { if (n == null) return '-'; return Number(n).toLocaleString('id-ID'); }
  function fmtDate(iso) {
    if (!iso) return '-';
    var p = String(iso).slice(0, 10).split('-');
    return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0] : iso;
  }
  function fmtDateTime(iso) {
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    function z(n) { return (n < 10 ? '0' : '') + n; }
    return z(d.getDate()) + '/' + z(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + z(d.getHours()) + ':' + z(d.getMinutes());
  }
  function fmtTime(iso) {
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    function z(n) { return (n < 10 ? '0' : '') + n; }
    return z(d.getHours()) + ':' + z(d.getMinutes());
  }
  function fmtDiff(v) {
    if (v == null) return '-';
    return (v > 0 ? '+' : '') + fmt(v);
  }

  var api = {
    normalizeItemNo: normalizeItemNo, parseCSV: parseCSV, parseQty: parseQty, parseSoDate: parseSoDate,
    todayLocal: todayLocal, buildStockIndex: buildStockIndex, buildStockIndexFromCompact: buildStockIndexFromCompact,
    compareSession: compareSession, computeSummary: computeSummary, groupBy: groupBy,
    filterDetailRows: filterDetailRows, buildStockItemList: buildStockItemList,
    exportRowKey: exportRowKey, nextBatchId: nextBatchId, computeExportStatus: computeExportStatus,
    buildExportCSV: buildExportCSV,
    resetTableTargets: resetTableTargets, buildResetSummary: buildResetSummary,
    resetConfirmText: resetConfirmText, isMissingTableError: isMissingTableError,
    fmt: fmt, fmtDate: fmtDate, fmtDateTime: fmtDateTime, fmtTime: fmtTime, fmtDiff: fmtDiff, normStr: normStr
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.DashboardSO = api;

  // ---------- DOM + Supabase wiring (browser only) ----------
  if (typeof document === 'undefined') return;

  var stockIndex = null, baselineMeta = null;
  var sessions = [];   // [{id, fileName, soDate, uploadedAt, inspector, location, rowCount, cocok, lebih, kurang, tidakAdaDiBin, itemTidakAda, totalQtySO, totalQtySistemBin, saved}]
  var allResults = []; // hasil semua sesi, masing-masing punya sessionId
  var sb = null, sbReady = false, sbError = '';
  // Status export: nomor batch yang sudah pernah dipakai + anotasi per baris.
  var exportBatches = []; // [batch_id] dari tabel so_exports (kosong bila migrasi belum diterapkan)
  var exportAnn = {};     // peta exportRowKey -> anotasi computeExportStatus (dihitung dari SELURUH hasil)

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function showStatus(msg, isError) {
    var s = $('status');
    s.textContent = msg;
    s.className = 'status ' + (isError ? 'error' : 'ok');
    s.style.display = msg ? 'block' : 'none';
  }
  function showSbStatus() {
    var e = $('sbStatus');
    if (sbReady) { e.textContent = 'Terhubung ke Supabase — sesi SO tersimpan dan tampil lagi besok.'; e.className = 'sb-status ok'; }
    else { e.textContent = 'Supabase belum terhubung' + (sbError ? ': ' + sbError : '') + '. Data tetap tampil di sesi ini, tetapi tidak tersimpan. Jalankan supabase/schema.sql di Supabase SQL Editor (lihat README).'; e.className = 'sb-status error'; }
  }

  function initSupabase() {
    try {
      var cfg = global.SO_CONFIG;
      if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY || !global.supabase) { sbError = 'konfigurasi Supabase tidak ditemukan'; showSbStatus(); return; }
      sb = global.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
      // Uji baca: tabel so_sessions harus ada
      sb.from('so_sessions').select('id', { count: 'exact', head: true }).then(function (res) {
        if (res.error) { sbError = res.error.message; showSbStatus(); return; }
        sbReady = true; showSbStatus(); loadFromSupabase(); loadExportBatches();
      }).catch(function (err) { sbError = err.message; showSbStatus(); });
    } catch (err) { sbError = err.message; showSbStatus(); }
  }

  // Muat daftar batch export yang sudah pernah dipakai (untuk penomoran berurutan).
  // Bila tabel so_exports belum ada (migrasi belum diterapkan), query gagal dan
  // daftar tetap kosong — export tetap jalan, penomoran mulai dari 001 hari itu.
  function loadExportBatches() {
    if (!sbReady) return;
    sb.from('so_exports').select('batch_id').then(function (res) {
      if (!res.error && res.data) exportBatches = res.data.map(function (r) { return r.batch_id; });
    }).catch(function () { /* migrasi belum diterapkan — abaikan */ });
  }

  // Anotasi status export dihitung dari SELURUH hasil (bukan hanya yang terfilter
  // tanggal/sesi), supaya baris terbaru untuk satu item+bin tidak terlewat.
  function refreshExportAnnotations() { exportAnn = computeExportStatus(allResults, sessions); }
  function annOf(r) {
    return exportAnn[exportRowKey(r)] || { exportStatus: 'BELUM', exportBatchId: null, exportedAt: null, lastExportedSelisih: null, koreksi: null };
  }

  function loadFromSupabase() {
    if (!sbReady) return;
    sb.from('so_stores').select('*').eq('key', 'baseline').maybeSingle().then(function (res) {
      if (res.error || !res.data) return;
      baselineMeta = { fileName: res.data.file_name, uploadedAt: res.data.updated_at, totalRows: res.data.total_rows };
      decompressBaseline(res.data.data_b64, res.data.compressed).then(function (compactRows) {
        stockIndex = buildStockIndexFromCompact(compactRows);
        $('stockFileName').textContent = baselineMeta.fileName + ' (tersimpan ' + fmtDateTime(baselineMeta.uploadedAt) + ')';
        renderBaselineInfo();
        refresh();
      }).catch(function () { showStatus('Baseline tersimpan tetapi gagal dibaca kembali.', true); });
    });
    sb.from('so_sessions').select('*').order('uploaded_at', { ascending: false }).limit(500).then(function (res) {
      if (res.error || !res.data || !res.data.length) { refresh(); return; }
      sessions = res.data.map(function (r) {
        return { id: r.id, fileName: r.file_name, soDate: r.so_date, uploadedAt: r.uploaded_at,
          inspector: r.inspector, location: r.location, rowCount: r.row_count, cocok: r.cocok, lebih: r.lebih,
          kurang: r.kurang, tidakAdaDiBin: r.tidak_ada_di_bin, itemTidakAda: r.item_tidak_ada,
          totalQtySO: r.total_qty_so, totalQtySistemBin: r.total_qty_sistem, saved: true };
      });
      var ids = sessions.map(function (s) { return s.id; });
      sb.from('so_results').select('*').in('session_id', ids).limit(10000).then(function (rr) {
        if (!rr.error && rr.data) {
          allResults = rr.data.map(function (r) {
            return { sessionId: r.session_id, item: r.item_no, description: r.description || '', uomSistem: r.uom_sistem || '',
              barcode: r.barcode || '', productNameAsli: r.item_no, inspector: r.inspector || '', location: r.location,
              file: r.file_name, qtySO: r.qty_so, uomSO: '', qtySistemBin: r.qty_sistem_bin, qtySistemTotal: r.qty_sistem_total,
              selisih: r.selisih, status: r.status,
              exportBatchId: r.export_batch_id || null, exportedAt: r.exported_at || null };
          });
        }
        refresh();
      });
    });
  }

  function compressBaseline(compactRows) {
    var json = JSON.stringify(compactRows);
    if (typeof CompressionStream !== 'undefined') {
      var stream = new Blob([json], { type: 'application/json' }).stream().pipeThrough(new CompressionStream('gzip'));
      return new Response(stream).arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf), bin = '';
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return { b64: btoa(bin), compressed: true };
      });
    }
    return Promise.resolve({ b64: btoa(unescape(encodeURIComponent(json))), compressed: false });
  }

  function decompressBaseline(b64, compressed) {
    var bin = atob(b64);
    if (!compressed) return Promise.resolve(JSON.parse(decodeURIComponent(escape(bin))));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text().then(function (t) { return JSON.parse(t); });
  }

  function saveBaseline(fileName, idx) {
    if (!sbReady) return Promise.resolve(false);
    return compressBaseline(idx.compactRows).then(function (packed) {
      return sb.from('so_stores').upsert({
        key: 'baseline', file_name: fileName, data_b64: packed.b64, compressed: packed.compressed,
        total_rows: idx.totalRows, distinct_items: idx.distinctItems, distinct_bins: idx.distinctBins,
        updated_at: new Date().toISOString()
      }, { onConflict: 'key' });
    }).then(function (res) { return !res.error; }).catch(function () { return false; });
  }

  function newId() {
    if (global.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 's-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  }

  function saveSession(session, results) {
    if (!sbReady) return Promise.resolve(false);
    var payload = {
      id: session.id, file_name: session.fileName, so_date: session.soDate, uploaded_at: session.uploadedAt,
      inspector: session.inspector, location: session.location, row_count: session.rowCount,
      cocok: session.cocok, lebih: session.lebih, kurang: session.kurang,
      tidak_ada_di_bin: session.tidakAdaDiBin, item_tidak_ada: session.itemTidakAda,
      total_qty_so: session.totalQtySO, total_qty_sistem: session.totalQtySistemBin
    };
    return sb.from('so_sessions').upsert(payload, { onConflict: 'id' }).then(function (res) {
      if (res.error) throw new Error(res.error.message);
      return sb.from('so_results').delete().eq('session_id', session.id);
    }).then(function (res) {
      if (res.error) throw new Error(res.error.message);
      var rows = results.map(function (r) {
        return { session_id: session.id, item_no: r.item, description: r.description, barcode: r.barcode,
          location: r.location, inspector: r.inspector, file_name: r.file, qty_so: r.qtySO,
          qty_sistem_bin: r.qtySistemBin, selisih: r.selisih, status: r.status,
          qty_sistem_total: r.qtySistemTotal, uom_sistem: r.uomSistem };
      });
      var chunks = [];
      for (var i = 0; i < rows.length; i += 200) chunks.push(rows.slice(i, i + 200));
      var chain = Promise.resolve();
      chunks.forEach(function (c) {
        chain = chain.then(function () { return sb.from('so_results').insert(c); }).then(function (r) {
          if (r.error) throw new Error(r.error.message);
        });
      });
      return chain;
    }).then(function () { return true; }).catch(function (err) { session.saveError = err.message; return false; });
  }

  // ---------- Render ----------
  function selectedDate() { return $('filterDate').value; }
  function selectedSessionId() { return $('filterSession').value; }

  function sessionsForSummary() {
    var d = selectedDate(), sid = selectedSessionId();
    return sessions.filter(function (s) {
      if (d && s.soDate !== d) return false;
      if (sid && s.id !== sid) return false;
      return true;
    });
  }
  function resultsForSummary() {
    var ids = {};
    sessionsForSummary().forEach(function (s) { ids[s.id] = true; });
    return allResults.filter(function (r) { return ids[r.sessionId]; });
  }

  function renderBaselineInfo() {
    if (!stockIndex) { $('baselineInfo').textContent = 'Baseline belum di-upload. Upload file item bin location (.xlsx) sekali sebagai acuan.'; return; }
    $('baselineInfo').textContent = 'Baseline: ' + (baselineMeta ? baselineMeta.fileName : '') + ' — ' +
      fmt(stockIndex.totalRows) + ' baris, ' + fmt(stockIndex.distinctItems) + ' item unik, ' +
      fmt(stockIndex.distinctBins) + ' bin, total qty sistem ' + fmt(stockIndex.totalQty) + '.';
  }

  function renderDateSessionFilters() {
    var dateSel = $('filterDate'), sessSel = $('filterSession');
    var curD = dateSel.value, curS = sessSel.value;
    var dates = [];
    sessions.forEach(function (s) { if (dates.indexOf(s.soDate) === -1) dates.push(s.soDate); });
    dates.sort().reverse();
    dateSel.innerHTML = '<option value="">Semua tanggal</option>';
    dates.forEach(function (d) { var o = document.createElement('option'); o.value = d; o.textContent = fmtDate(d); dateSel.appendChild(o); });
    // Default: semua tanggal (ringkasan gabungan). User yang mempersempit ke satu tanggal.
    if (curD && dates.indexOf(curD) !== -1) dateSel.value = curD;
    else dateSel.value = '';
    var list = sessions.filter(function (s) { var d = dateSel.value; return !d || s.soDate === d; });
    sessSel.innerHTML = '<option value="">Semua sesi tanggal ini</option>';
    list.forEach(function (s) {
      var o = document.createElement('option'); o.value = s.id;
      o.textContent = s.fileName + ' — ' + fmtDateTime(s.uploadedAt);
      sessSel.appendChild(o);
    });
    if (curS && list.some(function (s) { return s.id === curS; })) sessSel.value = curS;
  }

  function refresh() {
    renderBaselineInfo();
    renderDateSessionFilters();
    refreshExportAnnotations();
    var res = resultsForSummary();
    var sum = computeSummary(res, stockIndex);
    $('kpiTotal').textContent = fmt(sum.total);
    $('kpiCocok').textContent = fmt(sum.cocok);
    $('kpiLebih').textContent = fmt(sum.lebih);
    $('kpiKurang').textContent = fmt(sum.kurang);
    $('kpiTidak').textContent = fmt(sum.tidakDitemukan);
    $('kpiCakupan').textContent = fmt(sum.distinctSOItems) + ' / ' + fmt(sum.stockDistinctItems) + ' item (' + sum.cakupanPersen.toFixed(1).replace('.', ',') + '%)';
    $('kpiQtySO').textContent = fmt(sum.totalQtySO);
    $('kpiQtySistem').textContent = fmt(sum.totalQtySistemBin);
    $('summaryScope').textContent = 'Ringkasan gabungan untuk: ' + (selectedDate() ? 'tanggal SO ' + fmtDate(selectedDate()) : 'semua tanggal') +
      (selectedSessionId() ? ' — 1 sesi terpilih' : ' — ' + sessionsForSummary().length + ' sesi');
    renderGroupTable($('byLocation'), groupBy(res, function (r) { return r.location; }), 'Lokasi / Bin');
    renderSessionTable();
    renderTable(res);
    renderStockList();
    $('results').style.display = (stockIndex || sessions.length) ? 'block' : 'none';
  }

  function renderGroupTable(tbody, groups, labelCol) {
    tbody.innerHTML = '';
    tbody.parentElement.querySelector('thead tr').children[0].textContent = labelCol;
    groups.forEach(function (g) {
      var tr = document.createElement('tr');
      [g.nama, g.total, g.cocok, g.lebih, g.kurang, g.tidakDitemukan, g.qtySO, g.qtySistemBin].forEach(function (v, i) {
        var td = document.createElement('td');
        td.textContent = i === 0 ? v : fmt(v);
        if (i > 0) td.className = 'num';
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    if (!groups.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td'); td0.colSpan = 8; td0.textContent = 'Belum ada data untuk filter ini.';
      tr0.appendChild(td0); tbody.appendChild(tr0);
    }
  }

  function renderSessionTable() {
    var tbody = $('sessionBody');
    tbody.innerHTML = '';
    var list = sessionsForSummary().slice().sort(function (a, b) { return b.uploadedAt.localeCompare(a.uploadedAt); });
    list.forEach(function (s) {
      var tr = document.createElement('tr');
      function td(text, cls) { var d = document.createElement('td'); d.textContent = text; if (cls) d.className = cls; tr.appendChild(d); return d; }
      td(fmtDate(s.soDate));
      td(fmtDateTime(s.uploadedAt));
      td(s.fileName);
      td(s.location || '-');
      td(s.inspector || '-');
      td(fmt(s.rowCount), 'num');
      td(fmt(s.cocok), 'num'); td(fmt(s.lebih), 'num'); td(fmt(s.kurang), 'num');
      td(fmt(s.tidakAdaDiBin + s.itemTidakAda), 'num');
      var tdS = document.createElement('td');
      if (s.saved) { tdS.appendChild(el('span', 'badge cocok', 'TERSIMPAN')); }
      else {
        tdS.appendChild(el('span', 'badge kurang', 'BELUM TERSIMPAN'));
        var b = el('button', 'mini', 'Coba lagi');
        b.addEventListener('click', function () { retrySave(s); });
        tdS.appendChild(document.createTextNode(' ')); tdS.appendChild(b);
      }
      tr.appendChild(tdS);
      tbody.appendChild(tr);
    });
    if (!list.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td'); td0.colSpan = 11; td0.textContent = 'Belum ada sesi SO untuk filter ini.';
      tr0.appendChild(td0); tbody.appendChild(tr0);
    }
  }

  function statusClass(s) { return 'badge ' + s.toLowerCase().replace(/ /g, '-'); }

  function renderTable(baseRes) {
    var locSel = $('filterLocation');
    var curLoc = locSel.value;
    var locs = [];
    baseRes.forEach(function (r) { if (locs.indexOf(r.location) === -1) locs.push(r.location); });
    locs.sort();
    locSel.innerHTML = '<option value="">Semua lokasi</option>';
    locs.forEach(function (l) { var o = document.createElement('option'); o.value = l; o.textContent = l; locSel.appendChild(o); });
    locSel.value = curLoc;
    var list = filterDetailRows(baseRes, { status: $('filterStatus').value, location: curLoc, query: normStr($('search').value),
      exportStatus: $('filterExport').value, exportStatusOf: function (r) { return annOf(r).exportStatus; } });
    $('rowCount').textContent = 'Menampilkan ' + fmt(list.length) + ' dari ' + fmt(baseRes.length) + ' baris (filter tanggal/sesi di atas, ditambah filter di sini).';
    var tbody = $('detailBody');
    tbody.innerHTML = '';
    list.forEach(function (r) {
      var tr = document.createElement('tr');
      function td(text, cls) { var d = document.createElement('td'); d.textContent = text; if (cls) d.className = cls; tr.appendChild(d); return d; }
      td(r.item); td(r.description || '-'); td(r.barcode || '-'); td(r.location); td(r.inspector || '-'); td(r.file || '-');
      td(fmt(r.qtySO), 'num');
      td(r.qtySistemBin == null ? '-' : fmt(r.qtySistemBin), 'num');
      td(r.selisih == null ? '-' : (r.selisih > 0 ? '+' : '') + fmt(r.selisih), 'num');
      var tdS = document.createElement('td'); tdS.appendChild(el('span', statusClass(r.status), r.status)); tr.appendChild(tdS);
      td(fmt(r.qtySistemTotal), 'num');
      td(r.uomSistem || '-');
      var ann = annOf(r);
      var tdE = document.createElement('td');
      if (ann.exportStatus === 'SUDAH') {
        tdE.appendChild(el('span', 'badge cocok', 'Sudah di-export' + (ann.exportedAt ? ', ' + fmtTime(ann.exportedAt) : '')));
      } else if (ann.exportStatus === 'BERUBAH') {
        tdE.appendChild(el('span', 'badge berubah', 'Ada perubahan'));
        var det = document.createElement('div');
        det.className = 'export-detail';
        det.textContent = 'dulu ' + fmtDiff(ann.lastExportedSelisih) + ' → kini ' + fmtDiff(r.selisih);
        tdE.appendChild(det);
      } else {
        tdE.appendChild(el('span', 'badge belum', 'Belum di-export'));
      }
      tr.appendChild(tdE);
      tbody.appendChild(tr);
    });
  }

  // ---------- Semua Item Stock ----------
  var stockFilter = '', stockSearch = '', stockPage = 0;
  var STOCK_PAGE_SIZE = 50;

  function renderStockList() {
    var card = $('stockListCard');
    if (!stockIndex) { card.style.display = 'none'; return; }
    card.style.display = 'block';
    var list = buildStockItemList(stockIndex, resultsForSummary(), sessionsForSummary());
    var sudah = list.filter(function (r) { return r.sudahSO; }).length;
    $('stockCountTotal').textContent = fmt(list.length);
    $('stockCountSudah').textContent = fmt(sudah);
    $('stockCountBelum').textContent = fmt(list.length - sudah);
    $('stockScope').textContent = 'Status Sudah/Belum dihitung dari sesi SO yang sedang tampil (' +
      (selectedDate() ? 'tanggal SO ' + fmtDate(selectedDate()) : 'semua tanggal') +
      (selectedSessionId() ? ' — 1 sesi terpilih' : ' — ' + sessionsForSummary().length + ' sesi') + ').';
    var q = stockSearch.toLowerCase();
    var filtered = list.filter(function (r) {
      if (stockFilter === 'SUDAH' && !r.sudahSO) return false;
      if (stockFilter === 'BELUM' && r.sudahSO) return false;
      if (q && r.item.toLowerCase().indexOf(q) === -1 && r.description.toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    var pages = Math.max(1, Math.ceil(filtered.length / STOCK_PAGE_SIZE));
    if (stockPage >= pages) stockPage = pages - 1;
    if (stockPage < 0) stockPage = 0;
    var pageRows = filtered.slice(stockPage * STOCK_PAGE_SIZE, stockPage * STOCK_PAGE_SIZE + STOCK_PAGE_SIZE);
    $('stockRowCount').textContent = 'Menampilkan ' + fmt(pageRows.length) + ' dari ' + fmt(filtered.length) +
      ' item (dari total ' + fmt(list.length) + ' item stock). Halaman ' + (stockPage + 1) + ' dari ' + pages + '.';
    $('stockPrevBtn').disabled = stockPage === 0;
    $('stockNextBtn').disabled = stockPage >= pages - 1;
    var tbody = $('stockBody');
    tbody.innerHTML = '';
    pageRows.forEach(function (r) {
      var tr = document.createElement('tr');
      function td(text, cls) { var d = document.createElement('td'); d.textContent = text; if (cls) d.className = cls; tr.appendChild(d); return d; }
      td(r.item); td(r.description || '-');
      td(fmt(r.totalQty), 'num'); td(fmt(r.binCount), 'num');
      var tdS = document.createElement('td');
      tdS.appendChild(el('span', r.sudahSO ? 'badge cocok' : 'badge belum', r.sudahSO ? 'Sudah di-SO' : 'Belum di-SO'));
      tr.appendChild(tdS);
      var last = r.lastSO;
      if (last) {
        td(fmtDate(last.soDate)); td(last.file || '-'); td(last.location || '-');
        td(fmt(last.qtySO), 'num');
        td(last.qtySistemBin == null ? '-' : fmt(last.qtySistemBin), 'num');
        td(last.selisih == null ? '-' : (last.selisih > 0 ? '+' : '') + fmt(last.selisih), 'num');
        var tdSt = document.createElement('td'); tdSt.appendChild(el('span', statusClass(last.status), last.status)); tr.appendChild(tdSt);
      } else {
        td('—'); td('—'); td('—');
        td('—', 'num'); td('—', 'num'); td('—', 'num');
        td('—');
      }
      tbody.appendChild(tr);
    });
    if (!pageRows.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td'); td0.colSpan = 12; td0.textContent = 'Tidak ada item untuk filter ini.';
      tr0.appendChild(td0); tbody.appendChild(tr0);
    }
  }

  function retrySave(session) {
    var res = allResults.filter(function (r) { return r.sessionId === session.id; });
    saveSession(session, res).then(function (ok) {
      session.saved = ok;
      if (ok) showStatus('Sesi ' + session.fileName + ' berhasil disimpan ke Supabase.', false);
      else showStatus('Masih gagal menyimpan ' + session.fileName + ': ' + (session.saveError || 'periksa koneksi Supabase.'), true);
      refresh();
    });
  }

  function exportCSV() {
    // Export mengikuti SEMUA filter yang sedang tampil di tabel detail
    // (tanggal/sesi + status + lokasi + pencarian + status export).
    var res = filterDetailRows(resultsForSummary(), { status: $('filterStatus').value, location: $('filterLocation').value,
      query: normStr($('search').value), exportStatus: $('filterExport').value,
      exportStatusOf: function (r) { return annOf(r).exportStatus; } });
    if (!res.length) return;
    // Baris "Sudah di-export" yang ikut ter-export ulang TANPA perubahan:
    // minta konfirmasi dulu supaya tidak dobel tanpa sengaja.
    var alreadyCount = res.filter(function (r) { return annOf(r).exportStatus === 'SUDAH'; }).length;
    if (alreadyCount && !window.confirm(alreadyCount + ' baris sudah pernah di-export — export ulang?')) return;
    var batchId = nextBatchId(exportBatches, todayLocal());
    var sessById = {};
    sessions.forEach(function (s) { sessById[s.id] = s; });
    var csv = buildExportCSV(res, sessById, batchId, annOf);
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'hasil-stock-opname-' + batchId + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    recordExport(batchId, res);
  }

  // Catat export ke Supabase: 1 baris di so_exports + stempel batch pada tiap
  // baris so_results yang ikut ter-export. File SUDAH terunduh sebelum fungsi
  // ini dipanggil; bila pencatatan gagal, file tetap ada tapi status tidak
  // tersimpan — tampilkan peringatan jelas, jangan diam-diam menganggap tercatat.
  function recordExport(batchId, rows) {
    if (!sbReady) {
      showStatus('File terunduh, tetapi status export gagal tersimpan — Supabase belum terhubung. Baris tetap tampil sebagai "Belum di-export".', true);
      return;
    }
    var exportedAt = new Date().toISOString();
    var fileNames = [];
    rows.forEach(function (r) { if (fileNames.indexOf(r.file) === -1) fileNames.push(r.file); });
    sb.from('so_exports').insert({ batch_id: batchId, exported_at: exportedAt, row_count: rows.length, file_names: fileNames.join(', ') }).then(function (res) {
      if (res.error) throw new Error(res.error.message);
      var chain = Promise.resolve();
      rows.forEach(function (r) {
        chain = chain.then(function () {
          return sb.from('so_results').update({ export_batch_id: batchId, exported_at: exportedAt })
            .eq('session_id', r.sessionId).eq('item_no', r.item).eq('location', r.location);
        }).then(function (rr) { if (rr.error) throw new Error(rr.error.message); });
      });
      return chain;
    }).then(function () {
      exportBatches.push(batchId);
      rows.forEach(function (r) { r.exportBatchId = batchId; r.exportedAt = exportedAt; });
      refresh();
      showStatus('Export ' + batchId + ' tersimpan: ' + rows.length + ' baris ditandai "Sudah di-export".', false);
    }).catch(function (err) {
      showStatus('File terunduh, tetapi status export gagal tersimpan — periksa koneksi' + (err && err.message ? ': ' + err.message : '') + '. Bila tabel so_exports belum ada, jalankan supabase/migration-export-status.sql di Supabase SQL Editor.', true);
    });
  }

  // ---------- Reset / Hapus Semua Data ----------
  // SATU klik tombol TIDAK menghapus apa pun: tampil dulu dialog konfirmasi
  // berisi jumlah data yang akan dihapus. Penghapusan hanya jalan bila
  // Salim-sama mengonfirmasi, dan tidak bisa dibatalkan.
  function resetAllData() {
    if (!sbReady) { showStatus('Reset dibatalkan — Supabase belum terhubung. Data di halaman ini hanya tampil di sesi ini; muat ulang halaman untuk keadaan kosong.', true); return; }
    var summary = buildResetSummary({
      baseline: stockIndex ? { totalRows: stockIndex.totalRows, distinctItems: stockIndex.distinctItems } : null,
      sessions: sessions, resultCount: allResults.length, exportBatches: exportBatches
    });
    if (!window.confirm(resetConfirmText(summary))) return;
    var failed = [];
    var chain = Promise.resolve();
    resetTableTargets().forEach(function (t) {
      chain = chain.then(function () {
        return sb.from(t.table).delete().not(t.column, 'is', null);
      }).then(function (res) {
        if (res.error) {
          // so_exports boleh belum ada (migrasi belum diterapkan) — anggap sudah kosong.
          if (t.table === 'so_exports' && isMissingTableError(res.error)) return;
          failed.push(t.table);
        }
      }).catch(function () { failed.push(t.table); });
    });
    chain.then(function () {
      if (failed.length) {
        showStatus('Reset TIDAK selesai — gagal menghapus tabel: ' + failed.join(', ') + '. Data yang gagal dihapus MASIH ADA. Periksa koneksi lalu coba lagi.', true);
        loadFromSupabase(); loadExportBatches();
        return;
      }
      stockIndex = null; baselineMeta = null;
      sessions = []; allResults = [];
      exportBatches = []; exportAnn = {};
      stockFilter = ''; stockSearch = ''; stockPage = 0;
      var sf = $('stockFile'); if (sf) sf.value = '';
      var sof = $('soFiles'); if (sof) sof.value = '';
      $('stockFileName').textContent = 'Belum ada baseline';
      $('soFileName').textContent = 'Belum ada file dipilih — pilih file CSV hasil SO';
      refresh();
      showStatus('Semua data sudah dihapus. Dashboard kembali kosong — upload baseline dan file SO dari nol.', false);
    });
  }

  function onStockFile(file) {
    if (!file) return;
    if (typeof XLSX === 'undefined') { showStatus('Pustaka SheetJS belum termuat. Periksa koneksi internet lalu muat ulang halaman.', true); return; }
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var wb = XLSX.read(e.target.result, { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        var idx = buildStockIndex(rows);
        if (idx.error) { showStatus(idx.error, true); return; }
        stockIndex = idx;
        baselineMeta = { fileName: file.name, uploadedAt: new Date().toISOString(), totalRows: idx.totalRows };
        $('stockFileName').textContent = file.name;
        renderBaselineInfo();
        showStatus('Baseline dimuat: ' + fmt(idx.totalRows) + ' baris, ' + fmt(idx.distinctItems) + ' item, ' + fmt(idx.distinctBins) + ' bin. Menyimpan baseline ke Supabase...', false);
        saveBaseline(file.name, idx).then(function (ok) {
          if (ok) showStatus('Baseline tersimpan di Supabase. Sekarang upload file CSV hasil SO — tiap file langsung masuk sebagai 1 sesi.', false);
          else showStatus('Baseline tampil di halaman ini, tetapi GAGAL tersimpan ke Supabase (tabel so_stores belum ada / belum terhubung). Upload baseline ulang setelah schema.sql dijalankan.', true);
          refresh();
        });
      } catch (err) { showStatus('Gagal membaca file stock: ' + err.message, true); }
    };
    reader.readAsArrayBuffer(file);
  }

  function onSoFiles(files) {
    if (!files || !files.length) return;
    if (!stockIndex) { showStatus('Upload file baseline stock (.xlsx) dulu — hasil SO tidak bisa dibandingkan tanpa acuan stock.', true); return; }
    Array.prototype.forEach.call(files, function (file) {
      var reader = new FileReader();
      reader.onload = function (e) {
        var parsed = parseCSV(e.target.result);
        if (!parsed.length) { showStatus(file.name + ': tidak ada baris yang bisa dibaca (periksa header Barcode, ProductName, Inspector, Location, Quantity).', true); return; }
        var out = compareSession(stockIndex, parsed, file.name);
        var session = out.session;
        session.id = newId(); session.saved = false;
        $('soFileName').textContent = file.name + ' (' + out.results.length + ' baris)';
        // Upload ulang file yang sama di hari yang sama: ganti sesi lama itu (append per file, bukan duplikat)
        var dup = sessions.filter(function (s) { return s.fileName === file.name; });
        dup.forEach(function (d) {
          sessions = sessions.filter(function (s) { return s.id !== d.id; });
          allResults = allResults.filter(function (r) { return r.sessionId !== d.id; });
        });
        sessions.push(session);
        out.results.forEach(function (r) { r.sessionId = session.id; allResults.push(r); });
        refresh();
        showStatus('Sesi ' + file.name + ' masuk (' + out.results.length + ' baris: ' + session.cocok + ' cocok, ' + session.lebih + ' lebih, ' + session.kurang + ' kurang). Menyimpan ke Supabase...', false);
        saveSession(session, out.results).then(function (ok) {
          session.saved = ok;
          if (ok) showStatus('Sesi ' + file.name + ' tersimpan di Supabase dan tetap tampil besok.', false);
          else showStatus('Sesi ' + file.name + ' tampil di halaman ini, tetapi GAGAL tersimpan: ' + (session.saveError || 'Supabase belum terhubung.') + ' Tekan "Coba lagi" di daftar sesi.', true);
          refresh();
        });
      };
      reader.readAsText(file);
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    $('stockFile').addEventListener('change', function (e) { onStockFile(e.target.files[0]); });
    $('soFiles').addEventListener('change', function (e) { onSoFiles(e.target.files); });
    $('filterDate').addEventListener('change', refresh);
    $('filterSession').addEventListener('change', refresh);
    $('filterStatus').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('filterLocation').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('filterExport').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('search').addEventListener('input', function () { renderTable(resultsForSummary()); });
    $('stockFilter').addEventListener('change', function (e) { stockFilter = e.target.value; stockPage = 0; renderStockList(); });
    $('stockSearch').addEventListener('input', function (e) { stockSearch = e.target.value; stockPage = 0; renderStockList(); });
    $('stockPrevBtn').addEventListener('click', function () { if (stockPage > 0) { stockPage--; renderStockList(); } });
    $('stockNextBtn').addEventListener('click', function () { stockPage++; renderStockList(); });
    $('exportBtn').addEventListener('click', exportCSV);
    $('resetBtn').addEventListener('click', resetAllData);
    initSupabase();
    refresh();
  });
})(typeof window !== 'undefined' ? window : globalThis);
