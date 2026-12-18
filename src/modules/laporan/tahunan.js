'use strict';
// Laporan tahunan: ringkasan dana, arus kas per bulan, pembayaran warga, pengeluaran (+rincian), tagihan per rumah.
// Dipakai halaman cetak dan unduhan Excel.
const ExcelJS = require('exceljs');
const prisma = require('../../lib/prisma');
const ledger = require('../keuangan/ledger');
const { addPeriode } = require('../../lib/util');

const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const STATUS_PGL = { DRAFT: 'Draft', PENDING: 'Menunggu persetujuan', APPROVED: 'Disetujui', REJECTED: 'Ditolak', PAID: 'Sudah dibayar', CANCELLED: 'Dibatalkan' };
const METODE = { TUNAI: 'Tunai', TRANSFER: 'Transfer', MIDTRANS: 'Online' };

const tglLabel = (t) => { const [y, m, d] = t.split('-').map(Number); return `${d} ${BULAN[m - 1]} ${y}`; };
const besok = (t) => { const x = new Date(`${t}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

/** Data laporan untuk rentang tanggal (YYYY-MM-DD, inklusif). Angka/tahun saja = 1 Jan – 31 Des. */
async function data(rentang) {
  if (typeof rentang === 'number') rentang = { dari: `${rentang}-01-01`, sampai: `${rentang}-12-31` };
  const { dari, sampai } = rentang;
  const tahun = Number(sampai.slice(0, 4));
  const label = dari === sampai ? tglLabel(dari) : `${tglLabel(dari)} – ${tglLabel(sampai)}`;
  const awal = new Date(`${dari}T00:00:00+07:00`);
  const akhir = new Date(`${besok(sampai)}T00:00:00+07:00`);
  const kunciBulan = (d) => new Date(d.getTime() + 7 * 3600e3).toISOString().slice(0, 7);

  const [dana, saldoAwal, entries, pembayaran, pengeluaran, tagihan] = await Promise.all([
    prisma.dana.findMany({ orderBy: { id: 'asc' } }),
    ledger.saldoDana(prisma, { sampai: awal }),
    prisma.ledgerEntry.findMany({ where: { tanggal: { gte: awal, lt: akhir } }, orderBy: [{ tanggal: 'asc' }, { id: 'asc' }] }),
    prisma.pembayaran.findMany({
      where: { status: 'DIPOSTING', tanggal: { gte: awal, lt: akhir } },
      include: { rumah: { include: { penghunian: { where: { selesai: null }, take: 1 } } }, alokasi: { include: { tagihanItem: { include: { tagihan: true } } } } },
      orderBy: [{ tanggal: 'asc' }, { id: 'asc' }],
    }),
    prisma.pengeluaran.findMany({
      where: { createdAt: { lt: akhir }, OR: [{ dibayarAt: { gte: awal, lt: akhir } }, { dibayarAt: null, createdAt: { gte: awal }, status: { notIn: ['CANCELLED'] } }] },
      include: { rincian: { orderBy: { urutan: 'asc' } } },
      orderBy: [{ createdAt: 'asc' }],
    }),
    prisma.tagihan.findMany({ where: { periode: { gte: dari.slice(0, 7), lte: sampai.slice(0, 7) }, status: { not: 'DIBATALKAN' } }, include: { rumah: { include: { blok: true } } } }),
  ]);
  const danaMap = Object.fromEntries(dana.map((d) => [d.id, d]));

  const rekapDana = dana.filter((d) => d.aktif || entries.some((e) => e.danaId === d.id)).map((d) => {
    const e = entries.filter((x) => x.danaId === d.id);
    const masuk = e.filter((x) => x.arah === 'MASUK').reduce((s, x) => s + x.nominal, 0);
    const keluar = e.filter((x) => x.arah === 'KELUAR').reduce((s, x) => s + x.nominal, 0);
    const sa = saldoAwal.find((x) => x.id === d.id)?.saldo || 0;
    return { nama: d.nama, saldoAwal: sa, masuk, keluar, saldoAkhir: sa + masuk - keluar };
  });

  const bulanan = [];
  for (let k = dari.slice(0, 7); k <= sampai.slice(0, 7); k = addPeriode(k, 1)) {
    bulanan.push({ kunci: k, nama: `${BULAN[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}`, masuk: 0, keluar: 0 });
  }
  for (const e of entries) { const b = bulanan.find((x) => x.kunci === kunciBulan(e.tanggal)); if (b) b[e.arah === 'MASUK' ? 'masuk' : 'keluar'] += e.nominal; }

  const bayar = pembayaran.map((p) => {
    const periode = [...new Set(p.alokasi.map((a) => a.tagihanItem?.tagihan?.periode).filter(Boolean))].sort();
    return { tanggal: p.tanggal, nomor: p.nomor, rumah: p.rumah.kode, nama: p.rumah.penghunian[0]?.nama || '', metode: METODE[p.metode] || p.metode, untuk: periode.join(', '), nominal: p.nominal };
  });

  const keluar = pengeluaran.map((p) => ({
    tanggal: p.dibayarAt || p.createdAt, nomor: p.nomor, keperluan: p.kategori, keterangan: p.alasan, dana: danaMap[p.danaId]?.nama || '',
    status: STATUS_PGL[p.status] || p.status, dibayar: p.status === 'PAID', nominal: p.nominal, rincian: p.rincian,
  }));

  const perRumah = new Map();
  for (const t of tagihan) {
    const x = perRumah.get(t.rumahId) || { kode: t.rumah.kode, blok: t.rumah.blok.kode, nomor: t.rumah.nomor, tagihan: 0, terbayar: 0, bulanBelum: 0 };
    x.tagihan += t.total; x.terbayar += t.terbayar; if (t.status !== 'LUNAS') x.bulanBelum++;
    perRumah.set(t.rumahId, x);
  }
  const rumah = [...perRumah.values()].sort((a, b) => a.blok.localeCompare(b.blok) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));

  const total = {
    saldoAwal: rekapDana.reduce((s, d) => s + d.saldoAwal, 0),
    masuk: rekapDana.reduce((s, d) => s + d.masuk, 0),
    keluar: rekapDana.reduce((s, d) => s + d.keluar, 0),
    saldoAkhir: rekapDana.reduce((s, d) => s + d.saldoAkhir, 0),
    pembayaran: bayar.reduce((s, x) => s + x.nominal, 0),
    pengeluaranDibayar: keluar.filter((x) => x.dibayar).reduce((s, x) => s + x.nominal, 0),
    tagihan: rumah.reduce((s, x) => s + x.tagihan, 0),
    terbayar: rumah.reduce((s, x) => s + x.terbayar, 0),
  };
  // Versi sederhana ala laporan RT: saldo awal → pemasukan → pengeluaran → saldo akhir.
  // Pindah dana diabaikan (hanya pindah pos), pembatalan pembayaran mengurangi pemasukan iuran.
  const pglMap = Object.fromEntries(pengeluaran.map((p) => [p.id, p]));
  const masukRows = new Map();
  const keluarRows = [];
  let awalTahun = saldoAwal.reduce((s, x) => s + x.saldo, 0);
  const tambahMasuk = (key, nama, n) => { const r = masukRows.get(key) || { nama, nominal: 0 }; r.nominal += n; masukRows.set(key, r); };
  for (const e of entries) {
    if (e.sumberTipe === 'PINDAH') continue;
    const dn = danaMap[e.danaId]?.nama || '';
    if (e.jenis === 'SALDO_AWAL') { awalTahun += e.nominal; continue; }
    if (e.jenis === 'IURAN') { tambahMasuk(`IURAN:${e.danaId}`, `Iuran warga — ${dn}`, e.nominal); continue; }
    if (e.jenis === 'PEMBALIK' && e.sumberTipe === 'PEMBAYARAN') { tambahMasuk(`IURAN:${e.danaId}`, `Iuran warga — ${dn}`, e.arah === 'KELUAR' ? -e.nominal : e.nominal); continue; }
    if (e.arah === 'MASUK') { tambahMasuk(`M:${e.id}`, e.keterangan || 'Pemasukan lain', e.nominal); continue; }
    if (e.jenis === 'PENGELUARAN') { const p = pglMap[e.sumberId]; keluarRows.push({ tanggal: e.tanggal, nama: p ? p.kategori : e.keterangan, nominal: e.nominal }); continue; }
    if (e.jenis === 'BIAYA_MIDTRANS') { const r = keluarRows.find((x) => x.key === 'MID'); if (r) r.nominal += e.nominal; else keluarRows.push({ key: 'MID', tanggal: e.tanggal, nama: 'Biaya pembayaran online', nominal: e.nominal }); continue; }
    keluarRows.push({ tanggal: e.tanggal, nama: e.keterangan || 'Pengeluaran lain', nominal: e.nominal });
  }
  const pemasukan = [...masukRows.values()].filter((r) => r.nominal);
  const sumM = pemasukan.reduce((s, r) => s + r.nominal, 0);
  const sumK = keluarRows.reduce((s, r) => s + r.nominal, 0);
  const sederhana = { saldoAwal: awalTahun, pemasukan, pengeluaran: keluarRows, totalMasuk: sumM, totalKeluar: sumK, saldoAkhir: awalTahun + sumM - sumK };

  return { tahun, dari, sampai, label, rekapDana, bulanan, bayar, keluar, rumah, total, sederhana };
}

/** bagian: daftar kunci (kas, resume, iuran, pengeluaran, tunggakan); kosong = semua. resume = data resume bulanan. */
async function excel(d, namaPerumahan, bagian = [], resume = []) {
  const ikut = (k) => !bagian.length || bagian.includes(k);
  let ws;
  const wb = new ExcelJS.Workbook();
  wb.creator = namaPerumahan;
  const RP = '"Rp"#,##0';
  const tgl = (x) => new Date(new Date(x).getTime() + 7 * 3600e3).toISOString().slice(0, 10);
  const sheet = (nama, judul, kolom) => {
    const ws = wb.addWorksheet(nama);
    ws.addRow([`${judul} — ${namaPerumahan} — ${d.label}`]).font = { bold: true, size: 13 };
    ws.addRow([]);
    const h = ws.addRow(kolom.map((k) => k[0]));
    h.font = { bold: true };
    h.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } }; c.border = { bottom: { style: 'thin' } }; });
    kolom.forEach((k, i) => { ws.getColumn(i + 1).width = k[1]; if (k[2]) ws.getColumn(i + 1).numFmt = k[2]; });
    ws.views = [{ state: 'frozen', ySplit: 3 }];
    return ws;
  };
  const totalRow = (ws, cells) => { const r = ws.addRow(cells); r.font = { bold: true }; r.eachCell((c) => { c.border = { top: { style: 'thin' } }; }); };

  // Sheet pertama: laporan sederhana (sama dengan versi cetak)
  const S = d.sederhana;
  if (ikut('kas')) {
  ws = wb.addWorksheet('Laporan');
  ws.getColumn(1).width = 5; ws.getColumn(2).width = 46; ws.getColumn(3).width = 16; ws.getColumn(4).width = 16;
  ws.getColumn(3).numFmt = RP; ws.getColumn(4).numFmt = RP;
  [['LAPORAN KEUANGAN'], [namaPerumahan.toUpperCase()], [`Periode ${d.label}`]].forEach((t, i) => {
    const r = ws.addRow(['', t[0]]); ws.mergeCells(r.number, 2, r.number, 4); r.getCell(2).alignment = { horizontal: 'center' }; r.font = { bold: i < 2, size: i ? 11 : 13 };
  });
  ws.addRow([]);
  const tebal = (r) => { r.font = { bold: true }; return r; };
  tebal(ws.addRow(['I.', 'SALDO AWAL', null, S.saldoAwal]));
  tebal(ws.addRow(['II.', 'PEMASUKAN']));
  S.pemasukan.forEach((r, i) => ws.addRow([i + 1, r.nama, r.nominal]));
  tebal(ws.addRow(['', 'Jumlah pemasukan', null, S.totalMasuk]));
  tebal(ws.addRow(['III.', 'PENGELUARAN']));
  S.pengeluaran.forEach((r, i) => ws.addRow([i + 1, `${r.nama} (${tgl(r.tanggal)})`, r.nominal]));
  tebal(ws.addRow(['', 'Jumlah pengeluaran', null, -S.totalKeluar]));
  const akhir = tebal(ws.addRow(['IV.', 'SALDO AKHIR (I + II − III)', null, S.saldoAkhir]));
  akhir.eachCell((c) => { c.border = { top: { style: 'thin' }, bottom: { style: 'double' } }; });

  ws = sheet('Ringkasan', 'Ringkasan dana', [['Dana', 30], ['Saldo awal', 16, RP], ['Masuk', 16, RP], ['Keluar', 16, RP], ['Saldo akhir', 16, RP]]);
  d.rekapDana.forEach((x) => ws.addRow([x.nama, x.saldoAwal, x.masuk, x.keluar, x.saldoAkhir]));
  totalRow(ws, ['Total', d.total.saldoAwal, d.total.masuk, d.total.keluar, d.total.saldoAkhir]);

  ws = sheet('Per bulan', 'Arus kas per bulan', [['Bulan', 16], ['Masuk', 16, RP], ['Keluar', 16, RP], ['Selisih', 16, RP]]);
  d.bulanan.forEach((x) => ws.addRow([x.nama, x.masuk, x.keluar, x.masuk - x.keluar]));
  totalRow(ws, ['Total', d.total.masuk, d.total.keluar, d.total.masuk - d.total.keluar]);

  }
  if (ikut('resume') && resume.length) {
  ws = sheet('Resume bulanan', 'Resume bulanan kas', [['Uraian', 46], ['Nominal', 16, RP]]);
  for (const b of resume) {
    const h = ws.addRow([`${BULAN[Number(b.periode.slice(5)) - 1]} ${b.periode.slice(0, 4)}`]); h.font = { bold: true };
    ws.addRow(['Saldo kas awal', b.saldoAwal]);
    b.pemasukan.forEach((m) => ws.addRow([m.nama, m.nominal]));
    totalRow(ws, ['Jumlah', b.jumlah]);
    ws.addRow(['Pengeluaran']).font = { italic: true };
    b.keluar.forEach((k) => ws.addRow([`${k.nama} (${tgl(k.tanggal)})`, k.nominal]));
    totalRow(ws, ['Jumlah pengeluaran', b.totalKeluar]);
    totalRow(ws, ['Saldo kas akhir', b.saldoAkhir]);
    ws.addRow([]);
  }
  }
  if (ikut('iuran')) {
  ws = sheet('Pembayaran', 'Pembayaran iuran warga', [['Tanggal', 12], ['No.', 16], ['Nama warga', 28], ['No. blok', 10], ['Metode', 10], ['Untuk bulan', 26], ['Nominal', 15, RP]]);
  d.bayar.forEach((x) => ws.addRow([tgl(x.tanggal), x.nomor, x.nama || '(tanpa nama)', x.rumah, x.metode, x.untuk, x.nominal]));
  totalRow(ws, ['Total', '', '', `${d.bayar.length} pembayaran`, '', '', d.total.pembayaran]);

  }
  if (ikut('pengeluaran')) {
  ws = sheet('Pengeluaran', 'Pengeluaran', [['Tanggal', 12], ['No.', 14], ['Keperluan / rincian', 40], ['Dana', 20], ['Status', 20], ['Nominal', 15, RP]]);
  d.keluar.forEach((x) => {
    const r = ws.addRow([tgl(x.tanggal), x.nomor, x.keperluan, x.dana, x.status, x.nominal]);
    r.font = { bold: true };
    x.rincian.forEach((ri) => { const rr = ws.addRow(['', '', `   • ${ri.nama}`, '', '', ri.nominal]); rr.font = { color: { argb: 'FF555555' } }; });
  });
  totalRow(ws, ['Total sudah dibayar', '', '', '', '', d.total.pengeluaranDibayar]);

  }
  if (ikut('tunggakan')) {
  ws = sheet('Tagihan per rumah', 'Tagihan & tunggakan per rumah', [['Rumah', 10], ['Total tagihan', 16, RP], ['Terbayar', 16, RP], ['Sisa', 16, RP], ['Bulan belum lunas', 18]]);
  d.rumah.forEach((x) => ws.addRow([x.kode, x.tagihan, x.terbayar, x.tagihan - x.terbayar, x.bulanBelum]));
  totalRow(ws, ['Total', d.total.tagihan, d.total.terbayar, d.total.tagihan - d.total.terbayar, '']);

  }
  return wb.xlsx.writeBuffer();
}

module.exports = { data, excel, BULAN };
