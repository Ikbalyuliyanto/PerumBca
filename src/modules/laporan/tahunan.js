'use strict';
// Laporan tahunan: ringkasan dana, arus kas per bulan, pembayaran warga, pengeluaran (+rincian), tagihan per rumah.
// Dipakai halaman cetak dan unduhan Excel.
const ExcelJS = require('exceljs');
const prisma = require('../../lib/prisma');
const ledger = require('../keuangan/ledger');

const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const STATUS_PGL = { DRAFT: 'Draft', PENDING: 'Menunggu persetujuan', APPROVED: 'Disetujui', REJECTED: 'Ditolak', PAID: 'Sudah dibayar', CANCELLED: 'Dibatalkan' };
const METODE = { TUNAI: 'Tunai', TRANSFER: 'Transfer', MIDTRANS: 'Online' };

async function data(tahun) {
  const awal = new Date(`${tahun}-01-01T00:00:00+07:00`);
  const akhir = new Date(`${tahun + 1}-01-01T00:00:00+07:00`);
  const bulanKe = (d) => Number(new Date(d.getTime() + 7 * 3600e3).toISOString().slice(5, 7)) - 1;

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
    prisma.tagihan.findMany({ where: { periode: { gte: `${tahun}-01`, lte: `${tahun}-12` }, status: { not: 'DIBATALKAN' } }, include: { rumah: { include: { blok: true } } } }),
  ]);
  const danaMap = Object.fromEntries(dana.map((d) => [d.id, d]));

  const rekapDana = dana.filter((d) => d.aktif || entries.some((e) => e.danaId === d.id)).map((d) => {
    const e = entries.filter((x) => x.danaId === d.id);
    const masuk = e.filter((x) => x.arah === 'MASUK').reduce((s, x) => s + x.nominal, 0);
    const keluar = e.filter((x) => x.arah === 'KELUAR').reduce((s, x) => s + x.nominal, 0);
    const sa = saldoAwal.find((x) => x.id === d.id)?.saldo || 0;
    return { nama: d.nama, saldoAwal: sa, masuk, keluar, saldoAkhir: sa + masuk - keluar };
  });

  const bulanan = BULAN.map((nama) => ({ nama, masuk: 0, keluar: 0 }));
  for (const e of entries) bulanan[bulanKe(e.tanggal)][e.arah === 'MASUK' ? 'masuk' : 'keluar'] += e.nominal;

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
  return { tahun, rekapDana, bulanan, bayar, keluar, rumah, total };
}

async function excel(d, namaPerumahan) {
  const wb = new ExcelJS.Workbook();
  wb.creator = namaPerumahan;
  const RP = '"Rp"#,##0';
  const tgl = (x) => new Date(new Date(x).getTime() + 7 * 3600e3).toISOString().slice(0, 10);
  const sheet = (nama, judul, kolom) => {
    const ws = wb.addWorksheet(nama);
    ws.addRow([`${judul} — ${namaPerumahan} — Tahun ${d.tahun}`]).font = { bold: true, size: 13 };
    ws.addRow([]);
    const h = ws.addRow(kolom.map((k) => k[0]));
    h.font = { bold: true };
    h.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } }; c.border = { bottom: { style: 'thin' } }; });
    kolom.forEach((k, i) => { ws.getColumn(i + 1).width = k[1]; if (k[2]) ws.getColumn(i + 1).numFmt = k[2]; });
    ws.views = [{ state: 'frozen', ySplit: 3 }];
    return ws;
  };
  const totalRow = (ws, cells) => { const r = ws.addRow(cells); r.font = { bold: true }; r.eachCell((c) => { c.border = { top: { style: 'thin' } }; }); };

  let ws = sheet('Ringkasan', 'Ringkasan dana', [['Dana', 30], ['Saldo awal', 16, RP], ['Masuk', 16, RP], ['Keluar', 16, RP], ['Saldo akhir', 16, RP]]);
  d.rekapDana.forEach((x) => ws.addRow([x.nama, x.saldoAwal, x.masuk, x.keluar, x.saldoAkhir]));
  totalRow(ws, ['Total', d.total.saldoAwal, d.total.masuk, d.total.keluar, d.total.saldoAkhir]);

  ws = sheet('Per bulan', 'Arus kas per bulan', [['Bulan', 16], ['Masuk', 16, RP], ['Keluar', 16, RP], ['Selisih', 16, RP]]);
  d.bulanan.forEach((x) => ws.addRow([x.nama, x.masuk, x.keluar, x.masuk - x.keluar]));
  totalRow(ws, ['Total', d.total.masuk, d.total.keluar, d.total.masuk - d.total.keluar]);

  ws = sheet('Pembayaran', 'Pembayaran iuran warga', [['Tanggal', 12], ['No.', 16], ['Rumah', 9], ['Nama', 26], ['Metode', 10], ['Untuk bulan', 26], ['Nominal', 15, RP]]);
  d.bayar.forEach((x) => ws.addRow([tgl(x.tanggal), x.nomor, x.rumah, x.nama, x.metode, x.untuk, x.nominal]));
  totalRow(ws, ['Total', '', '', `${d.bayar.length} pembayaran`, '', '', d.total.pembayaran]);

  ws = sheet('Pengeluaran', 'Pengeluaran', [['Tanggal', 12], ['No.', 14], ['Keperluan / rincian', 40], ['Dana', 20], ['Status', 20], ['Nominal', 15, RP]]);
  d.keluar.forEach((x) => {
    const r = ws.addRow([tgl(x.tanggal), x.nomor, x.keperluan, x.dana, x.status, x.nominal]);
    r.font = { bold: true };
    x.rincian.forEach((ri) => { const rr = ws.addRow(['', '', `   • ${ri.nama}`, '', '', ri.nominal]); rr.font = { color: { argb: 'FF555555' } }; });
  });
  totalRow(ws, ['Total sudah dibayar', '', '', '', '', d.total.pengeluaranDibayar]);

  ws = sheet('Tagihan per rumah', 'Tagihan & tunggakan per rumah', [['Rumah', 10], ['Total tagihan', 16, RP], ['Terbayar', 16, RP], ['Sisa', 16, RP], ['Bulan belum lunas', 18]]);
  d.rumah.forEach((x) => ws.addRow([x.kode, x.tagihan, x.terbayar, x.tagihan - x.terbayar, x.bulanBelum]));
  totalRow(ws, ['Total', d.total.tagihan, d.total.terbayar, d.total.tagihan - d.total.terbayar, '']);

  return wb.xlsx.writeBuffer();
}

module.exports = { data, excel, BULAN };
