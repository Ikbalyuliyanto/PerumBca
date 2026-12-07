'use strict';
// Salinan data yang mudah dibaca (Excel), menyertai file impor. Nomor WA disamarkan.
// Ditulis streaming supaya hemat RAM di STB.
const ExcelJS = require('exceljs');
const prisma = require('../../lib/prisma');
const settings = require('../../lib/settings');
const ledger = require('../keuangan/ledger');
const { KONDISI, METODE, JENIS_KAS } = require('../../lib/util');

const RP = '"Rp"#,##0';
const tgl = (x) => (x ? new Date(new Date(x).getTime() + 7 * 3600e3).toISOString().slice(0, 10) : '');
const samar = (n) => { const s = String(n || ''); return !s ? '' : s.length < 8 ? '****' : s.slice(0, 4) + '*'.repeat(s.length - 7) + s.slice(-3); };
const TAGIHAN = { BELUM: 'Belum dibayar', SEBAGIAN: 'Sebagian', LUNAS: 'Lunas', DIBATALKAN: 'Dibebaskan' };
const BAYAR = { MENUNGGU: 'Menunggu verifikasi', DITOLAK: 'Ditolak', DIPOSTING: 'Diterima', DIBATALKAN: 'Dibatalkan' };
const KELUAR = { DRAFT: 'Draft', PENDING: 'Menunggu persetujuan', APPROVED: 'Disetujui, belum dibayar', REJECTED: 'Ditolak', PAID: 'Sudah dibayar', CANCELLED: 'Dibatalkan' };
exports.samar = samar;

exports.tulis = async (tujuan) => {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: tujuan, useStyles: true, useSharedStrings: false });
  const lembar = (nama, kolom) => {
    const ws = wb.addWorksheet(nama, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = kolom.map(([header, width, numFmt]) => ({ header, width, ...(numFmt ? { style: { numFmt } } : {}) }));
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: kolom.length } };
    return { isi: (v) => ws.addRow(v).commit(), tutup: () => ws.commit() };
  };
  // Baca bertahap menurut id.
  const semua = async function* (model, args = {}) {
    for (let akhir = 0; ;) {
      const rows = await model.findMany({ ...args, where: { id: { gt: akhir } }, orderBy: { id: 'asc' }, take: 300 });
      if (!rows.length) return;
      yield* rows;
      akhir = rows[rows.length - 1].id;
    }
  };

  const [saldo, nama, rumah] = await Promise.all([
    ledger.saldoDana(), settings.get('nama_perumahan'),
    prisma.rumah.findMany({ include: { blok: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: 'desc' } }, status: { orderBy: { berlakuMulai: 'desc' } } } }),
  ]);
  const bulan = tgl(new Date()).slice(0, 7);
  const dana = new Map(saldo.map((d) => [d.id, d.nama]));
  const warga = new Map(rumah.map((x) => [x.id, [x.kode, x.penghunian[0]?.nama || '']]));

  let ws = lembar('Ringkasan', [['Keterangan', 44], ['Nilai', 24, RP]]);
  ws.isi([nama, '']);
  ws.isi(['Tanggal ekspor', tgl(new Date())]);
  ws.isi(['Jumlah rumah', String(rumah.length)]);
  for (const d of saldo) if (d.aktif || d.saldo) ws.isi([`Saldo ${d.nama}`, d.saldo]);
  ws.isi(['Total saldo', saldo.reduce((s, d) => s + d.saldo, 0)]);
  ws.isi(['File Excel ini hanya untuk dilihat. Untuk impor, pilih file ZIP-nya.', '']);
  ws.tutup();

  ws = lembar('Warga', [['Blok', 10], ['Nama', 28], ['No. WA (disamarkan)', 20], ['Status', 18]]);
  rumah.sort((a, b) => a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));
  for (const x of rumah) {
    const k = x.status.find((s) => s.berlakuMulai <= bulan)?.kondisi || 'AKTIF';
    ws.isi([x.kode, x.penghunian[0]?.nama || '', samar(x.penghunian[0]?.noWa), KONDISI[k]?.[1] || k]);
  }
  ws.tutup();

  ws = lembar('Tagihan', [['Bulan', 10], ['Blok', 10], ['Nama', 28], ['Iuran', 34], ['Tagihan', 14, RP], ['Dibayar', 14, RP], ['Sisa', 14, RP], ['Status', 16]]);
  for await (const t of semua(prisma.tagihan, { include: { items: { orderBy: { urutan: 'asc' } } } })) {
    const batal = t.status === 'DIBATALKAN';
    ws.isi([t.periode, ...warga.get(t.rumahId), t.items.map((i) => i.nama).join(', '), batal ? 0 : t.total, t.terbayar, batal ? 0 : t.total - t.terbayar, TAGIHAN[t.status]]);
  }
  ws.tutup();

  ws = lembar('Pembayaran', [['Tanggal', 12], ['Nomor', 18], ['Blok', 10], ['Nama', 28], ['Cara', 12], ['Jumlah', 14, RP], ['Status', 20], ['Catatan', 30]]);
  for await (const p of semua(prisma.pembayaran)) ws.isi([tgl(p.tanggal), p.nomor, ...warga.get(p.rumahId), METODE[p.metode] || p.metode, p.nominal, BAYAR[p.status], p.catatan || '']);
  ws.tutup();

  ws = lembar('Buku Kas', [['Tanggal', 12], ['Dana', 26], ['Jenis', 16], ['Keterangan', 44], ['Masuk', 14, RP], ['Keluar', 14, RP]]);
  for await (const e of semua(prisma.ledgerEntry)) ws.isi([tgl(e.tanggal), dana.get(e.danaId) || '', JENIS_KAS[e.jenis] || e.jenis, e.keterangan || '', e.arah === 'MASUK' ? e.nominal : null, e.arah === 'KELUAR' ? e.nominal : null]);
  ws.tutup();

  ws = lembar('Pengeluaran', [['Tanggal', 12], ['Nomor', 18], ['Keperluan', 34], ['Rincian', 50], ['Dana', 26], ['Jumlah', 14, RP], ['Status', 24]]);
  for await (const p of semua(prisma.pengeluaran, { include: { rincian: { orderBy: { urutan: 'asc' } } } })) {
    ws.isi([tgl(p.createdAt), p.nomor, p.kategori, p.rincian.map((x) => `${x.nama} Rp${x.nominal.toLocaleString('id-ID')}`).join('; '), dana.get(p.danaId) || '', p.nominal, KELUAR[p.status]]);
  }
  ws.tutup();
  await wb.commit();
};
