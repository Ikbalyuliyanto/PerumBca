'use strict';
// Data untuk halaman kuitansi (admin & warga memakai tampilan yang sama).
const prisma = require('../../lib/prisma');
const { periodeLabel } = require('../../lib/util');

const SATUAN = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];
/** 65000 → "enam puluh lima ribu" */
function terbilang(n) {
  n = Math.floor(Math.abs(n));
  if (n < 12) return SATUAN[n];
  if (n < 20) return `${terbilang(n - 10)} belas`;
  if (n < 100) return `${terbilang(Math.floor(n / 10))} puluh ${terbilang(n % 10)}`.trim();
  if (n < 200) return `seratus ${terbilang(n - 100)}`.trim();
  if (n < 1000) return `${terbilang(Math.floor(n / 100))} ratus ${terbilang(n % 100)}`.trim();
  if (n < 2000) return `seribu ${terbilang(n - 1000)}`.trim();
  for (const [b, s] of [[1e12, 'triliun'], [1e9, 'miliar'], [1e6, 'juta'], [1e3, 'ribu']]) {
    if (n >= b) return `${terbilang(Math.floor(n / b))} ${s} ${terbilang(n % b)}`.trim();
  }
  return '';
}
const kapital = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());

/** Ambil pembayaran terposting beserta penghuni, penerima, dan keterangan pembayaran. */
async function dataKuitansi(id, where = {}) {
  const p = await prisma.pembayaran.findFirst({
    where: { id: Number(id) || 0, status: 'DIPOSTING', ...where },
    include: { rumah: { include: { penghunian: { where: { selesai: null }, take: 1 } } }, alokasi: { include: { tagihanItem: { include: { tagihan: true } } } } },
  });
  if (!p) return null;
  const penerima = p.dibuatOlehId ? await prisma.user.findUnique({ where: { id: p.dibuatOlehId } }) : null;
  // "Iuran Kas, Kebersihan bulan Januari 2026, Februari 2026"
  const jenis = [...new Set(p.alokasi.map((a) => a.tagihanItem.nama))];
  const bulan = [...new Set(p.alokasi.map((a) => a.tagihanItem.tagihan.periode))].sort().map(periodeLabel);
  const untuk = jenis.length ? `Iuran ${jenis.join(', ')} bulan ${bulan.join(', ')}` : (p.catatan || 'Iuran warga');
  return {
    p,
    dari: `${p.rumah.penghunian[0]?.nama || 'Penghuni'} (Rumah ${p.rumah.kode})`,
    terbilang: `# ${kapital(terbilang(p.nominal))} Rupiah #`,
    untuk,
    penerima: penerima && !penerima.isSuperAdmin ? (penerima.nama || penerima.username) : 'Pengurus',
  };
}
module.exports = { dataKuitansi, terbilang };
