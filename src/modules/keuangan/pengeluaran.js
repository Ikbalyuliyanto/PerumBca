'use strict';
// Alur pengeluaran: DRAFT → PENDING → APPROVED/REJECTED → PAID; CANCELLED.
// Saldo hanya berkurang saat PAID.
const prisma = require('../../lib/prisma');
const { AppError, nextNomor } = require('../../lib/util');
const { saldoSatuDana } = require('./ledger');
const { TX_OPTS } = require('./pembayaran');

function rapikanRincian(rincian) {
  return (rincian || []).filter((r) => r && String(r.nama || "").trim() && Number(r.nominal) > 0)
    .map((r, i) => ({ nama: String(r.nama).trim().slice(0, 120), nominal: Number(r.nominal), urutan: i }));
}

async function buat({ danaId, kategori, nominal, alasan, lampiranFileId, ajukan, userId, rincian, indukId = null }) {
  const rin = rapikanRincian(rincian);
  if (rin.some((r) => !Number.isInteger(r.nominal))) throw new AppError("Nominal rincian tidak valid.");
  nominal = rin.length ? rin.reduce((a, r) => a + r.nominal, 0) : Number(nominal);
  if (!Number.isInteger(nominal) || nominal <= 0) throw new AppError('Nominal tidak valid.');
  if (!alasan || !kategori) throw new AppError('Kategori dan alasan wajib diisi.');
  return prisma.$transaction(async (tx) => {
    const nomor = await nextNomor(tx, 'PGL');
    return tx.pengeluaran.create({
      data: { nomor, danaId, kategori, nominal, alasan, lampiranFileId, dibuatOlehId: userId, status: ajukan ? 'PENDING' : 'DRAFT', indukId, rincian: { create: rin } },
    });
  }, TX_OPTS);
}

async function transisi(id, dari, ke, data = {}) {
  const r = await prisma.pengeluaran.updateMany({ where: { id, status: { in: dari } }, data: { status: ke, ...data } });
  if (r.count === 0) throw new AppError(`Pengeluaran tidak dalam status ${dari.join('/')}.`);
  return prisma.pengeluaran.findUnique({ where: { id } });
}

const ajukan = (id, userId) => transisi(id, ['DRAFT'], 'PENDING');

async function putuskan(id, { userId, setuju, alasan }) {
  const p = await prisma.pengeluaran.findUnique({ where: { id } });
  if (!p) throw new AppError('Pengeluaran tidak ditemukan.', 404);
  if (p.dibuatOlehId === userId) throw new AppError('Anda tidak boleh menyetujui/menolak pengajuan sendiri.', 403);
  if (!setuju && !alasan) throw new AppError('Alasan penolakan wajib diisi.');
  return transisi(id, ['PENDING'], setuju ? 'APPROVED' : 'REJECTED', { disetujuiOlehId: userId, disetujuiAt: new Date(), alasanTolak: setuju ? null : alasan });
}

/** Catat pembayaran pengeluaran → PAID + ledger KELUAR. */
// Bila saldo dana kurang, kekurangannya bisa ditalangi dana lain (talanganDanaId): dicatat sebagai
// pindah dana (sumberTipe PINDAH) sebelum pengeluaran, supaya jelas berapa yang perlu dikembalikan nanti.
async function bayar(id, { userId, buktiFileId, tanggal, talanganDanaId = null }) {
  if (!buktiFileId) throw new AppError('Bukti pembayaran wajib diunggah.');
  return prisma.$transaction(async (tx) => {
    const [p] = await tx.$queryRaw`SELECT * FROM "Pengeluaran" WHERE id = ${id} FOR UPDATE`;
    if (!p) throw new AppError('Pengeluaran tidak ditemukan.', 404);
    if (p.status !== 'APPROVED') throw new AppError('Hanya pengeluaran APPROVED yang bisa dibayar.');
    const kunci = [p.danaId, talanganDanaId].filter(Boolean).sort((a, b) => a - b); // urutan tetap → tanpa deadlock
    for (const d of kunci) await tx.$executeRaw`SELECT pg_advisory_xact_lock(42001, ${d}::int)`;
    const saldo = await saldoSatuDana(tx, p.danaId);
    const when = tanggal || new Date();
    if (saldo < p.nominal) {
      const kurang = p.nominal - saldo;
      if (!talanganDanaId) throw new AppError(`Saldo dana tidak cukup (saldo Rp${saldo.toLocaleString('id-ID')}, kurang Rp${kurang.toLocaleString('id-ID')}). Pilih dana lain untuk menalangi.`);
      if (talanganDanaId === p.danaId) throw new AppError('Dana talangan harus berbeda dari dana pengeluaran.');
      const [dari, ke] = await Promise.all([tx.dana.findUnique({ where: { id: talanganDanaId } }), tx.dana.findUnique({ where: { id: p.danaId } })]);
      if (!dari) throw new AppError('Dana talangan tidak ditemukan.');
      const saldoTalang = await saldoSatuDana(tx, talanganDanaId);
      if (saldoTalang < kurang) throw new AppError(`Saldo ${dari.nama} juga tidak cukup untuk menalangi (saldo Rp${saldoTalang.toLocaleString('id-ID')}, butuh Rp${kurang.toLocaleString('id-ID')}).`);
      const ket = `Talangan ${p.nomor} ${p.kategori}`;
      const base = { nominal: kurang, jenis: 'LAINNYA', sumberTipe: 'PINDAH', tanggal: when, dibuatOlehId: userId };
      const out = await tx.ledgerEntry.create({ data: { ...base, danaId: talanganDanaId, arah: 'KELUAR', keterangan: `${ket} (ke ${ke.nama})` } });
      await tx.ledgerEntry.create({ data: { ...base, danaId: p.danaId, arah: 'MASUK', sumberId: out.id, keterangan: `${ket} (dari ${dari.nama})` } });
    } else if (talanganDanaId) talanganDanaId = null; // saldo cukup → talangan tidak dipakai
    await tx.ledgerEntry.create({
      data: { tanggal: when, danaId: p.danaId, arah: 'KELUAR', nominal: p.nominal, jenis: 'PENGELUARAN', sumberTipe: 'PENGELUARAN', sumberId: p.id, keterangan: `${p.nomor} ${p.kategori}: ${p.alasan}`.slice(0, 500), dibuatOlehId: userId },
    });
    return tx.pengeluaran.update({ where: { id }, data: { status: 'PAID', buktiFileId, dibayarAt: when } });
  }, TX_OPTS);
}

