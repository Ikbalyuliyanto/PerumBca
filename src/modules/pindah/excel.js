'use strict';
// Salinan data yang mudah dibaca (Excel), menyertai file impor. Nomor WA disamarkan.
// Ditulis streaming supaya hemat RAM di STB.
const ExcelJS = require('exceljs');
const prisma = require('../../lib/prisma');
const settings = require('../../lib/settings');
const ledger = require('../keuangan/ledger');
const { KONDISI, METODE, JENIS_KAS } = require('../../lib/util');

const RP = '"Rp"#,##0;[Red]-"Rp"#,##0;"-"';
const TGL = 'dd/mm/yyyy';
const BULAN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const W = { judul: 'FF0B7A55', zebra: 'FFF5F9F7', total: 'FFDFF1E9', garis: 'FFD5DDD9', abu: 'FF7A8580', hijau: 'FF0B7A55', merah: 'FFC0392B', kuning: 'FFB7791F' };
// Tanggal WIB sebagai tanggal Excel asli (bisa diurutkan & difilter).
const hari = (x) => { const d = new Date(new Date(x).getTime() + 7 * 3600e3); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); };
const samar = (n) => { const s = String(n || ''); return !s ? '' : s.length < 8 ? '****' : s.slice(0, 4) + '*'.repeat(s.length - 7) + s.slice(-3); };
const BAYAR = { MENUNGGU: ['Menunggu', 'kuning'], DITOLAK: ['Ditolak', 'abu'], DIPOSTING: ['Diterima', 'hijau'], DIBATALKAN: ['Dibatalkan', 'abu'] };
const KELUAR = { DRAFT: ['Draft', 'abu'], PENDING: ['Menunggu', 'kuning'], APPROVED: ['Siap dibayar', 'kuning'], REJECTED: ['Ditolak', 'abu'], PAID: ['Sudah dibayar', 'hijau'], CANCELLED: ['Dibatalkan', 'abu'] };
const isiWarna = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const tipis = { style: 'thin', color: { argb: W.garis } };
const KOTAK = { top: tipis, bottom: tipis, left: tipis, right: tipis };

