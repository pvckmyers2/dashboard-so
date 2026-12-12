/* Dashboard SO — Stock Opname vs Stock Sistem (model: baseline 2 PT + N sesi SO per hari)
 * Semua perhitungan di sisi klien. File mentah TIDAK diunggah utuh ke server.
 * Yang disimpan di Supabase:
 *  - Baseline stock per PT (Lyra + MNH) sebagai JSON terkompresi di tabel so_stores
 *    (key='baseline-lyra' / 'baseline-mnh'; key lama 'baseline' dianggap Lyra).
 *    Di sisi klien kedua baseline digabung: qty per (item, bin) dijumlahkan,
 *    dan rinciannya per PT tetap ditampilkan.
 *  - Setiap file SO menjadi 1 sesi di so_sessions + hasil per baris di so_results (append, bukan replace).
 * Kunci join: ProductName SO (buang satu awalan huruf C bila sisanya diawali angka)
 *   = Item No. di stock. Location SO = Bin Code di stock. Barcode TIDAK dipakai sebagai kunci.
 */
(function (global) {
  'use strict';

  function normStr(v) { return String(v == null ? '' : v).trim(); }
  // Kunci bin: huruf besar tanpa spasi — lokasi SO "lt 3B" harus ketemu bin
  // stock "LT3B". Bin di file stock tidak pernah memakai spasi, jadi aman.
  function normKey(v) { return normStr(v).toUpperCase().replace(/\s+/g, ''); }
  // Kode lokasi/bin tidak memakai spasi: "lt 3B" -> "LT3B". Dipakai saat file
  // SO dibaca dan saat data lama dimuat, supaya tampilan, filter, ringkasan
  // per lokasi, dan stempel export semuanya memakai kode yang sama.
  function normalizeLocation(v) { return normKey(v); }

  // Menu login awal: username admin. Password TIDAK disimpan polos di kode —
  // yang disimpan hanya hash SHA-256-nya. Sesi login bertahan selama tab dibuka.
  var LOGIN_USER = 'admin';
  var LOGIN_PASS_HASH = '2880b0a4897cbd89dffd60e0698ed22cd86285fda7d6a546207aa48f2c72fb2e';
  var AUTH_KEY = 'so-auth';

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
        location: normalizeLocation(cells[iLoc]),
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
        iPick = col('pick qty.'), iBin = col('bin code'), iUom = col('unit of measure code');
    var byBin = {}, byItem = {}, totalQty = 0, dataRows = 0, compactRows = [];
    var bins = {}, descs = {}, uoms = {};
    for (var i = headerIdx + 1; i < rows.length; i++) {
      var cells = rows[i] || [];
      var item = normalizeItemNo(cells[iItem]);
      if (!item) continue;
      var bin = normKey(cells[iBin]);
      // Qty sistem = Quantity dikurang Pick Qty (barang yang sudah di-pick
      // tidak lagi fisik di bin). File tanpa kolom Pick Qty dianggap pick 0.
      var qty = parseQty(cells[iQty]) - (iPick >= 0 ? parseQty(cells[iPick]) : 0);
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

  // ---------- Baseline 2 PT (Lyra + MNH) ----------
  // PT yang dikenal dashboard. Urutan ini juga dipakai saat menampilkan rincian.
  var PT_LYRA = 'Lyra', PT_MNH = 'MNH';
  var PT_ORDER = [PT_LYRA, PT_MNH];
  var BASELINE_KEY = { Lyra: 'baseline-lyra', MNH: 'baseline-mnh' };
  // Stock zone MODA/TATYA: dua file, satu per PT — sama seperti baseline,
  // digabung per (item, bin) dengan rincian PT.
  var ZONE_KEY = { Lyra: 'zone-lyra', MNH: 'zone-mnh' };
  var BASELINE_LEGACY_KEY = 'baseline'; // key lama, dianggap Lyra

  // Gabung index per PT menjadi satu index gabungan. Per pasangan (item, bin),
  // qty dijumlahkan dari kedua PT; rinciannya disimpan di byBinPT/byItemPT.
  // perPT: {Lyra: idx|null, MNH: idx|null} — idx dari buildStockIndex /
  // buildStockIndexFromCompact. Index hasil punya bentuk yang sama dengan index
  // biasa (byBin, byItem, totalRows, ...) ditambah byBinPT, byItemPT, pts.
  function mergeStockIndexes(perPT) {
    var byBin = {}, byItem = {}, byBinPT = {}, byItemPT = {};
    var totalRows = 0, totalQty = 0, bins = {}, descs = {}, uoms = {}, compactRows = [];
    var pts = [];
    PT_ORDER.forEach(function (pt) {
      var idx = perPT ? perPT[pt] : null;
      if (!idx) return;
      pts.push(pt);
      totalRows += idx.totalRows || 0;
      totalQty += idx.totalQty || 0;
      Object.keys(idx.byBin || {}).forEach(function (key) {
        byBin[key] = (byBin[key] || 0) + idx.byBin[key];
        (byBinPT[key] = byBinPT[key] || {})[pt] = ((byBinPT[key][pt]) || 0) + idx.byBin[key];
        bins[key.split('|')[1]] = true;
      });
      Object.keys(idx.byItem || {}).forEach(function (item) {
        var t = idx.byItem[item].total || 0;
        if (!byItem[item]) byItem[item] = { total: 0 };
        byItem[item].total += t;
        (byItemPT[item] = byItemPT[item] || {})[pt] = ((byItemPT[item][pt]) || 0) + t;
        if (!descs[item] && idx.byItem[item].description) descs[item] = idx.byItem[item].description;
        if (!uoms[item] && idx.byItem[item].uom) uoms[item] = idx.byItem[item].uom;
      });
      (idx.compactRows || []).forEach(function (c) { compactRows.push(c); });
    });
    Object.keys(byItem).forEach(function (it) { byItem[it].description = descs[it] || ''; byItem[it].uom = uoms[it] || ''; });
    return { byBin: byBin, byItem: byItem, byBinPT: byBinPT, byItemPT: byItemPT, pts: pts,
      totalRows: totalRows, distinctItems: Object.keys(byItem).length,
      distinctBins: Object.keys(bins).length, totalQty: totalQty, compactRows: compactRows };
  }

  // "Lyra 410 + MNH 5" / "Lyra 149" / "" (bila tidak ada rincian PT).
  function formatPTBreakdown(ptMap) {
    var parts = [];
    PT_ORDER.forEach(function (pt) { if (ptMap && ptMap[pt] != null) parts.push(pt + ' ' + fmt(ptMap[pt])); });
    return parts.join(' + ');
  }

  // "415 (Lyra 410 + MNH 5)" / "149 (Lyra 149)" / "0" (tanpa rincian PT).
  function formatQtyPT(qty, ptMap) {
    var b = formatPTBreakdown(ptMap);
    return b ? fmt(qty) + ' (' + b + ')' : fmt(qty);
  }

  // PT-PT yang punya stock untuk (item, bin) baris ini. Kosong bila item tidak
  // ada di bin itu di PT mana pun (misal TIDAK ADA DI BIN / ITEM TIDAK ADA).
  function stockPTsForRow(r, stock) {
    if (!stock || !stock.byBinPT) return [];
    var m = stock.byBinPT[r.item + '|' + normKey(r.location)];
    return m ? Object.keys(m) : [];
  }

  // Hitung ulang SATU baris hasil SO terhadap index stock (gabungan) yang sedang
  // dipakai. Dipakai saat baseline berubah (misal MNH baru di-upload) supaya sesi
  // lama ikut dihitung ulang: qty sistem, selisih, dan status diperbarui, sementara
  // identitas baris (sesi, item, bin, file) dan jejak export-nya tidak disentuh.
  function recomputeResultRow(r, stock) {
    var item = normalizeItemNo(r.item);
    var bin = normKey(r.location);
    r.item = item;
    var inStock = stock && Object.prototype.hasOwnProperty.call(stock.byItem, item);
    var sysBin = inStock ? stock.byBin[item + '|' + bin] : undefined;
    var sysTotal = inStock ? stock.byItem[item].total : 0;
    var status, diff = null;
    if (!inStock) status = 'ITEM TIDAK ADA';
    else if (sysBin === undefined) status = 'TIDAK ADA DI BIN';
    else { diff = r.qtySO - sysBin; status = diff === 0 ? 'COCOK' : (diff > 0 ? 'LEBIH' : 'KURANG'); }
    r.qtySistemBin = sysBin === undefined ? null : sysBin;
    r.qtySistemTotal = sysTotal;
    r.selisih = diff;
    r.status = status;
    if (inStock) {
      r.description = stock.byItem[item].description || '';
      r.uomSistem = stock.byItem[item].uom || '';
    } else {
      r.description = '';
      r.uomSistem = '';
    }
    return r;
  }

  // Ganti kode item satu baris hasil SO (koreksi salah ketik saat SO, misal
  // KC30X40 seharusnya KC30X40A), lalu hitung ulang baris itu terhadap
  // baseline supaya status/selisih langsung benar. Mengembalikan kode LAMA
  // (untuk update baris yang sama di Supabase), atau null bila kode baru
  // kosong / sama dengan kode sekarang (tidak ada perubahan).
  function editResultItemCode(r, newCode, stock) {
    if (!r) return null;
    var code = normalizeItemNo(newCode);
    if (!code || code === r.item) return null;
    var old = r.item;
    r.item = code;
    if (stock) recomputeResultRow(r, stock);
    return old;
  }

  // Hitung ulang ringkasan tiap sesi dari baris-barisnya (yang sudah dihitung ulang).
  function recomputeSessionSummaries(sessions, results, stock) {
    (sessions || []).forEach(function (s) {
      var rs = (results || []).filter(function (r) { return r.sessionId === s.id; });
      var sum = computeSummary(rs, stock);
      s.rowCount = rs.length;
      s.cocok = sum.cocok; s.lebih = sum.lebih; s.kurang = sum.kurang;
      s.tidakAdaDiBin = sum.tidakAdaDiBin; s.itemTidakAda = sum.itemTidakAda;
      s.totalQtySO = sum.totalQtySO; s.totalQtySistemBin = sum.totalQtySistemBin;
    });
    return sessions;
  }

  // Hitung ulang SEMUA baris hasil + ringkasan sesi terhadap stock gabungan.
  function recomputeAllResults(results, sessions, stock) {
    if (!stock) return;
    (results || []).forEach(function (r) { recomputeResultRow(r, stock); });
    recomputeSessionSummaries(sessions, results, stock);
  }

  // soRows: [{barcode, productName, inspector, location, quantity, uom, file}]
  // Mengembalikan { session, results } — session berisi ringkasan, results berisi baris detail.
  function compareSession(stock, soRows, fileName, uploadedAtISO) {
    var uploadedAt = uploadedAtISO || new Date().toISOString();
    var soDate = parseSoDate(fileName, uploadedAt.slice(0, 10));
    var inspector = '', location = '';
    soRows.forEach(function (r) { if (!inspector && r.inspector) inspector = r.inspector; if (!location && r.location) location = normalizeLocation(r.location); });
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
        location: normalizeLocation(so.location), file: fileName, qtySO: so.quantity, uomSO: so.uom,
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
  // opts: {status, location, query, exportStatus, exportStatusOf, pt, ptOf, inspectors} —
  // query dicari di Item No., deskripsi, barcode; exportStatus: '', 'BELUM',
  // 'SUDAH', 'BERUBAH'; pt: '', 'Lyra', 'MNH' — baris tampil bila stock
  // (item, bin)-nya mencakup PT itu; baris tanpa PT (misal TIDAK ADA DI BIN)
  // hanya tampil bila pt kosong ("Semua PT"). inspectors: [] = semua inspector;
  // bila terisi, baris tampil hanya bila inspector-nya termasuk yang dipilih.
  function filterDetailRows(baseRes, opts) {
    var st = opts.status || '', loc = opts.location || '', q = (opts.query || '').toLowerCase();
    var ex = opts.exportStatus || '', pt = opts.pt || '';
    var insp = opts.inspectors || [];
    return (baseRes || []).filter(function (r) {
      if (st && r.status !== st) return false;
      if (loc && r.location !== loc) return false;
      if (q && (r.item.toLowerCase().indexOf(q) === -1 && r.description.toLowerCase().indexOf(q) === -1 && r.barcode.indexOf(q) === -1)) return false;
      if (insp.length && insp.indexOf(r.inspector || '') === -1) return false;
      if (ex) {
        var es = opts.exportStatusOf ? opts.exportStatusOf(r) : r.exportStatus;
        if (es !== ex) return false;
      }
      if (pt) {
        var pts = opts.ptOf ? opts.ptOf(r) : (r.pts || []);
        if (pts.indexOf(pt) === -1) return false;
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

  // Baris hasil SO yang stempel export terakhirnya adalah batch ini
  // (untuk menu Riwayat Export -> Lihat isi batch). Baris yang sesudahnya
  // ter-export ulang di batch lain tidak lagi muncul di batch lama.
  function exportBatchRows(results, batchId) {
    return (results || []).filter(function (r) { return r.exportBatchId === batchId; });
  }

  // Urutkan riwayat export: terbaru di atas (waktu export, lalu kode batch).
  function sortExportHistory(list) {
    return (list || []).slice().sort(function (a, b) {
      var t = String(b.exportedAt || '').localeCompare(String(a.exportedAt || ''));
      return t !== 0 ? t : String(b.batchId || '').localeCompare(String(a.batchId || ''));
    });
  }

  // Status export per baris. Dihitung dari SELURUH hasil (bukan hanya yang
  // terfilter tanggal/sesi), karena baris terbaru untuk satu item+bin bisa
  // berada di luar filter yang sedang tampil.
  // results: [{item, location, selisih, selisihTersimpan, sessionId, file,
  //   exportBatchId, exportedAt}] — selisihTersimpan adalah selisih yang
  //   tersimpan di database untuk baris itu. Untuk baris ter-export, nilai
  //   itu adalah patokan selisih yang terakhir di-export/diproses ERP:
  //   recordExport menulis selisih saat export ke database, dan hitung ulang
  //   karena baseline berubah hanya mengubah tampilan, bukan patokan ini.
  // sessions: [{id, soDate, uploadedAt}] — untuk menentukan baris terbaru.
  // Mengembalikan peta kunci-baris -> {exportStatus, exportBatchId, exportedAt,
  //   lastExportedSelisih, koreksi} dengan exportStatus:
  //   'BELUM'  — baris ini belum pernah di-export dan tidak ada export
  //              sebelumnya untuk item+bin yang sama.
  //   'SUDAH'  — baris ini pernah di-export dan selisihnya tidak berubah dari
  //              patokan, ATAU hasil terbaru untuk item+bin ini selisihnya
  //              SAMA dengan patokan terakhir di-export.
  //   'BERUBAH' — hasil terbaru untuk item+bin ini selisihnya BERBEDA dari
  //              patokan terakhir di-export (hitungan ulang di file baru,
  //              ATAU baris ter-export yang sama berubah karena baseline/
  //              rumus berubah); koreksi = selisih baru - patokan. Hanya
  //              baris TERBARU yang bisa BERUBAH supaya koreksi tidak dobel
  //              bila ada hitungan ulang yang lebih baru.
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
      // Patokan selisih terakhir di-export untuk satu baris ter-export.
      function benchmarkOf(r) { return r.selisihTersimpan != null ? r.selisihTersimpan : r.selisih; }
      rows.forEach(function (r) {
        var ann = { exportStatus: 'BELUM', exportBatchId: null, exportedAt: null, lastExportedSelisih: null, koreksi: null };
        if (r.exportBatchId) {
          ann.exportBatchId = r.exportBatchId;
          ann.exportedAt = r.exportedAt || null;
          ann.lastExportedSelisih = benchmarkOf(r);
          if (r === newest && r.selisih !== benchmarkOf(r)) {
            // Baris ter-export yang sama berubah (baseline/rumus/edit kode):
            // ERP sudah memproses patokan lama, jadi tampilkan koreksinya.
            ann.exportStatus = 'BERUBAH';
            ann.koreksi = (r.selisih == null || benchmarkOf(r) == null) ? null : r.selisih - benchmarkOf(r);
          } else {
            ann.exportStatus = 'SUDAH';
          }
        } else if (lastExported && r === newest) {
          ann.exportBatchId = lastExported.exportBatchId;
          ann.exportedAt = lastExported.exportedAt || null;
          ann.lastExportedSelisih = benchmarkOf(lastExported);
          if (r.selisih === benchmarkOf(lastExported)) {
            ann.exportStatus = 'SUDAH';
          } else {
            ann.exportStatus = 'BERUBAH';
            ann.koreksi = (r.selisih == null || benchmarkOf(lastExported) == null) ? null : r.selisih - benchmarkOf(lastExported);
          }
        }
        out[exportRowKey(r)] = ann;
      });
    });
    return out;
  }

  // ---------- Keterangan (kolom di samping Status) ----------
  // Keterangan per baris hasil SO.
  // zoneAvailableFor (opsional): fungsi (item) -> SISA stock zone item itu
  // (stock awal zone - total yang sudah terpakai lewat export).
  //   - undefined: file zone BELUM dimuat -> "file zone belum dimuat".
  //   - null / <= 0: item tidak ada di zone itu / sudah habis -> ": 0".
  //   - > 0: ": {sisa}" — ANGKA APA ADANYA, tanpa alarm "tidak cukup".
  //     Bila angka zone (misal 8) lebih kecil dari selisih (+63), itu artinya
  //     memang barangnya selisih — pembaca paham dari perbandingan dengan
  //     kolom Selisih. JANGAN membunyikannya sebagai peringatan.
  // Data zone MODA/TATYA: dua file (Lyra + MNH), digabung per PT.
  // ITEM TIDAK ADA: item tidak ada di baseline SENTUL, tapi mungkin tercatat
  // di zone — tampilkan sisa stock zone-nya ("Ada di ZONE MODA/TATYA: X")
  // supaya jelas itemnya nyangkut di zone, bukan hilang. Tidak ada di zone /
  // file zone belum dimuat -> tetap '—' (jangan mengarang).
  function keteranganForRow(r, zoneAvailableFor) {
    if (!r) return '—';
    if (r.status === 'KURANG') return 'Diproses di ERP';
    if (r.status === 'LEBIH') {
      if (typeof zoneAvailableFor !== 'function') return 'Ambil stock dari ZONE MODA/TATYA — file zone belum dimuat';
      var avail = zoneAvailableFor(r.item);
      if (avail === undefined) return 'Ambil stock dari ZONE MODA/TATYA — file zone belum dimuat';
      if (avail == null || avail <= 0) return 'Ambil stock dari ZONE MODA/TATYA: 0';
      return 'Ambil stock dari ZONE MODA/TATYA: ' + fmt(avail);
    }
    if (r.status === 'ITEM TIDAK ADA') {
      if (typeof zoneAvailableFor !== 'function') return '—';
      var z = zoneAvailableFor(r.item);
      if (z === undefined || z === null) return '—';
      return 'Ada di ZONE MODA/TATYA: ' + fmt(Math.max(0, z));
    }
    return '—';
  }

  // ---------- Ledger pemakaian stock zone MODA/TATYA ----------
  // Stock zone BERKURANG setiap kali dipakai export: tiap export baris LEBIH
  // mengurangi stock zone item itu sebesar selisihnya (koreksi bila ada
  // perubahan). Ketersediaan = stock awal zone - total yang sudah terpakai.
  // allocations: [{item, location, qty}] — pemakaian yang sudah TERCATAT
  // (dari Supabase, so_zone_allocations). location = bin SO baris itu.
  // Pengurangan HANYA terjadi saat export benar-benar diunduh dan tercatat;
  // export yang gagal tercatat tidak mengurangi stock.
  function zoneUsedByItem(allocations, item) {
    var used = 0;
    (allocations || []).forEach(function (a) { if (a.item === item) used += (+a.qty || 0); });
    return used;
  }

  // Total yang sudah dialokasikan untuk satu (item, bin) — dipakai untuk
  // menghitung koreksi: pengembalian tidak boleh melebihi yang pernah diambil.
  function zoneAllocatedForBin(allocations, item, location) {
    var used = 0;
    (allocations || []).forEach(function (a) { if (a.item === item && (a.location || '') === (location || '')) used += (+a.qty || 0); });
    return used;
  }

  // Sisa stock zone item itu. zoneIndex: hasil buildStockIndex file zone
  // (null/undefined bila file zone belum dimuat).
  // Mengembalikan: undefined (file zone belum dimuat), null (item tidak ada di
  // zone), atau angka sisa (>= 0, dijepit di 0 bila pemakaian melebihi stock).
  function zoneRemaining(zoneIndex, allocations, item) {
    if (!zoneIndex || !zoneIndex.byItem) return undefined;
    if (!Object.prototype.hasOwnProperty.call(zoneIndex.byItem, item)) return null;
    var remain = (zoneIndex.byItem[item].total || 0) - zoneUsedByItem(allocations, item);
    return remain < 0 ? 0 : remain;
  }

  // Alokasi yang dihasilkan SATU export. Untuk tiap (item, bin) di dalam export
  // ini (hanya baris TERBARU tiap kelompok yang dihitung), target alokasi =
  // kebutuhan sekarang (selisih bila status LEBIH, selain itu 0).
  // - Kebutuhan NAIK: tambahan = target - yang sudah dialokasikan untuk bin
  //   itu, DIJEPIT pada sisa stock zone item itu. Yang bisa diambil maksimal
  //   sebesar stock zone yang tersedia: bila zone 8 dan selisih +63, yang
  //   terpakai 8, dan 55 sisanya tetap selisih — bukan diambil dari ketiadaan.
  // - Kebutuhan TURUN: alokasi negatif sebesar penurunannya (stock kembali ke
  //   zone); tidak pernah lebih dari yang pernah dialokasikan untuk bin itu.
  // - Baris SUDAH yang di-export ulang tanpa perubahan -> alokasi 0 (tidak dobel).
  // - Bila data zone belum dimuat ATAU item tidak ada di zone -> tidak ada
  //   alokasi yang tercatat (tidak bisa mengambil dari ketiadaan).
  // Dua bin dari item yang sama dalam satu export berbagi sisa stock item itu
  // (dihitung berurutan sesuai urutan baris).
  // rows: baris yang diekspor; sessById: {sessionId: session} (untuk urutan
  // terbaru); zoneIndex: index zone gabungan (null bila belum dimuat);
  // allocations: ledger yang sudah tercatat; zone: nama zone.
  function zoneAllocationsForExport(rows, sessById, zoneIndex, allocations, zone) {
    var groups = {};
    (rows || []).forEach(function (r) {
      var k = r.item + '|' + (r.location || '');
      (groups[k] = groups[k] || []).push(r);
    });
    function rowKey(r) { var s = (sessById && sessById[r.sessionId]) || {}; return [s.soDate || '', s.uploadedAt || '', r.file || ''].join('|'); }
    var out = [];
    var usedInThisExport = {}; // item -> total yang dialokasikan export ini
    Object.keys(groups).forEach(function (k) {
      var rs = groups[k].slice().sort(function (a, b) { var ka = rowKey(a), kb = rowKey(b); return ka < kb ? -1 : ka > kb ? 1 : 0; });
      var newest = rs[rs.length - 1];
      var initial = (!zoneIndex || !zoneIndex.byItem || !zoneIndex.byItem[newest.item]) ? null : (zoneIndex.byItem[newest.item].total || 0);
      if (initial == null) return; // data zone belum dimuat / item tidak ada di zone
      var prev = zoneAllocatedForBin(allocations, newest.item, newest.location);
      var cur = (newest.status === 'LEBIH' && newest.selisih != null && newest.selisih > 0) ? newest.selisih : 0;
      var delta = 0;
      if (cur > prev) {
        var remaining = initial - zoneUsedByItem(allocations, newest.item) - (usedInThisExport[newest.item] || 0);
        if (remaining < 0) remaining = 0;
        delta = Math.min(cur - prev, remaining);
      } else if (cur < prev) {
        delta = cur - prev; // pengembalian, selalu boleh (<= yang pernah diambil)
      }
      if (delta !== 0) {
        out.push({ item: newest.item, location: newest.location || '', zone: zone || 'MODA/TATYA', qty: delta });
        usedInThisExport[newest.item] = (usedInThisExport[newest.item] || 0) + delta;
      }
    });
    return out;
  }

  // Daftar nilai Zone Code yang ada di baris-baris xlsx (header: 1).
  // Dipakai untuk memastikan file zone yang di-upload memang berzona MODA/TATYA.
  function distinctZoneCodes(rows) {
    var headerIdx = -1, header = null;
    for (var r = 0; r < rows.length; r++) {
      var names = (rows[r] || []).map(function (c) { return normStr(c).toLowerCase(); });
      if (names.indexOf('zone code') !== -1) { headerIdx = r; header = names; break; }
    }
    if (headerIdx === -1) return [];
    var iZone = header.indexOf('zone code');
    var out = [];
    for (var i = headerIdx + 1; i < rows.length; i++) {
      var z = normStr((rows[i] || [])[iZone]);
      if (z && out.indexOf(z) === -1) out.push(z);
    }
    return out;
  }

  // Bangun isi CSV export (murni, bisa diuji Node).
  // rows: baris yang diekspor (sudah terfilter); sessById: {sessionId: session};
  // batchId: nomor batch export ini; annOf: fungsi (row) -> anotasi computeExportStatus.
  // ptOf (opsional): fungsi (row) -> {bin: {PT: qty}, total: {PT: qty}} untuk kolom rincian PT.
  // ketOf (opsional): fungsi (row) -> teks Keterangan; bila tidak diberikan, dipakai
  // keteranganForRow tanpa data zone ("file zone belum dimuat" untuk LEBIH).
  // Kolom baru: Export Batch, Selisih Terakhir di-Export, Koreksi, Rincian PT di Bin,
  // Rincian PT Total, Keterangan (tepat setelah Status — sama seperti di tabel).
  // "Selisih Terakhir di-Export" kosong bila ini export pertama baris itu;
  // "Koreksi" kosong bila export pertama atau tidak ada perubahan.
  // PENTING (dikonfirmasi Salim 2026-12-12): ERP memproses kolom "Selisih"
  // sebagai penyesuaian stok bin. Jadi kolom Selisih di CSV = angka yang aman
  // diproses ke stok bin SAAT INI: export pertama = selisih penuh; hitungan
  // ulang (BERUBAH) = Koreksi saja (selisih baru - selisih yg sudah diproses),
  // karena stok bin sudah bukan angka baseline lagi; export ulang tanpa
  // perubahan = 0 supaya tidak dobel. Selisih penuh vs baseline tetap tampil
  // di kolom terakhir "Selisih vs Sistem" untuk dibaca, bukan diproses.
  function buildExportCSV(rows, sessById, batchId, annOf, ptOf, ketOf) {
    var head = ['Item No.', 'Deskripsi', 'Barcode', 'Lokasi/Bin', 'Inspector', 'File SO', 'Tanggal SO', 'Qty SO', 'Qty Sistem di Bin', 'Selisih', 'Status', 'Keterangan', 'Qty Sistem Total Semua Bin', 'UoM Sistem', 'Rincian PT di Bin', 'Rincian PT Total', 'Export Batch', 'Selisih Terakhir di-Export', 'Koreksi', 'Selisih vs Sistem'];
    function esc(v) { var s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
    var lines = [head.map(esc).join(',')];
    (rows || []).forEach(function (r) {
      var sess = sessById[r.sessionId] || {};
      var ann = annOf ? annOf(r) : null;
      var pb = ptOf ? ptOf(r) : null;
      var rincianBin = pb && pb.bin ? formatPTBreakdown(pb.bin) : '';
      var rincianTotal = pb && pb.total ? formatPTBreakdown(pb.total) : '';
      var ket = ketOf ? ketOf(r) : keteranganForRow(r);
      var selisihDiproses = r.selisih;
      if (ann && ann.koreksi != null) selisihDiproses = ann.koreksi;
      else if (ann && ann.exportStatus === 'SUDAH' && ann.lastExportedSelisih != null && r.selisih != null) selisihDiproses = 0;
      lines.push([r.item, r.description, r.barcode, r.location, r.inspector, r.file, sess.soDate || '',
        r.qtySO, r.qtySistemBin == null ? '' : r.qtySistemBin, selisihDiproses == null ? '' : selisihDiproses, r.status, ket,
        r.qtySistemTotal, r.uomSistem, rincianBin, rincianTotal, batchId,
        ann && ann.lastExportedSelisih != null ? ann.lastExportedSelisih : '',
        ann && ann.koreksi != null ? ann.koreksi : '',
        r.selisih == null ? '' : r.selisih].map(esc).join(','));
    });
    return '\uFEFF' + lines.join('\r\n');
  }

  // ---------- Reset / Hapus Semua Data ----------
  // Urutan hapus: so_results dulu (mengacu ke so_sessions), lalu so_sessions,
  // so_stores, so_exports, so_zone_allocations. Filter memakai kolom yang tidak
  // pernah NULL sehingga menghapus SEMUA baris tabel itu. TIDAK PERNAH menyentuh
  // tabel fc_*.
  var RESET_TABLES = [
    { table: 'so_results', column: 'session_id' },
    { table: 'so_sessions', column: 'id' },
    { table: 'so_stores', column: 'key' },
    { table: 'so_exports', column: 'batch_id' },
    { table: 'so_zone_allocations', column: 'batch_id' }
  ];
  function resetTableTargets() {
    return RESET_TABLES.map(function (t) { return { table: t.table, column: t.column }; });
  }

  // Ringkasan data yang akan dihapus — dipakai untuk teks konfirmasi.
  // state: {baseline: {totalRows, distinctItems} | null, sessions: [...],
  //   resultCount, exportBatches: [...], zoneAllocations: [...]}
  function buildResetSummary(state) {
    var s = state || {};
    var sessions = s.sessions || [];
    return {
      baselineAda: !!s.baseline,
      baselineBaris: s.baseline ? (s.baseline.totalRows || 0) : 0,
      baselineItem: s.baseline ? (s.baseline.distinctItems || 0) : 0,
      sesiCount: sessions.length,
      hasilCount: s.resultCount || 0,
      exportCount: (s.exportBatches || []).length,
      zoneCount: (s.zoneAllocations || []).length
    };
  }

  function resetConfirmText(summary) {
    var lines = ['HAPUS SEMUA DATA DASHBOARD SO?', '',
      'Yang akan dihapus:',
      '- Baseline stock: ' + (summary.baselineAda ? ('ADA — ' + fmt(summary.baselineBaris) + ' baris, ' + fmt(summary.baselineItem) + ' item') : 'tidak ada'),
      '- Sesi SO: ' + fmt(summary.sesiCount) + ' sesi',
      '- Baris hasil SO: ' + fmt(summary.hasilCount) + ' baris',
      '- Riwayat export: ' + fmt(summary.exportCount) + ' batch',
      '- Pemakaian stock zone: ' + fmt(summary.zoneCount || 0) + ' alokasi',
      '',
      'Tindakan ini TIDAK BISA DIBATALKAN. Setelah dihapus, dashboard kembali kosong dan harus upload ulang dari nol.',
      'Lanjutkan hapus semua data?'];
    return lines.join('\n');
  }

  // Apakah error Supabase ini berarti "tabel belum ada" (migrasi belum diterapkan)?
  // table (opsional): nama tabel yang diharapkan di pesan error. Tanpa table,
  // semua error "does not exist" dianggap tabel hilang.
  function isMissingTableError(err, table) {
    if (!err) return false;
    if (err.code === '42P01') return true;
    var m = String(err.message || '').toLowerCase();
    if (m.indexOf('does not exist') === -1) return false;
    if (!table) return true;
    return m.indexOf(String(table).toLowerCase()) !== -1;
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
        pts: (stock.byItemPT && stock.byItemPT[item]) ? Object.keys(stock.byItemPT[item]) : [],
        totalPT: (stock.byItemPT && stock.byItemPT[item]) || {},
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
    mergeStockIndexes: mergeStockIndexes, formatPTBreakdown: formatPTBreakdown, formatQtyPT: formatQtyPT,
    stockPTsForRow: stockPTsForRow, recomputeResultRow: recomputeResultRow,
    editResultItemCode: editResultItemCode, normKey: normKey, normalizeLocation: normalizeLocation,
    recomputeSessionSummaries: recomputeSessionSummaries, recomputeAllResults: recomputeAllResults,
    PT_LYRA: PT_LYRA, PT_MNH: PT_MNH, PT_ORDER: PT_ORDER,
    keteranganForRow: keteranganForRow, zoneUsedByItem: zoneUsedByItem,
    zoneAllocatedForBin: zoneAllocatedForBin,
    zoneRemaining: zoneRemaining, zoneAllocationsForExport: zoneAllocationsForExport,
    distinctZoneCodes: distinctZoneCodes,
    compareSession: compareSession, computeSummary: computeSummary, groupBy: groupBy,
    filterDetailRows: filterDetailRows, buildStockItemList: buildStockItemList,
    paginateList: paginateList, textMatches: textMatches,
    formatChosenFiles: formatChosenFiles, stockToggleLabel: stockToggleLabel,
    inspectorFilterLabel: inspectorFilterLabel,
    LOGIN_USER: LOGIN_USER, LOGIN_PASS_HASH: LOGIN_PASS_HASH, checkLogin: checkLogin,
    exportRowKey: exportRowKey, nextBatchId: nextBatchId, computeExportStatus: computeExportStatus,
    exportBatchRows: exportBatchRows, sortExportHistory: sortExportHistory,
    buildExportCSV: buildExportCSV,
    resetTableTargets: resetTableTargets, buildResetSummary: buildResetSummary,
    resetConfirmText: resetConfirmText, isMissingTableError: isMissingTableError,
    fmt: fmt, fmtDate: fmtDate, fmtDateTime: fmtDateTime, fmtTime: fmtTime, fmtDiff: fmtDiff, normStr: normStr
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.DashboardSO = api;

  // ---------- DOM + Supabase wiring (browser only) ----------
  if (typeof document === 'undefined') return;

  var stockIndex = null; // baseline GABUNGAN (Lyra + MNH) hasil mergeStockIndexes
  var stockIndexes = { Lyra: null, MNH: null }; // index per PT
  var baselineMetas = { Lyra: null, MNH: null }; // {fileName, uploadedAt, totalRows} per PT
  var baselineLoaded = false, resultsLoaded = false; // penanda untuk hitung ulang setelah kedua sisi termuat
  var sessions = [];   // [{id, fileName, soDate, uploadedAt, inspector, location, rowCount, cocok, lebih, kurang, tidakAdaDiBin, itemTidakAda, totalQtySO, totalQtySistemBin, saved}]
  var allResults = []; // hasil semua sesi, masing-masing punya sessionId
  var sb = null, sbReady = false, sbError = '';
  // Status export: nomor batch yang sudah pernah dipakai + anotasi per baris.
  var exportBatches = []; // [batch_id] dari tabel so_exports (kosong bila migrasi belum diterapkan)
  var exportHistory = []; // [{batchId, exportedAt, rowCount, fileNames}] untuk menu Riwayat Export
  var exportAnn = {};     // peta exportRowKey -> anotasi computeExportStatus (dihitung dari SELURUH hasil)
  // Stock zone MODA/TATYA: index per PT (dari file zone Lyra + MNH) + index
  // gabungan (dipakai keterangan LEBIH) + ledger pemakaian yang sudah tercatat
  // di so_zone_allocations.
  var zoneStockIndexes = { Lyra: null, MNH: null }, zoneStockIndex = null, zoneAllocations = [], zoneMetas = { Lyra: null, MNH: null };

  // Gabungkan index zone per PT menjadi satu index gabungan (seperti baseline).
  function rebuildMergedZone() {
    if (zoneStockIndexes.Lyra || zoneStockIndexes.MNH) zoneStockIndex = mergeStockIndexes(zoneStockIndexes);
    else zoneStockIndex = null;
    renderZoneInfo();
  }

  // Sisa stock zone untuk satu item (dipakai keterangan LEBIH).
  // undefined = file zone belum dimuat; null = item tidak ada di zone.
  function zoneAvailableFor(item) {
    if (!zoneStockIndex) return undefined;
    var info = zoneStockIndex.byItem && zoneStockIndex.byItem[item];
    if (!info) return null;
    return zoneRemaining(zoneStockIndex, zoneAllocations, item);
  }

  // Muat ledger pemakaian zone yang sudah tercatat (untuk ketersediaan besok).
  // Bila tabel so_zone_allocations belum ada (migrasi belum diterapkan), query
  // gagal dan ledger tetap kosong — pemakaian tidak tercatat, keterangan tetap
  // jalan dengan stock awal saja.
  function loadZoneAllocations() {
    if (!sbReady) return;
    sb.from('so_zone_allocations').select('batch_id,item_no,location,zone,qty,allocated_at').order('allocated_at', { ascending: true }).then(function (res) {
      if (!res.error && res.data) {
        zoneAllocations = res.data.map(function (r) {
          return { batchId: r.batch_id, item: r.item_no, location: normalizeLocation(r.location), zone: r.zone, qty: +r.qty || 0, allocatedAt: r.allocated_at };
        });
      }
    }).catch(function () { /* migrasi belum diterapkan — abaikan */ });
  }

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
        sbReady = true; showSbStatus(); loadFromSupabase(); loadExportBatches(); loadZoneAllocations();
      }).catch(function (err) { sbError = err.message; showSbStatus(); });
    } catch (err) { sbError = err.message; showSbStatus(); }
  }

  // Muat riwayat batch export yang sudah pernah dipakai (penomoran berurutan
  // + menu Riwayat Export). Bila tabel so_exports belum ada (migrasi belum
  // diterapkan), query gagal dan daftar tetap kosong — export tetap jalan,
  // penomoran mulai dari 001 hari itu.
  function loadExportBatches() {
    if (!sbReady) return;
    sb.from('so_exports').select('*').then(function (res) {
      if (!res.error && res.data) {
        exportBatches = res.data.map(function (r) { return r.batch_id; });
        exportHistory = res.data.map(function (r) {
          return { batchId: r.batch_id, exportedAt: r.exported_at, rowCount: r.row_count, fileNames: r.file_names || '' };
        });
        refresh();
      }
    }).catch(function () { /* migrasi belum diterapkan — abaikan */ });
  }

  // Anotasi status export dihitung dari SELURUH hasil (bukan hanya yang terfilter
  // tanggal/sesi), supaya baris terbaru untuk satu item+bin tidak terlewat.
  function refreshExportAnnotations() { exportAnn = computeExportStatus(allResults, sessions); }
  function annOf(r) {
    return exportAnn[exportRowKey(r)] || { exportStatus: 'BELUM', exportBatchId: null, exportedAt: null, lastExportedSelisih: null, koreksi: null };
  }

  // Muat SATU baris baseline per PT dari so_stores (tidak pernah melempar).
  function loadBaselineRow(row, pt) {
    return decompressBaseline(row.data_b64, row.compressed).then(function (compactRows) {
      stockIndexes[pt] = buildStockIndexFromCompact(compactRows);
      baselineMetas[pt] = { fileName: row.file_name, uploadedAt: row.updated_at, totalRows: row.total_rows };
      $(pt === 'Lyra' ? 'stockFileNameLyra' : 'stockFileNameMnh').textContent =
        row.file_name + ' (tersimpan ' + fmtDateTime(row.updated_at) + ')';
    }).catch(function () { showStatus('Baseline ' + pt + ' tersimpan tetapi gagal dibaca kembali.', true); });
  }

  // Gabung index per PT yang sudah termuat menjadi stockIndex (dipakai semua hitungan).
  function rebuildMergedStock() {
    if (stockIndexes.Lyra || stockIndexes.MNH) stockIndex = mergeStockIndexes(stockIndexes);
    else stockIndex = null;
    renderBaselineInfo();
  }

  // Muat satu file zone MODA/TATYA yang tersimpan (so_stores key 'zone-lyra'/'zone-mnh').
  function loadZoneBaselineRow(row, pt) {
    return decompressBaseline(row.data_b64, row.compressed).then(function (compactRows) {
      zoneStockIndexes[pt] = buildStockIndexFromCompact(compactRows);
      zoneMetas[pt] = { fileName: row.file_name, uploadedAt: row.updated_at, totalRows: row.total_rows };
      $('zoneFileName' + (pt === 'Lyra' ? 'Lyra' : 'Mnh')).textContent = row.file_name + ' (tersimpan ' + fmtDateTime(row.updated_at) + ')';
      renderZoneInfo();
    }).catch(function () { showStatus('File zone ' + pt + ' tersimpan tetapi gagal dibaca kembali.', true); });
  }

  // Dipanggil setelah baseline DAN sesi/hasil selesai dimuat (atau dipastikan
  // tidak ada): hitung ulang hasil lama terhadap baseline gabungan, baru render.
  function afterDataLoaded() {
    if (!baselineLoaded || !resultsLoaded) return;
    recomputeAllResults(allResults, sessions, stockIndex);
    refresh();
  }

  function loadFromSupabase() {
    if (!sbReady) return;
    // Baseline per PT + stock zone per PT. Key lama 'baseline' dianggap Lyra
    // bila belum ada 'baseline-lyra'.
    sb.from('so_stores').select('*').in('key', [BASELINE_LEGACY_KEY, BASELINE_KEY.Lyra, BASELINE_KEY.MNH, ZONE_KEY.Lyra, ZONE_KEY.MNH]).then(function (res) {
      baselineLoaded = true;
      var byKey = {};
      if (!res.error && res.data) res.data.forEach(function (r) { byKey[r.key] = r; });
      var jobs = [];
      var lyraRow = byKey[BASELINE_KEY.Lyra] || byKey[BASELINE_LEGACY_KEY];
      if (lyraRow) jobs.push(loadBaselineRow(lyraRow, 'Lyra'));
      if (byKey[BASELINE_KEY.MNH]) jobs.push(loadBaselineRow(byKey[BASELINE_KEY.MNH], 'MNH'));
      if (byKey[ZONE_KEY.Lyra]) jobs.push(loadZoneBaselineRow(byKey[ZONE_KEY.Lyra], 'Lyra'));
      if (byKey[ZONE_KEY.MNH]) jobs.push(loadZoneBaselineRow(byKey[ZONE_KEY.MNH], 'MNH'));
      return Promise.all(jobs);
    }).then(function () { rebuildMergedStock(); rebuildMergedZone(); afterDataLoaded(); })
      .catch(function () { rebuildMergedStock(); rebuildMergedZone(); afterDataLoaded(); });
    sb.from('so_sessions').select('*').order('uploaded_at', { ascending: false }).limit(500).then(function (res) {
      if (res.error || !res.data || !res.data.length) { resultsLoaded = true; afterDataLoaded(); return; }
      sessions = res.data.map(function (r) {
        return { id: r.id, fileName: r.file_name, soDate: r.so_date, uploadedAt: r.uploaded_at,
          inspector: r.inspector, location: normalizeLocation(r.location), rowCount: r.row_count, cocok: r.cocok, lebih: r.lebih,
          kurang: r.kurang, tidakAdaDiBin: r.tidak_ada_di_bin, itemTidakAda: r.item_tidak_ada,
          totalQtySO: r.total_qty_so, totalQtySistemBin: r.total_qty_sistem, saved: true };
      });
      var ids = sessions.map(function (s) { return s.id; });
      sb.from('so_results').select('*').in('session_id', ids).limit(10000).then(function (rr) {
        if (!rr.error && rr.data) {
          allResults = rr.data.map(function (r) {
            return { dbId: r.id, sessionId: r.session_id, item: r.item_no, description: r.description || '', uomSistem: r.uom_sistem || '',
              barcode: r.barcode || '', productNameAsli: r.item_no, inspector: r.inspector || '', location: normalizeLocation(r.location),
              file: r.file_name, qtySO: r.qty_so, uomSO: '', qtySistemBin: r.qty_sistem_bin, qtySistemTotal: r.qty_sistem_total,
              selisih: r.selisih, selisihTersimpan: r.selisih, status: r.status,
              exportBatchId: r.export_batch_id || null, exportedAt: r.exported_at || null };
          });
        }
        resultsLoaded = true; afterDataLoaded();
      }).catch(function () { resultsLoaded = true; afterDataLoaded(); });
    }).catch(function () { resultsLoaded = true; afterDataLoaded(); });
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

  // Simpan satu file baseline ATAU zone ke so_stores (gzip+base64, sama seperti
  // baseline). pt: 'Lyra'/'MNH'; isZone: true untuk file zone MODA/TATYA
  // (key 'zone-lyra'/'zone-mnh'), false untuk baseline SENTUL.
  function saveBaseline(fileName, idx, pt, isZone) {
    if (!sbReady) return Promise.resolve(false);
    var key = isZone ? (ZONE_KEY[pt] || ZONE_KEY.Lyra) : (BASELINE_KEY[pt] || BASELINE_KEY.Lyra);
    return compressBaseline(idx.compactRows).then(function (packed) {
      return sb.from('so_stores').upsert({
        key: key, file_name: fileName, data_b64: packed.b64, compressed: packed.compressed,
        total_rows: idx.totalRows, distinct_items: idx.distinctItems, distinct_bins: idx.distinctBins,
        updated_at: new Date().toISOString()
      }, { onConflict: 'key' });
    }).then(function (res) {
      if (res.error) return false;
      // Bila Lyra sudah tersimpan dengan key baru, hapus key lama 'baseline'
      // supaya tidak ada dua baris Lyra. Kegagalan hapus diabaikan.
      if (!isZone && pt === 'Lyra') {
        return sb.from('so_stores').delete().eq('key', BASELINE_LEGACY_KEY)
          .then(function () { return true; }).catch(function () { return true; });
      }
      return true;
    }).catch(function () { return false; });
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
      for (var i = 0; i < rows.length; i += 200) chunks.push({ rows: rows.slice(i, i + 200), offset: i });
      var chain = Promise.resolve();
      chunks.forEach(function (c) {
        chain = chain.then(function () { return sb.from('so_results').insert(c.rows).select('id'); }).then(function (r) {
          if (r.error) throw new Error(r.error.message);
          // Simpan id baris dari Supabase supaya edit kode item mengupdate
          // baris yang tepat. Bila id tidak kembali, edit memakai kunci
          // sesi + kode lama + lokasi.
          if (r.data) r.data.forEach(function (row, j) { if (results[c.offset + j]) results[c.offset + j].dbId = row.id; });
        });
      });
      return chain;
    }).then(function () {
      results.forEach(function (r) { r.selisihTersimpan = r.selisih; });
      return true;
    }).catch(function (err) { session.saveError = err.message; return false; });
  }

  // Simpan hasil edit kode item ke Supabase: baris hasil yang sama (id bila
  // ada, kalau tidak sesi + kode lama + lokasi) + ringkasan sesinya.
  function saveItemCodeEdit(r, oldCode) {
    if (!sbReady) return Promise.resolve(false);
    // Baris yang sudah ter-export: selisih/qty/status di database adalah
    // patokan yang sudah diproses ERP — jangan ditimpa hasil edit, supaya
    // perubahan tampil sebagai "Ada perubahan" dengan koreksinya.
    var payload = r.exportBatchId
      ? { item_no: r.item, description: r.description, uom_sistem: r.uomSistem }
      : { item_no: r.item, description: r.description, qty_sistem_bin: r.qtySistemBin,
          selisih: r.selisih, status: r.status, qty_sistem_total: r.qtySistemTotal, uom_sistem: r.uomSistem };
    var q = sb.from('so_results').update(payload);
    q = r.dbId ? q.eq('id', r.dbId)
               : q.eq('session_id', r.sessionId).eq('item_no', oldCode).eq('location', r.location);
    return q.then(function (res) {
      if (res.error) return false;
      var s = sessions.filter(function (x) { return x.id === r.sessionId; })[0];
      if (!s) return true;
      return sb.from('so_sessions').update({ cocok: s.cocok, lebih: s.lebih, kurang: s.kurang,
        tidak_ada_di_bin: s.tidakAdaDiBin, item_tidak_ada: s.itemTidakAda,
        total_qty_so: s.totalQtySO, total_qty_sistem: s.totalQtySistemBin }).eq('id', s.id)
        .then(function (rr) { return !rr.error; });
    }).catch(function () { return false; });
  }

  // Edit kode item dari Tabel Detail (koreksi salah ketik saat SO).
  function onEditItemCode(r) {
    var ann = annOf(r);
    if (ann.exportStatus === 'SUDAH' || ann.exportStatus === 'BERUBAH') {
      if (!window.confirm('Baris ini sudah pernah di-export dengan kode ' + r.item + '. Mengganti kodenya membuat riwayat export lama tidak lagi menempel di baris ini. Lanjut edit?')) return;
    }
    var input = window.prompt('Kode item yang benar untuk baris ini (sekarang: ' + r.item + '):', r.item);
    if (input == null) return;
    var old = editResultItemCode(r, input, stockIndex);
    if (!old) { showStatus('Kode item tidak berubah.', false); return; }
    recomputeSessionSummaries(sessions, allResults, stockIndex);
    refresh();
    var msg = 'Kode item diubah ' + old + ' → ' + r.item + ', status sekarang ' + r.status +
      (r.selisih == null ? '' : ' (selisih ' + fmtDiff(r.selisih) + ')') + '.';
    saveItemCodeEdit(r, old).then(function (ok) {
      showStatus(ok ? msg + ' Tersimpan di Supabase.'
                    : msg + ' Tampil di halaman ini tetapi GAGAL tersimpan ke Supabase — muat ulang halaman akan mengembalikannya.', !ok);
    });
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
    PT_ORDER.forEach(function (pt) {
      var idx = stockIndexes[pt];
      var meta = baselineMetas[pt];
      var infoEl = $(pt === 'Lyra' ? 'baselineInfoLyra' : 'baselineInfoMnh');
      if (!infoEl) return;
      if (!idx) { infoEl.textContent = pt + ': belum di-upload.'; return; }
      infoEl.textContent = pt + ': ' + (meta ? meta.fileName : '') + ' — ' +
        fmt(idx.totalRows) + ' baris, ' + fmt(idx.distinctItems) + ' item unik, ' +
        fmt(idx.distinctBins) + ' bin, total qty ' + fmt(idx.totalQty) + '.';
    });
    if (!stockIndex) { $('baselineInfo').textContent = 'Baseline belum di-upload. Upload file item bin location (.xlsx) Lyra dan/atau MNH sebagai acuan.'; return; }
    $('baselineInfo').textContent = 'Baseline gabungan (' + stockIndex.pts.join(' + ') + '): ' +
      fmt(stockIndex.totalRows) + ' baris, ' + fmt(stockIndex.distinctItems) + ' item unik, ' +
      fmt(stockIndex.distinctBins) + ' bin, total qty sistem ' + fmt(stockIndex.totalQty) +
      '. Qty per (item, bin) dijumlahkan dari kedua PT.';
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
    renderZoneInfo();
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
    renderExportHistory();
    renderStockList();
    $('results').style.display = (stockIndex || sessions.length) ? 'block' : 'none';
  }

  // Halaman per 10 baris untuk Ringkasan per Lokasi dan Daftar Sesi SO
  // (pola yang sama dengan daftar Semua Item Stock).
  var LOC_PAGE_SIZE = 10, SESS_PAGE_SIZE = 10, EXP_PAGE_SIZE = 10;
  var locPage = 0, locSearch = '', sessPage = 0, sessSearch = '';
  var expPage = 0, expSearch = '', selectedExportBatch = null;

  // Potong daftar jadi satu halaman (10 baris), halaman dijepit ke rentang valid.
  function paginateList(list, page, size) {
    var pages = Math.max(1, Math.ceil(list.length / size));
    if (page >= pages) page = pages - 1;
    if (page < 0) page = 0;
    return { rows: list.slice(page * size, page * size + size), pages: pages, page: page };
  }

  // Cocokkan teks dengan kata kunci pencarian (tak peduli huruf besar/kecil).
  function textMatches(text, query) {
    var q = normStr(query).toLowerCase();
    if (!q) return true;
    return normStr(text).toLowerCase().indexOf(q) !== -1;
  }

  function renderGroupTable(tbody, groups, labelCol) {
    tbody.innerHTML = '';
    tbody.parentElement.querySelector('thead tr').children[0].textContent = labelCol;
    var filtered = groups.filter(function (g) { return textMatches(g.nama, locSearch); });
    var pg = paginateList(filtered, locPage, LOC_PAGE_SIZE);
    locPage = pg.page;
    $('locRowCount').textContent = 'Menampilkan ' + fmt(pg.rows.length) + ' dari ' + fmt(filtered.length) +
      ' lokasi. Halaman ' + (pg.page + 1) + ' dari ' + pg.pages + '.';
    $('locPrevBtn').disabled = pg.page === 0;
    $('locNextBtn').disabled = pg.page >= pg.pages - 1;
    pg.rows.forEach(function (g) {
      var tr = document.createElement('tr');
      [g.nama, g.total, g.cocok, g.lebih, g.kurang, g.tidakDitemukan, g.qtySO, g.qtySistemBin].forEach(function (v, i) {
        var td = document.createElement('td');
        td.textContent = i === 0 ? v : fmt(v);
        if (i > 0) td.className = 'num';
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    if (!pg.rows.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td'); td0.colSpan = 8; td0.textContent = 'Belum ada data untuk filter ini.';
      tr0.appendChild(td0); tbody.appendChild(tr0);
    }
  }

  function renderSessionTable() {
    var tbody = $('sessionBody');
    tbody.innerHTML = '';
    var list = sessionsForSummary().slice().sort(function (a, b) { return b.uploadedAt.localeCompare(a.uploadedAt); });
    var filtered = list.filter(function (s) {
      return textMatches(s.fileName + ' ' + (s.location || '') + ' ' + (s.inspector || '') + ' ' + s.soDate, sessSearch);
    });
    var pg = paginateList(filtered, sessPage, SESS_PAGE_SIZE);
    sessPage = pg.page;
    $('sessRowCount').textContent = 'Menampilkan ' + fmt(pg.rows.length) + ' dari ' + fmt(filtered.length) +
      ' sesi. Halaman ' + (pg.page + 1) + ' dari ' + pg.pages + '.';
    $('sessPrevBtn').disabled = pg.page === 0;
    $('sessNextBtn').disabled = pg.page >= pg.pages - 1;
    pg.rows.forEach(function (s) {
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
    if (!pg.rows.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td'); td0.colSpan = 11; td0.textContent = 'Belum ada sesi SO untuk filter ini.';
      tr0.appendChild(td0); tbody.appendChild(tr0);
    }
  }

  function statusClass(s) { return 'badge ' + s.toLowerCase().replace(/ /g, '-'); }

  // Filter inspector (multi-pick) untuk Tabel Detail Perbandingan.
  // Daftar inspector diambil dari hasil yang sedang tampil; pilihan tersimpan
  // di selectedInspectors dan dipakai BERSAMA oleh renderTable dan exportCSV.
  var selectedInspectors = [];
  var inspectorPanelList = '';
  function inspectorFilterLabel(selected) {
    if (!selected || !selected.length) return 'Semua inspector';
    if (selected.length === 1) return selected[0];
    return selected.length + ' inspector';
  }
  function updateInspectorBtn() {
    $('inspectorFilterBtn').textContent = inspectorFilterLabel(selectedInspectors) + ' ▾';
  }
  function renderInspectorPanel(baseRes) {
    var list = [];
    baseRes.forEach(function (r) { var v = r.inspector || ''; if (v && list.indexOf(v) === -1) list.push(v); });
    list.sort();
    var key = list.join('|');
    if (key === inspectorPanelList) return; // daftar tidak berubah -> jangan rebuild (panel tetap terbuka)
    inspectorPanelList = key;
    selectedInspectors = selectedInspectors.filter(function (s) { return list.indexOf(s) !== -1; });
    var panel = $('inspectorPanel');
    panel.innerHTML = '';
    if (!list.length) {
      var em = document.createElement('p'); em.className = 'info-line'; em.textContent = 'Belum ada inspector (upload file SO dulu).';
      panel.appendChild(em);
    }
    list.forEach(function (name) {
      var lab = document.createElement('label');
      var cb = document.createElement('input');
      cb.type = 'checkbox'; cb.value = name; cb.checked = selectedInspectors.indexOf(name) !== -1;
      cb.addEventListener('change', function () {
        if (cb.checked) { if (selectedInspectors.indexOf(name) === -1) selectedInspectors.push(name); }
        else { selectedInspectors = selectedInspectors.filter(function (s) { return s !== name; }); }
        updateInspectorBtn();
        renderTable(resultsForSummary());
      });
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(' ' + name));
      panel.appendChild(lab);
    });
    updateInspectorBtn();
  }

  // Menu Riwayat Export: daftar batch (kode export) + lihat isi batch.
  function renderExportHistory() {
    var tbody = $('exportBody');
    if (!tbody) return;
    tbody.innerHTML = '';
    var list = sortExportHistory(exportHistory).filter(function (h) {
      return textMatches(h.batchId + ' ' + (h.fileNames || ''), expSearch);
    });
    var pg = paginateList(list, expPage, EXP_PAGE_SIZE);
    expPage = pg.page;
    $('expRowCount').textContent = exportHistory.length
      ? 'Menampilkan ' + fmt(pg.rows.length) + ' dari ' + fmt(list.length) + ' batch export. Halaman ' + (pg.page + 1) + ' dari ' + pg.pages + '.'
      : 'Belum ada export tercatat.';
    $('expPrevBtn').disabled = pg.page === 0;
    $('expNextBtn').disabled = pg.page >= pg.pages - 1;
    pg.rows.forEach(function (h) {
      var tr = document.createElement('tr');
      function td(text, cls) { var d = document.createElement('td'); d.textContent = text; if (cls) d.className = cls; tr.appendChild(d); return d; }
      td(h.batchId);
      td(h.exportedAt ? fmtDateTime(h.exportedAt) : '-');
      td(fmt(h.rowCount), 'num');
      td(h.fileNames || '-');
      var tdB = document.createElement('td');
      var b = el('button', 'mini', selectedExportBatch === h.batchId ? 'Tutup' : 'Lihat isi');
      (function (batchId) {
        b.addEventListener('click', function () {
          selectedExportBatch = selectedExportBatch === batchId ? null : batchId;
          refresh();
        });
      })(h.batchId);
      tdB.appendChild(b);
      tr.appendChild(tdB);
      tbody.appendChild(tr);
    });
    renderExportBatchDetail();
  }

  function renderExportBatchDetail() {
    var box = $('exportDetail');
    if (!box) return;
    if (!selectedExportBatch) { box.style.display = 'none'; return; }
    var hist = exportHistory.filter(function (h) { return h.batchId === selectedExportBatch; })[0];
    var rows = exportBatchRows(allResults, selectedExportBatch);
    box.style.display = 'block';
    $('exportDetailTitle').textContent = 'Isi Export ' + selectedExportBatch;
    var info = fmt(rows.length) + ' baris tampil';
    if (hist && hist.rowCount != null && rows.length < hist.rowCount) {
      info += ' dari ' + fmt(hist.rowCount) + ' baris saat export — sisanya sudah ter-export ulang di batch lain, jadi stempelnya berpindah.';
    }
    if (hist && hist.exportedAt) info += ' Diexport ' + fmtDateTime(hist.exportedAt) + '.';
    $('exportDetailInfo').textContent = info;
    var tbody = $('exportDetailBody');
    tbody.innerHTML = '';
    rows.forEach(function (r) {
      var tr = document.createElement('tr');
      function td(text, cls) { var d = document.createElement('td'); d.textContent = text; if (cls) d.className = cls; tr.appendChild(d); return d; }
      td(r.item); td(r.description || '-'); td(r.location); td(r.inspector || '-'); td(r.file || '-');
      td(fmt(r.qtySO), 'num');
      td(r.qtySistemBin == null ? '-' : fmt(r.qtySistemBin), 'num');
      td(r.selisih == null ? '-' : (r.selisih > 0 ? '+' : '') + fmt(r.selisih), 'num');
      var tdS = document.createElement('td'); tdS.appendChild(el('span', statusClass(r.status), r.status)); tr.appendChild(tdS);
      td(keteranganForRow(r, zoneAvailableFor));
      tbody.appendChild(tr);
    });
  }

  function renderTable(baseRes) {
    var locSel = $('filterLocation');
    var curLoc = locSel.value;
    var locs = [];
    baseRes.forEach(function (r) { if (locs.indexOf(r.location) === -1) locs.push(r.location); });
    locs.sort();
    locSel.innerHTML = '<option value="">Semua lokasi</option>';
    locs.forEach(function (l) { var o = document.createElement('option'); o.value = l; o.textContent = l; locSel.appendChild(o); });
    locSel.value = curLoc;
    renderInspectorPanel(baseRes);
    var list = filterDetailRows(baseRes, { status: $('filterStatus').value, location: curLoc, query: normStr($('search').value),
      exportStatus: $('filterExport').value, exportStatusOf: function (r) { return annOf(r).exportStatus; },
      pt: $('filterPT').value, ptOf: function (r) { return stockPTsForRow(r, stockIndex); },
      inspectors: selectedInspectors });
    $('rowCount').textContent = 'Menampilkan ' + fmt(list.length) + ' dari ' + fmt(baseRes.length) + ' baris (filter tanggal/sesi di atas, ditambah filter di sini).';
    var tbody = $('detailBody');
    tbody.innerHTML = '';
    list.forEach(function (r) {
      var tr = document.createElement('tr');
      function td(text, cls) { var d = document.createElement('td'); d.textContent = text; if (cls) d.className = cls; tr.appendChild(d); return d; }
      var tdItem = document.createElement('td');
      tdItem.appendChild(document.createTextNode(r.item + ' '));
      var editBtn = document.createElement('button');
      editBtn.type = 'button'; editBtn.className = 'edit-btn'; editBtn.textContent = '✎';
      editBtn.title = 'Edit kode item (koreksi salah ketik)';
      (function (row) { editBtn.addEventListener('click', function () { onEditItemCode(row); }); })(r);
      tdItem.appendChild(editBtn);
      tr.appendChild(tdItem);
      td(r.description || '-'); td(r.barcode || '-'); td(r.location); td(r.inspector || '-'); td(r.file || '-');
      td(fmt(r.qtySO), 'num');
      var binPT = stockIndex && stockIndex.byBinPT ? stockIndex.byBinPT[r.item + '|' + normKey(r.location)] : null;
      td(r.qtySistemBin == null ? '-' : formatQtyPT(r.qtySistemBin, binPT), 'num');
      td(r.selisih == null ? '-' : (r.selisih > 0 ? '+' : '') + fmt(r.selisih), 'num');
      var tdS = document.createElement('td'); tdS.appendChild(el('span', statusClass(r.status), r.status)); tr.appendChild(tdS);
      td(keteranganForRow(r, zoneAvailableFor));
      var totPT = stockIndex && stockIndex.byItemPT ? stockIndex.byItemPT[r.item] : null;
      td(formatQtyPT(r.qtySistemTotal, totPT), 'num');
      td(r.uomSistem || '-');
      var ann = annOf(r);
      var tdE = document.createElement('td');
      if (ann.exportStatus === 'SUDAH') {
        tdE.appendChild(el('span', 'badge cocok', 'Sudah di-export' + (ann.exportedAt ? ', ' + fmtTime(ann.exportedAt) : '')));
        if (ann.exportBatchId) {
          var detB = document.createElement('div');
          detB.className = 'export-detail';
          detB.textContent = ann.exportBatchId;
          tdE.appendChild(detB);
        }
      } else if (ann.exportStatus === 'BERUBAH') {
        tdE.appendChild(el('span', 'badge berubah', 'Ada perubahan'));
        var det = document.createElement('div');
        det.className = 'export-detail';
        det.textContent = 'dulu ' + fmtDiff(ann.lastExportedSelisih) + ' → kini ' + fmtDiff(r.selisih) +
          (ann.exportBatchId ? ' (' + ann.exportBatchId + ')' : '');
        tdE.appendChild(det);
      } else {
        tdE.appendChild(el('span', 'badge belum', 'Belum di-export'));
      }
      tr.appendChild(tdE);
      tbody.appendChild(tr);
    });
  }

  // ---------- Semua Item Stock ----------
  var stockFilter = '', stockSearch = '', stockPage = 0, stockPT = '';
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
      if (stockPT && r.pts.indexOf(stockPT) === -1) return false;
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
      td(formatQtyPT(r.totalQty, r.totalPT), 'num'); td(fmt(r.binCount), 'num');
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
    // (tanggal/sesi + status + lokasi + pencarian + status export + PT + inspector).
    var res = filterDetailRows(resultsForSummary(), { status: $('filterStatus').value, location: $('filterLocation').value,
      query: normStr($('search').value), exportStatus: $('filterExport').value,
      exportStatusOf: function (r) { return annOf(r).exportStatus; },
      pt: $('filterPT').value, ptOf: function (r) { return stockPTsForRow(r, stockIndex); },
      inspectors: selectedInspectors });
    if (!res.length) return;
    // Baris "Sudah di-export" yang ikut ter-export ulang TANPA perubahan:
    // minta konfirmasi dulu supaya tidak dobel tanpa sengaja.
    var alreadyCount = res.filter(function (r) { return annOf(r).exportStatus === 'SUDAH'; }).length;
    if (alreadyCount && !window.confirm(alreadyCount + ' baris sudah pernah di-export — export ulang?')) return;
    var batchId = nextBatchId(exportBatches, todayLocal());
    var sessById = {};
    sessions.forEach(function (s) { sessById[s.id] = s; });
    var csv = buildExportCSV(res, sessById, batchId, annOf, function (r) {
      return {
        bin: stockIndex && stockIndex.byBinPT ? stockIndex.byBinPT[r.item + '|' + normKey(r.location)] : null,
        total: stockIndex && stockIndex.byItemPT ? stockIndex.byItemPT[r.item] : null
      };
    }, function (r) { return keteranganForRow(r, zoneAvailableFor); });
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
  // Catat export ke Supabase: 1 baris di so_exports + stempel batch pada tiap
  // baris so_results yang ikut ter-export + alokasi pemakaian stock zone
  // (so_zone_allocations). File SUDAH terunduh sebelum fungsi ini dipanggil;
  // bila pencatatan gagal, file tetap ada tapi status tidak tersimpan —
  // tampilkan peringatan jelas, jangan diam-diam menganggap tercatat.
  // Pemakaian zone HANYA tercatat bila export ini tercatat: alokasi dihitung dari
  // anotasi SEBELUM export ini, jadi export ulang baris SUDAH tanpa perubahan
  // menghasilkan alokasi 0 (tidak dobel).
  function recordExport(batchId, rows) {
    if (!sbReady) {
      showStatus('File terunduh, tetapi status export gagal tersimpan — Supabase belum terhubung. Baris tetap tampil sebagai "Belum di-export".', true);
      return;
    }
    var exportedAt = new Date().toISOString();
    var fileNames = [];
    rows.forEach(function (r) { if (fileNames.indexOf(r.file) === -1) fileNames.push(r.file); });
    var sessById = {};
    sessions.forEach(function (s) { sessById[s.id] = s; });
    // Alokasi dihitung dari ledger yang sudah tercatat + index zone gabungan:
    // yang bisa diambil dijepit pada sisa stock zone item itu.
    var allocs = zoneAllocationsForExport(rows, sessById, zoneStockIndex, zoneAllocations, 'MODA/TATYA');
    sb.from('so_exports').insert({ batch_id: batchId, exported_at: exportedAt, row_count: rows.length, file_names: fileNames.join(', ') }).then(function (res) {
      if (res.error) throw new Error(res.error.message);
      var chain = Promise.resolve();
      rows.forEach(function (r) {
        chain = chain.then(function () {
          // Stempel export + keadaan terhitung saat export. Selisih yang
          // ditulis ini menjadi patokan: bila baseline/rumus berubah sesudah
          // export, baris tampil "Ada perubahan" dengan koreksinya.
          var q = sb.from('so_results').update({ export_batch_id: batchId, exported_at: exportedAt,
            selisih: r.selisih, qty_sistem_bin: r.qtySistemBin, qty_sistem_total: r.qtySistemTotal,
            status: r.status, description: r.description, uom_sistem: r.uomSistem });
          // Utamakan id baris: lokasi lama di database bisa masih berformat
          // lama (mis. "lt 3B") sedangkan di halaman sudah ternormalisasi.
          return r.dbId != null ? q.eq('id', r.dbId)
            : q.eq('session_id', r.sessionId).eq('item_no', r.item).eq('location', r.location);
        }).then(function (rr) { if (rr.error) throw new Error(rr.error.message); });
      });
      return chain;
    }).then(function () {
      if (!allocs.length) return;
      return sb.from('so_zone_allocations').insert(allocs.map(function (a) {
        return { batch_id: batchId, item_no: a.item, location: a.location, zone: a.zone, qty: a.qty, allocated_at: exportedAt };
      })).then(function (r) {
        if (r.error) {
          if (isMissingTableError(r.error, 'so_zone_allocations')) throw new Error('ZONE: tabel so_zone_allocations belum ada — jalankan supabase/migration-zone-allocations.sql di Supabase SQL Editor.');
          throw new Error('ZONE: ' + r.error.message);
        }
      });
    }).then(function () {
      exportBatches.push(batchId);
      exportHistory.push({ batchId: batchId, exportedAt: exportedAt, rowCount: rows.length, fileNames: fileNames.join(', ') });
      rows.forEach(function (r) { r.exportBatchId = batchId; r.exportedAt = exportedAt; r.selisihTersimpan = r.selisih; });
      allocs.forEach(function (a) { zoneAllocations.push({ batchId: batchId, item: a.item, location: a.location, zone: a.zone, qty: a.qty, allocatedAt: exportedAt }); });
      refresh();
      showStatus('Export ' + batchId + ' tersimpan: ' + rows.length + ' baris ditandai "Sudah di-export"' + (allocs.length ? ' dan stock zone berkurang ' + allocs.length + ' alokasi.' : '.'), false);
    }).catch(function (err) {
      var msg = err && err.message ? err.message : '';
      if (msg.indexOf('ZONE:') === 0) {
        // Status export SUDAH tercatat di Supabase (so_exports + stempel baris);
        // hanya pemakaian zone yang gagal. Samakan tampilan dengan Supabase
        // untuk status export, tapi ledger zone tetap belum berkurang.
        exportBatches.push(batchId);
        exportHistory.push({ batchId: batchId, exportedAt: exportedAt, rowCount: rows.length, fileNames: fileNames.join(', ') });
        rows.forEach(function (r) { r.exportBatchId = batchId; r.exportedAt = exportedAt; r.selisihTersimpan = r.selisih; });
        refresh();
        showStatus('File terunduh dan status export tersimpan, tetapi pemakaian stock zone GAGAL tercatat' + msg.slice(5) + ' Ketersediaan zone di tabel belum berkurang.', true);
      } else {
        showStatus('File terunduh, tetapi status export gagal tersimpan — periksa koneksi' + (msg ? ': ' + msg : '') + '. Bila tabel so_exports belum ada, jalankan supabase/migration-export-status.sql di Supabase SQL Editor.', true);
      }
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
      sessions: sessions, resultCount: allResults.length, exportBatches: exportBatches,
      zoneAllocations: zoneAllocations
    });
    if (!window.confirm(resetConfirmText(summary))) return;
    var failed = [];
    var chain = Promise.resolve();
    resetTableTargets().forEach(function (t) {
      chain = chain.then(function () {
        return sb.from(t.table).delete().not(t.column, 'is', null);
      }).then(function (res) {
        if (res.error) {
          // so_exports / so_zone_allocations boleh belum ada (migrasi belum
          // diterapkan) — anggap sudah kosong.
          if ((t.table === 'so_exports' || t.table === 'so_zone_allocations') && isMissingTableError(res.error)) return;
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
      stockIndex = null; stockIndexes = { Lyra: null, MNH: null }; baselineMetas = { Lyra: null, MNH: null };
      zoneStockIndexes = { Lyra: null, MNH: null }; zoneStockIndex = null; zoneAllocations = []; zoneMetas = { Lyra: null, MNH: null };
      sessions = []; allResults = [];
      exportBatches = []; exportHistory = []; exportAnn = {};
      expPage = 0; expSearch = ''; selectedExportBatch = null;
      var es = $('expSearch'); if (es) es.value = '';
      stockFilter = ''; stockSearch = ''; stockPage = 0; stockPT = '';
      var sfL = $('stockFileLyra'); if (sfL) sfL.value = '';
      var sfM = $('stockFileMnh'); if (sfM) sfM.value = '';
      var zfL = $('zoneFileLyra'); if (zfL) zfL.value = '';
      var zfM = $('zoneFileMnh'); if (zfM) zfM.value = '';
      var sof = $('soFiles'); if (sof) sof.value = '';
      $('stockFileNameLyra').textContent = 'Belum ada baseline Lyra';
      $('stockFileNameMnh').textContent = 'Belum ada baseline MNH';
      $('zoneFileNameLyra').textContent = 'Belum ada file zone Lyra';
      $('zoneFileNameMnh').textContent = 'Belum ada file zone MNH';
      $('soFileName').textContent = 'Belum ada file dipilih — pilih file CSV hasil SO';
      refresh();
      showStatus('Semua data sudah dihapus. Dashboard kembali kosong — upload baseline dan file SO dari nol.', false);
    });
  }

  // ---------- File zone MODA/TATYA (opsional) ----------
  // File zone formatnya sama dengan file item bin location, cuma beda ZONE.
  // Index-nya dipakai untuk ketersediaan stock LEBIH (stock awal zone).
  // File DITOLAK bila Zone Code-nya bukan MODA/TATYA — supaya file Lyra/MNH
  // (zona SENTUL) tidak tidak sengaja di-upload sebagai file zone.
  function renderZoneInfo() {
    var elx = $('zoneInfo');
    if (!elx) return;
    if (!zoneStockIndex) { elx.textContent = 'Zone: belum dimuat — keterangan LEBIH menampilkan "file zone belum dimuat".'; return; }
    var parts = [];
    if (zoneMetas.Lyra) parts.push('Lyra ' + fmt(zoneStockIndexes.Lyra.totalRows) + ' baris');
    if (zoneMetas.MNH) parts.push('MNH ' + fmt(zoneStockIndexes.MNH.totalRows) + ' baris');
    elx.textContent = 'Zone MODA/TATYA gabungan (' + parts.join(' + ') + '): ' +
      fmt(zoneStockIndex.totalRows) + ' baris, ' + fmt(zoneStockIndex.distinctItems) + ' item. Ketersediaan = stock awal − pemakaian export.';
  }

  // Teks yang tampil setelah file dipilih, sebelum tombol Proses ditekan.
  function formatChosenFiles(names) {
    if (!names || !names.length) return '';
    return names.join(', ') + ' — belum diproses, tekan tombol Proses';
  }

  // Kembalikan tombol Proses ke keadaan awal setelah selesai (atau gagal):
  // input dikosongkan supaya file yang sama bisa dipilih lagi.
  function finishUpload(inputId, btnId) {
    $(inputId).value = '';
    var b = $(btnId);
    b.disabled = true;
    b.textContent = 'Proses';
  }

  // Buka/tutup kotak file stock (baseline + zone) supaya tidak makan tempat.
  // Standar: terbuka; pilihan pengguna bertahan selama halaman dibuka.
  var stockCollapsed = false;
  function stockToggleLabel(collapsed) {
    return collapsed ? '▸ Tampilkan file stock' : '▾ Sembunyikan file stock';
  }
  function applyStockCollapse() {
    var els = document.querySelectorAll('.stock-only');
    for (var i = 0; i < els.length; i++) els[i].style.display = stockCollapsed ? 'none' : '';
    $('toggleStockBtn').textContent = stockToggleLabel(stockCollapsed);
  }

  function onZoneFile(file, pt, done) {
    if (!file) { if (done) done(); return; }
    if (typeof XLSX === 'undefined') { showStatus('Pustaka SheetJS belum termuat. Periksa koneksi internet lalu muat ulang halaman.', true); if (done) done(); return; }
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var wb = XLSX.read(e.target.result, { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        var zones = distinctZoneCodes(rows);
        if (!zones.some(function (z) { var u = z.toUpperCase(); return u.indexOf('MODA') !== -1 || u.indexOf('TATYA') !== -1; })) {
          showStatus('File zone ditolak: Zone Code di file ini ' + (zones.length ? zones.join(', ') : '(tidak ada)') + ' — bukan MODA/TATYA. Pastikan file yang di-upload adalah file zone MODA/TATYA.', true);
          if (done) done();
          return;
        }
        var idx = buildStockIndex(rows);
        if (idx.error) { showStatus(idx.error, true); if (done) done(); return; }
        zoneStockIndexes[pt] = idx;
        zoneMetas[pt] = { fileName: file.name, uploadedAt: new Date().toISOString(), totalRows: idx.totalRows };
        $(pt === 'Lyra' ? 'zoneFileNameLyra' : 'zoneFileNameMnh').textContent = file.name;
        rebuildMergedZone();
        showStatus('File zone ' + pt + ' MODA/TATYA dimuat: ' + fmt(idx.totalRows) + ' baris, ' + fmt(idx.distinctItems) + ' item. Menyimpan ke Supabase...', false);
        saveBaseline(file.name, idx, pt, true).then(function (ok) {
          if (ok) showStatus('File zone ' + pt + ' tersimpan di Supabase. Keterangan LEBIH kini menampilkan ketersediaan zone.', false);
          else showStatus('File zone ' + pt + ' tampil di halaman ini, tetapi GAGAL tersimpan ke Supabase. Upload ulang setelah Supabase terhubung.', true);
          refresh();
          if (done) done();
        }, function () {
          showStatus('File zone ' + pt + ' tampil di halaman ini, tetapi GAGAL tersimpan ke Supabase. Upload ulang setelah Supabase terhubung.', true);
          refresh();
          if (done) done();
        });
      } catch (err) { showStatus('Gagal membaca file zone: ' + err.message, true); if (done) done(); }
    };
    reader.readAsArrayBuffer(file);
  }

  function onStockFile(file, pt, done) {
    if (!file) { if (done) done(); return; }
    if (typeof XLSX === 'undefined') { showStatus('Pustaka SheetJS belum termuat. Periksa koneksi internet lalu muat ulang halaman.', true); if (done) done(); return; }
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var wb = XLSX.read(e.target.result, { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        var idx = buildStockIndex(rows);
        if (idx.error) { showStatus(idx.error, true); if (done) done(); return; }
        stockIndexes[pt] = idx;
        baselineMetas[pt] = { fileName: file.name, uploadedAt: new Date().toISOString(), totalRows: idx.totalRows };
        rebuildMergedStock();
        $(pt === 'Lyra' ? 'stockFileNameLyra' : 'stockFileNameMnh').textContent = file.name;
        // Baseline berubah -> hitung ulang sesi lama terhadap baseline gabungan.
        recomputeAllResults(allResults, sessions, stockIndex);
        showStatus('Baseline ' + pt + ' dimuat: ' + fmt(idx.totalRows) + ' baris, ' + fmt(idx.distinctItems) + ' item, ' + fmt(idx.distinctBins) + ' bin. Menyimpan baseline ke Supabase...', false);
        saveBaseline(file.name, idx, pt).then(function (ok) {
          if (ok) showStatus('Baseline ' + pt + ' tersimpan di Supabase. Sekarang upload file CSV hasil SO — tiap file langsung masuk sebagai 1 sesi.', false);
          else showStatus('Baseline ' + pt + ' tampil di halaman ini, tetapi GAGAL tersimpan ke Supabase (tabel so_stores belum ada / belum terhubung). Upload baseline ulang setelah schema.sql dijalankan.', true);
          refresh();
          if (done) done();
        }, function () {
          showStatus('Baseline ' + pt + ' tampil di halaman ini, tetapi GAGAL tersimpan ke Supabase. Upload baseline ulang setelah Supabase terhubung.', true);
          refresh();
          if (done) done();
        });
      } catch (err) { showStatus('Gagal membaca file stock: ' + err.message, true); if (done) done(); }
    };
    reader.readAsArrayBuffer(file);
  }

  function onSoFiles(files, done) {
    if (!files || !files.length) { if (done) done(); return; }
    if (!stockIndex) { showStatus('Upload file baseline stock (.xlsx) dulu — hasil SO tidak bisa dibandingkan tanpa acuan stock.', true); if (done) done(); return; }
    var remaining = files.length;
    function oneDone() { remaining--; if (remaining <= 0 && done) done(); }
    Array.prototype.forEach.call(files, function (file) {
      var reader = new FileReader();
      reader.onload = function (e) {
        var parsed = parseCSV(e.target.result);
        if (!parsed.length) { showStatus(file.name + ': tidak ada baris yang bisa dibaca (periksa header Barcode, ProductName, Inspector, Location, Quantity).', true); oneDone(); return; }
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
          oneDone();
        }, function () {
          session.saved = false;
          showStatus('Sesi ' + file.name + ' tampil di halaman ini, tetapi GAGAL tersimpan. Tekan "Coba lagi" di daftar sesi.', true);
          refresh();
          oneDone();
        });
      };
      reader.readAsText(file);
    });
  }

  // Fungsi login (konstanta LOGIN_USER / LOGIN_PASS_HASH / AUTH_KEY ada di atas,
  // sebelum objek api, supaya nilainya sudah terisi saat diekspor).
  function isLoggedIn() {
    try { return window.sessionStorage.getItem(AUTH_KEY) === '1'; } catch (e) { return false; }
  }
  function sha256Hex(str) {
    if (typeof window === 'undefined' || !window.crypto || !window.crypto.subtle) return Promise.reject(new Error('WebCrypto tidak tersedia'));
    var data = new TextEncoder().encode(str);
    return window.crypto.subtle.digest('SHA-256', data).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }
  function checkLogin(user, passHash) {
    return normStr(user) === LOGIN_USER && passHash === LOGIN_PASS_HASH;
  }
  function applyLogin() {
    document.body.classList.toggle('locked', !isLoggedIn());
  }
  function tryLogin() {
    var u = $('loginUser').value, p = $('loginPass').value;
    var btn = $('loginBtn');
    btn.disabled = true; btn.textContent = 'Memeriksa...';
    sha256Hex(p).then(function (h) {
      btn.disabled = false; btn.textContent = 'Masuk';
      if (checkLogin(u, h)) {
        try { window.sessionStorage.setItem(AUTH_KEY, '1'); } catch (e) {}
        $('loginError').style.display = 'none';
        $('loginPass').value = '';
        applyLogin();
        initSupabase();
      } else {
        $('loginError').textContent = 'Username atau password salah.';
        $('loginError').style.display = 'block';
        $('loginPass').value = '';
        $('loginPass').focus();
      }
    }, function () {
      btn.disabled = false; btn.textContent = 'Masuk';
      $('loginError').textContent = 'Browser ini tidak mendukung login aman (WebCrypto). Coba browser lain.';
      $('loginError').style.display = 'block';
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    // Pilih file dulu, tekan Proses untuk memproses (tidak otomatis saat dipilih).
    function armUpload(inputId, btnId, nameElId, getNames) {
      $(inputId).addEventListener('change', function (e) {
        var files = e.target.files;
        if (!files || !files.length) { $(btnId).disabled = true; return; }
        $(nameElId).textContent = formatChosenFiles(getNames(files));
        $(btnId).disabled = false;
      });
    }
    armUpload('stockFileLyra', 'processStockLyra', 'stockFileNameLyra', function (f) { return [f[0].name]; });
    armUpload('stockFileMnh', 'processStockMnh', 'stockFileNameMnh', function (f) { return [f[0].name]; });
    armUpload('zoneFileLyra', 'processZoneLyra', 'zoneFileNameLyra', function (f) { return [f[0].name]; });
    armUpload('zoneFileMnh', 'processZoneMnh', 'zoneFileNameMnh', function (f) { return [f[0].name]; });
    armUpload('soFiles', 'processSo', 'soFileName', function (f) { return Array.prototype.map.call(f, function (x) { return x.name; }); });
    $('processStockLyra').addEventListener('click', function () {
      var b = $('processStockLyra'); b.disabled = true; b.textContent = 'Memproses...';
      onStockFile($('stockFileLyra').files[0], 'Lyra', function () { finishUpload('stockFileLyra', 'processStockLyra'); });
    });
    $('processStockMnh').addEventListener('click', function () {
      var b = $('processStockMnh'); b.disabled = true; b.textContent = 'Memproses...';
      onStockFile($('stockFileMnh').files[0], 'MNH', function () { finishUpload('stockFileMnh', 'processStockMnh'); });
    });
    $('processZoneLyra').addEventListener('click', function () {
      var b = $('processZoneLyra'); b.disabled = true; b.textContent = 'Memproses...';
      onZoneFile($('zoneFileLyra').files[0], 'Lyra', function () { finishUpload('zoneFileLyra', 'processZoneLyra'); });
    });
    $('processZoneMnh').addEventListener('click', function () {
      var b = $('processZoneMnh'); b.disabled = true; b.textContent = 'Memproses...';
      onZoneFile($('zoneFileMnh').files[0], 'MNH', function () { finishUpload('zoneFileMnh', 'processZoneMnh'); });
    });
    $('processSo').addEventListener('click', function () {
      var b = $('processSo'); b.disabled = true; b.textContent = 'Memproses...';
      onSoFiles($('soFiles').files, function () { finishUpload('soFiles', 'processSo'); });
    });
    $('toggleStockBtn').addEventListener('click', function () { stockCollapsed = !stockCollapsed; applyStockCollapse(); });
    $('filterDate').addEventListener('change', refresh);
    $('filterSession').addEventListener('change', refresh);
    $('filterStatus').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('filterLocation').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('filterExport').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('filterPT').addEventListener('change', function () { renderTable(resultsForSummary()); });
    $('inspectorFilterBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      var p = $('inspectorPanel');
      p.style.display = p.style.display === 'none' ? 'block' : 'none';
    });
    document.addEventListener('click', function (e) {
      var f = $('inspectorFilter');
      if (f && !f.contains(e.target)) $('inspectorPanel').style.display = 'none';
    });
    $('search').addEventListener('input', function () { renderTable(resultsForSummary()); });
    $('locSearch').addEventListener('input', function (e) { locSearch = e.target.value; locPage = 0; refresh(); });
    $('locPrevBtn').addEventListener('click', function () { if (locPage > 0) { locPage--; refresh(); } });
    $('locNextBtn').addEventListener('click', function () { locPage++; refresh(); });
    $('sessSearch').addEventListener('input', function (e) { sessSearch = e.target.value; sessPage = 0; refresh(); });
    $('sessPrevBtn').addEventListener('click', function () { if (sessPage > 0) { sessPage--; refresh(); } });
    $('sessNextBtn').addEventListener('click', function () { sessPage++; refresh(); });
    $('expSearch').addEventListener('input', function (e) { expSearch = e.target.value; expPage = 0; refresh(); });
    $('expPrevBtn').addEventListener('click', function () { if (expPage > 0) { expPage--; refresh(); } });
    $('expNextBtn').addEventListener('click', function () { expPage++; refresh(); });
    $('stockFilter').addEventListener('change', function (e) { stockFilter = e.target.value; stockPage = 0; renderStockList(); });
    $('stockPTFilter').addEventListener('change', function (e) { stockPT = e.target.value; stockPage = 0; renderStockList(); });
    $('stockSearch').addEventListener('input', function (e) { stockSearch = e.target.value; stockPage = 0; renderStockList(); });
    $('stockPrevBtn').addEventListener('click', function () { if (stockPage > 0) { stockPage--; renderStockList(); } });
    $('stockNextBtn').addEventListener('click', function () { stockPage++; renderStockList(); });
    $('exportBtn').addEventListener('click', exportCSV);
    $('resetBtn').addEventListener('click', resetAllData);
    $('loginBtn').addEventListener('click', tryLogin);
    $('loginPass').addEventListener('keydown', function (e) { if (e.key === 'Enter') tryLogin(); });
    $('loginUser').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('loginPass').focus(); });
    $('logoutBtn').addEventListener('click', function () {
      try { window.sessionStorage.removeItem(AUTH_KEY); } catch (e) {}
      window.location.reload();
    });
    applyLogin();
    if (isLoggedIn()) initSupabase();
    refresh();
  });
})(typeof window !== 'undefined' ? window : globalThis);