const batal = (id) => transisi(id, ['DRAFT', 'PENDING', 'APPROVED'], 'CANCELLED');

// Rincian bisa ditambah/dihapus selama belum disetujui; total pengeluaran ikut dihitung ulang.
const BISA_UBAH = ["DRAFT", "PENDING"];
async function hitungUlang(tx, id) {
  const agg = await tx.pengeluaranRincian.aggregate({ where: { pengeluaranId: id }, _sum: { nominal: true }, _count: true });
  if (agg._count) await tx.pengeluaran.update({ where: { id }, data: { nominal: agg._sum.nominal } });
}
async function tambahRincian(id, { nama, nominal }) {
  nama = String(nama || "").trim(); nominal = Number(nominal);
  if (nama.length < 2) throw new AppError("Nama rincian minimal 2 huruf.");
  if (!Number.isInteger(nominal) || nominal <= 0) throw new AppError("Nominal rincian tidak valid.");
  return prisma.$transaction(async (tx) => {
    const p = await tx.pengeluaran.findUnique({ where: { id }, include: { _count: { select: { rincian: true } } } });
    if (!p) throw new AppError("Pengeluaran tidak ditemukan.", 404);
    if (!BISA_UBAH.includes(p.status)) throw new AppError("Rincian hanya bisa diubah sebelum pengeluaran disetujui.");
    await tx.pengeluaranRincian.create({ data: { pengeluaranId: id, nama: nama.slice(0, 120), nominal, urutan: p._count.rincian } });
    await hitungUlang(tx, id);
  }, TX_OPTS);
}
async function hapusRincian(id, rincianId) {
  return prisma.$transaction(async (tx) => {
    const p = await tx.pengeluaran.findUnique({ where: { id }, include: { _count: { select: { rincian: true } } } });
    if (!p) throw new AppError("Pengeluaran tidak ditemukan.", 404);
    if (!BISA_UBAH.includes(p.status)) throw new AppError("Rincian hanya bisa diubah sebelum pengeluaran disetujui.");
    if (p._count.rincian <= 1) throw new AppError("Minimal harus ada satu rincian.");
    const d = await tx.pengeluaranRincian.deleteMany({ where: { id: rincianId, pengeluaranId: id } });
    if (!d.count) throw new AppError("Rincian tidak ditemukan.", 404);
    await hitungUlang(tx, id);
  }, TX_OPTS);
}

// Biaya tambahan di luar rencana (mis. saat pembangunan): pengajuan baru yang terhubung ke induknya,
// tetap melewati persetujuan. Dana sama dengan induk.
async function ajukanTambahan(indukId, { alasan, rincian, userId }) {
  const induk = await prisma.pengeluaran.findUnique({ where: { id: indukId } });
  if (!induk) throw new AppError("Pengeluaran induk tidak ditemukan.", 404);
  if (!["APPROVED", "PAID"].includes(induk.status)) throw new AppError("Tambahan hanya untuk pengeluaran yang sudah disetujui/dibayar. Sebelum itu, cukup tambah rinciannya.");
  const akar = induk.indukId || induk.id;
  const nama = induk.indukId ? induk.kategori.replace(/^Tambahan: /, "") : induk.kategori;
  return buat({ danaId: induk.danaId, kategori: `Tambahan: ${nama}`, alasan, rincian, userId, ajukan: true, indukId: akar });
}

module.exports = { ajukanTambahan, buat, ajukan, putuskan, bayar, batal, tambahRincian, hapusRincian };