exports.tulis = async (tujuan) => {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: tujuan, useStyles: true, useSharedStrings: false });
  const [saldo, nama, rumah, tagihan] = await Promise.all([
    ledger.saldoDana(), settings.get('nama_perumahan'),
    prisma.rumah.findMany({ include: { blok: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: 'desc' } }, status: { orderBy: { berlakuMulai: 'desc' } } } }),
    prisma.tagihan.findMany({ select: { rumahId: true, periode: true, total: true, terbayar: true, status: true } }),
  ]);
  const kini = hari(new Date());
  const sub = `${nama}  ·  per ${kini.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`;

  // kolom: [judul, lebar, format, rata]
  const lembar = (tab, judul, kolom, { beku = 0, tegak = false, saring = true, ket = '' } = {}) => {
    const ws = wb.addWorksheet(tab, {
      views: [{ state: 'frozen', xSplit: beku, ySplit: 4, showGridLines: false }],
      pageSetup: { paperSize: 9, orientation: tegak ? 'portrait' : 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '4:4', horizontalCentered: true, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } },
      headerFooter: { oddFooter: '&C&8Halaman &P dari &N' },
    });
    ws.columns = kolom.map(([, width]) => ({ width }));
    const atas = (n, teks, font, tinggi) => { const r = ws.getRow(n); r.getCell(1).value = teks; r.getCell(1).font = font; r.height = tinggi; r.commit(); };
    atas(1, judul, { bold: true, size: 16, color: { argb: W.judul } }, 24);
    atas(2, sub, { size: 10, color: { argb: W.abu } }, 15);
    atas(3, ket, { size: 9, italic: true, color: { argb: W.abu } }, 15);
    const h = ws.getRow(4);
    h.height = 22;
    kolom.forEach(([t, , , rata], i) => { const c = h.getCell(i + 1); c.value = t; c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = isiWarna(W.judul); c.border = KOTAK; c.alignment = { vertical: 'middle', horizontal: rata || 'left', indent: rata === 'center' ? 0 : 1 }; });
    h.commit();
    if (saring) ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: kolom.length } };
    let n = 4, belang = false;
    const tulis = (nilai, { tebal = false, warna = {}, dasar = null, kecil = false } = {}) => {
      const r = ws.getRow(++n);
      r.height = kecil ? 15 : 18;
      kolom.forEach(([, , fmt, rata], i) => {
        const c = r.getCell(i + 1), v = nilai[i];
        c.value = v === undefined || v === '' ? null : v;
        if (fmt) c.numFmt = fmt;
        c.font = { bold: tebal, size: kecil ? 10 : 11, ...(warna[i] || kecil ? { color: { argb: W[warna[i]] || W.abu } } : {}) };
        c.alignment = { vertical: 'middle', horizontal: rata || 'left', indent: rata === 'center' ? 0 : kecil && !rata ? 3 : 1 };
        c.border = KOTAK;
        if (dasar) c.fill = isiWarna(dasar);
      });
      r.commit();
    };
    return {
      baris: (nilai, o = {}) => { belang = !belang; tulis(nilai, { dasar: belang ? null : W.zebra, ...o }); },
      anak: (nilai) => tulis(nilai, { kecil: true, dasar: belang ? null : W.zebra }),
      total: (nilai) => tulis(nilai, { tebal: true, dasar: W.total }),
      tutup: () => ws.commit(),
    };
  };

  const bulanKini = kini.toISOString().slice(0, 7);
  const dana = new Map(saldo.map((d) => [d.id, d.nama]));
  const warga = new Map(rumah.map((x) => [x.id, [x.kode, x.penghunian[0]?.nama || '—']]));
  const kondisi = (x) => x.status.find((s) => s.berlakuMulai <= bulanKini)?.kondisi || 'AKTIF';
  rumah.sort((a, b) => a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));
  const terbuka = tagihan.filter((t) => t.status !== 'DIBATALKAN' && t.total > t.terbayar);

  let ws = lembar('Ringkasan', 'RINGKASAN', [['Keterangan', 42], ['Jumlah', 22, RP, 'right']], { tegak: true, saring: false, ket: 'File ini untuk dilihat saja. Untuk impor, pilih file ZIP-nya.' });
  for (const d of saldo) if (d.aktif || d.saldo) ws.baris([/^saldo/i.test(d.nama) ? d.nama : `Saldo ${d.nama}`, d.saldo]);
  ws.total(['TOTAL SALDO', saldo.reduce((s, d) => s + d.saldo, 0)]);
  ws.baris(['Tunggakan warga', terbuka.reduce((s, t) => s + t.total - t.terbayar, 0)], { warna: { 1: 'merah' } });
  ws.baris(['Rumah yang menunggak', `${new Set(terbuka.map((t) => t.rumahId)).size} rumah`]);
  ws.baris(['Jumlah rumah', `${rumah.length} rumah`]);
  ws.baris(['Rumah berpenghuni', `${rumah.filter((x) => kondisi(x) === 'AKTIF').length} rumah`]);
  ws.tutup();

  ws = lembar('Warga', 'DATA WARGA', [['No', 6, null, 'center'], ['Blok', 10, null, 'center'], ['Nama', 32], ['No. WA', 20], ['Status', 20]], { tegak: true, ket: 'Nomor WA disamarkan.' });
  rumah.forEach((x, i) => { const k = kondisi(x); ws.baris([i + 1, ...warga.get(x.id), samar(x.penghunian[0]?.noWa) || '—', KONDISI[k]?.[1] || k], { warna: { 4: k === 'AKTIF' ? 'hijau' : 'abu' } }); });
  ws.tutup();

  // Satu lembar per tahun: rumah ke bawah, bulan ke samping.
  const perTahun = new Map();
  for (const t of tagihan) { const [th, b] = t.periode.split('-'); if (!perTahun.has(th)) perTahun.set(th, new Map()); perTahun.get(th).set(`${t.rumahId}-${Number(b)}`, t); }
  for (const th of [...perTahun.keys()].sort()) {
    const peta = perTahun.get(th), sisaBulan = Array(12).fill(0);
    let jBayar = 0, jSisa = 0;
    ws = lembar(`Iuran ${th}`, `IURAN WARGA ${th}`, [['No', 5, null, 'center'], ['Blok', 8, null, 'center'], ['Nama', 24], ...BULAN.map((b) => [b, 9.5, '#,##0', 'center']), ['Sudah bayar', 16, RP, 'right'], ['Tunggakan', 16, RP, 'right']], { beku: 3, ket: 'Lunas = sudah dibayar.  Angka merah = sisa yang belum dibayar.  Bebas = tidak ditagih.  Kosong = belum ada tagihan.' });
    rumah.forEach((x, i) => {
      let bayar = 0, sisa = 0;
      const warna = { 16: 'merah' };
      const sel = BULAN.map((_, b) => {
        const t = peta.get(`${x.id}-${b + 1}`);
        if (!t) return null;
        bayar += t.terbayar;
        if (t.status === 'DIBATALKAN') { warna[b + 3] = 'abu'; return 'Bebas'; }
        const s = t.total - t.terbayar;
        if (s <= 0) { warna[b + 3] = 'hijau'; return 'Lunas'; }
        sisa += s; sisaBulan[b] += s; warna[b + 3] = 'merah';
        return s;
      });
      jBayar += bayar; jSisa += sisa;
      ws.baris([i + 1, ...warga.get(x.id), ...sel, bayar, sisa], { warna });
    });
    ws.total(['', '', 'BELUM DIBAYAR', ...sisaBulan.map((s) => s || null), jBayar, jSisa]);
    ws.tutup();
  }

  ws = lembar('Pembayaran', 'PEMBAYARAN IURAN', [['No', 6, null, 'center'], ['Tanggal', 13, TGL, 'center'], ['Blok', 9, null, 'center'], ['Nama', 28], ['Cara bayar', 13], ['Jumlah', 16, RP, 'right'], ['Status', 14], ['No. kuitansi', 19]], { ket: 'Total hanya menghitung yang berstatus Diterima.' });
  let jml = 0, no = 0;
  for (const p of await prisma.pembayaran.findMany({ orderBy: [{ tanggal: 'asc' }, { id: 'asc' }] })) {
    const [st, w] = BAYAR[p.status];
    if (p.status === 'DIPOSTING') jml += p.nominal;
    ws.baris([++no, hari(p.tanggal), ...warga.get(p.rumahId), METODE[p.metode] || p.metode, p.nominal, st, p.nomor], { warna: { 6: w, ...(w === 'abu' ? { 5: 'abu' } : {}) } });
  }
  ws.total(['', '', '', 'TOTAL DITERIMA', '', jml, '', '']);
  ws.tutup();

  ws = lembar('Buku Kas', 'BUKU KAS', [['No', 6, null, 'center'], ['Tanggal', 13, TGL, 'center'], ['Keterangan', 74], ['Jenis', 14], ['Dana', 28], ['Masuk', 16, RP, 'right'], ['Keluar', 16, RP, 'right'], ['Saldo', 17, RP, 'right']], { ket: 'Saldo = gabungan semua dana setelah transaksi itu.' });
  let masuk = 0, keluar = 0; no = 0;
  for (const e of await prisma.ledgerEntry.findMany({ orderBy: [{ tanggal: 'asc' }, { id: 'asc' }] })) {
    const m = e.arah === 'MASUK';
    if (m) masuk += e.nominal; else keluar += e.nominal;
    ws.baris([++no, hari(e.tanggal), e.keterangan || '', JENIS_KAS[e.jenis] || e.jenis, dana.get(e.danaId) || '', m ? e.nominal : null, m ? null : e.nominal, masuk - keluar], { warna: { 5: 'hijau', 6: 'merah' } });
  }
  ws.total(['', '', 'TOTAL', '', '', masuk, keluar, masuk - keluar]);
  ws.tutup();

  ws = lembar('Pengeluaran', 'PENGELUARAN', [['No', 6, null, 'center'], ['Tanggal', 13, TGL, 'center'], ['Keperluan', 46], ['Rincian', 16, RP, 'right'], ['Jumlah', 17, RP, 'right'], ['Dana', 26], ['Status', 16]], { saring: false, ket: 'Total hanya menghitung yang sudah dibayar.' });
  jml = 0; no = 0;
  for (const p of await prisma.pengeluaran.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { rincian: { orderBy: { urutan: 'asc' } } } })) {
    const [st, w] = KELUAR[p.status];
    if (p.status === 'PAID') jml += p.nominal;
    ws.baris([++no, hari(p.createdAt), p.kategori, '', p.nominal, dana.get(p.danaId) || '', st], { tebal: true, warna: { 6: w, ...(w === 'abu' ? { 2: 'abu', 4: 'abu' } : {}) } });
    for (const x of p.rincian) ws.anak(['', '', x.nama, x.nominal]);
  }
  ws.total(['', '', 'TOTAL SUDAH DIBAYAR', '', jml, '', '']);
  ws.tutup();
  await wb.commit();
};
