'use strict';
// Jadwal ronda: acak regu, buat malam piket, edit (draft / superadmin), dan tukar jadwal antar dua orang.
const crypto = require('crypto');
const prisma = require('../../lib/prisma');
const { AppError } = require('../../lib/util');

const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

/** 'YYYY-MM-DD' → Date UTC tengah malam (kolom @db.Date). */
const tgl = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) throw new AppError('Tanggal tidak valid.');
  return new Date(`${s}T00:00:00Z`);
};
const iso = (d) => d.toISOString().slice(0, 10);
/** Hari ini (WIB) sebagai Date UTC tengah malam, untuk membandingkan dengan kolom tanggal. */
const hariIni = () => tgl(new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10));

/** Semua tanggal dengan hari tertentu di antara mulai..selesai (inklusif). */
function daftarTanggal(mulai, selesai, hari) {
  const out = [];
  const d = new Date(mulai);
  while (d.getUTCDay() !== hari) d.setUTCDate(d.getUTCDate() + 1);
  for (; d <= selesai; d.setUTCDate(d.getUTCDate() + 7)) out.push(new Date(d));
  return out;
}

function acakUrutan(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Bagi anggota ke regu secara acak & rata. Penasihat dibagi terpisah; anggota pertama tiap regu jadi ketua. */
function acakRegu(anggota, jumlahRegu) {
  const regu = Array.from({ length: jumlahRegu }, () => []);
  acakUrutan(anggota.filter((a) => !a.penasihat)).forEach((a, i) => regu[i % jumlahRegu].push({ anggotaId: a.id, peran: 'ANGGOTA' }));
  regu.forEach((r) => { if (r[0]) r[0].peran = 'KETUA'; });
  acakUrutan(anggota.filter((a) => a.penasihat)).forEach((a, i) => regu[i % jumlahRegu].push({ anggotaId: a.id, peran: 'PENASIHAT' }));
  return regu;
}

/** Isi regu + malam piket + tugas per orang untuk jadwal (dalam transaksi). regu: [[{anggotaId, peran}]] */
async function isiJadwal(tx, jadwal, regu) {
  const reguRows = [];
  for (let i = 0; i < regu.length; i++) {
    reguRows.push(await tx.rondaRegu.create({
      data: { jadwalId: jadwal.id, nomor: i + 1, anggota: { create: regu[i].map((m, k) => ({ anggotaId: m.anggotaId, peran: m.peran, urutan: k })) } },
    }));
  }
  const tanggal = daftarTanggal(jadwal.mulai, jadwal.selesai, jadwal.hari);
  for (let i = 0; i < tanggal.length; i++) {
    const idx = i % regu.length;
    const piket = regu[idx].filter((m) => m.peran !== 'PENASIHAT');
    await tx.rondaShift.create({
      data: { jadwalId: jadwal.id, reguId: reguRows[idx].id, tanggal: tanggal[i], tugas: { create: piket.map((m) => ({ anggotaId: m.anggotaId, asalAnggotaId: m.anggotaId })) } },
    });
  }
}

function cekParam({ nama, mulai, selesai, hari, jumlahRegu }) {
  const m = tgl(mulai), s = tgl(selesai);
  if (s < m) throw new AppError('Tanggal selesai harus setelah tanggal mulai.');
  if ((s - m) / 86400e3 > 400) throw new AppError('Rentang jadwal maksimal sekitar 1 tahun.');
  const h = Number(hari), n = Number(jumlahRegu);
  if (!(h >= 0 && h <= 6)) throw new AppError('Hari tidak valid.');
  if (!(n >= 1 && n <= 20)) throw new AppError('Jumlah regu 1–20.');
  if (!daftarTanggal(m, s, h).length) throw new AppError(`Tidak ada hari ${HARI[h]} di rentang itu.`);
  return { nama: String(nama || '').trim().slice(0, 100) || `Ronda ${mulai} s/d ${selesai}`, mulai: m, selesai: s, hari: h, jumlahRegu: n };
}

/** Buat jadwal DRAFT dengan regu acak. */
async function buatAcak(param, anggotaIds, userId) {
  const p = cekParam(param);
  const anggota = await prisma.rondaAnggota.findMany({ where: { id: { in: anggotaIds.map(Number) }, aktif: true } });
  if (anggota.filter((a) => !a.penasihat).length < p.jumlahRegu) throw new AppError('Anggota piket kurang dari jumlah regu.');
  return prisma.$transaction(async (tx) => {
    const j = await tx.rondaJadwal.create({ data: { ...p, createdById: userId } });
    await isiJadwal(tx, j, acakRegu(anggota, p.jumlahRegu));
    return j;
  }, { timeout: 30000 });
}

/** Buat jadwal dengan susunan regu tetap (impor dari jadwal kertas). */
async function buatTetap(param, regu, { status = 'DRAFT', userId = null } = {}) {
  const p = cekParam({ ...param, jumlahRegu: regu.length });
  return prisma.$transaction(async (tx) => {
    const j = await tx.rondaJadwal.create({ data: { ...p, status, createdById: userId, terkunciAt: status === 'TERKUNCI' ? new Date() : null } });
    await isiJadwal(tx, j, regu);
    return j;
  }, { timeout: 30000 });
}

/** Acak ulang jadwal DRAFT dengan anggota yang sama. */
async function acakUlang(jadwalId) {
  const j = await prisma.rondaJadwal.findUnique({ where: { id: jadwalId }, include: { regu: { include: { anggota: { include: { anggota: true } } } } } });
  if (!j) throw new AppError('Jadwal tidak ditemukan', 404);
  if (j.status !== 'DRAFT') throw new AppError('Jadwal sudah disimpan, tidak bisa diacak ulang.');
  const anggota = j.regu.flatMap((r) => r.anggota.map((x) => ({ ...x.anggota, penasihat: x.peran === 'PENASIHAT' })));
  await prisma.$transaction(async (tx) => {
    await tx.rondaShift.deleteMany({ where: { jadwalId } });
    await tx.rondaRegu.deleteMany({ where: { jadwalId } });
    await isiJadwal(tx, j, acakRegu(anggota, j.jumlahRegu));
  }, { timeout: 30000 });
}

/** Boleh ubah? DRAFT: pemegang ronda.kelola. TERKUNCI: hanya superadmin. */
const bolehUbah = (j, user) => (j.status === 'DRAFT' ? user.isSuperAdmin || user.perms.has('ronda.kelola') : user.isSuperAdmin);

/**
 * Pindahkan anggota ke regu lain / ubah peran. Malam piket yang sudah lewat tidak diubah.
 * Penasihat tidak punya tugas piket.
 */
async function aturAnggota(jadwalId, anggotaId, { reguId, peran }) {
  if (!['KETUA', 'ANGGOTA', 'PENASIHAT'].includes(peran)) throw new AppError('Peran tidak valid.');
  const regu = await prisma.rondaRegu.findFirst({ where: { id: Number(reguId), jadwalId } });
  if (!regu) throw new AppError('Regu tidak ditemukan.');
  const today = hariIni();
  await prisma.$transaction(async (tx) => {
    const lama = await tx.rondaReguAnggota.findFirst({ where: { anggotaId, regu: { jadwalId } } });
    if (lama) await tx.rondaReguAnggota.delete({ where: { id: lama.id } });
    if (peran === 'KETUA') await tx.rondaReguAnggota.updateMany({ where: { reguId: regu.id, peran: 'KETUA' }, data: { peran: 'ANGGOTA' } });
    await tx.rondaReguAnggota.create({ data: { reguId: regu.id, anggotaId, peran, urutan: peran === 'KETUA' ? -1 : 99 } });
    // Malam mendatang: lepas dari semua malam (kecuali hasil tukar ke malam regu lain tetap ikut dilepas agar konsisten), lalu pasang di malam regu baru.
    await tx.rondaTugas.deleteMany({ where: { anggotaId, shift: { jadwalId, tanggal: { gte: today } } } });
    if (peran !== 'PENASIHAT') {
      const shifts = await tx.rondaShift.findMany({ where: { reguId: regu.id, tanggal: { gte: today } } });
      for (const s of shifts) await tx.rondaTugas.create({ data: { shiftId: s.id, anggotaId, asalAnggotaId: anggotaId } });
    }
  });
}

async function keluarkan(jadwalId, anggotaId) {
  const today = hariIni();
  await prisma.$transaction(async (tx) => {
    await tx.rondaReguAnggota.deleteMany({ where: { anggotaId, regu: { jadwalId } } });
    await tx.rondaTugas.deleteMany({ where: { anggotaId, shift: { jadwalId, tanggal: { gte: today } } } });
  });
}

/**
 * Nama anggota ronda yang terhubung ke rumah selalu mengikuti penghuni aktif di Data Warga
 * (cukup edit nama di Data Warga). Dijalankan sebelum data ronda ditampilkan.
 */
async function sinkronNama(db = prisma) {
  await db.$executeRaw`
    UPDATE "RondaAnggota" a SET nama = p.nama
    FROM (SELECT DISTINCT ON ("rumahId") "rumahId", nama FROM "Penghunian" WHERE selesai IS NULL ORDER BY "rumahId", mulai DESC, id DESC) p
    WHERE p."rumahId" = a."rumahId" AND a.nama IS DISTINCT FROM p.nama`;
}

/** Data lengkap jadwal untuk tampilan. */
async function detail(jadwalId) {
  await sinkronNama();
  const j = await prisma.rondaJadwal.findUnique({
    where: { id: jadwalId },
    include: {
      regu: { orderBy: { nomor: 'asc' }, include: { anggota: { orderBy: [{ urutan: 'asc' }, { id: 'asc' }], include: { anggota: { include: { rumah: true } } } }, shift: { orderBy: { tanggal: 'asc' } } } },
      shift: { orderBy: { tanggal: 'asc' }, include: { regu: true, tugas: { orderBy: { id: 'asc' }, include: { anggota: { include: { rumah: true } } } } } },
    },
  });
  if (!j) return null;
  const peranRank = { KETUA: 0, ANGGOTA: 1, PENASIHAT: 2 };
  j.regu.forEach((r) => r.anggota.sort((a, b) => peranRank[a.peran] - peranRank[b.peran] || a.urutan - b.urutan));
  return j;
}

// ── Tukar jadwal ──

/** Buat permintaan tukar. keAnggotaId kosong = siapa saja yang piket di malam tujuan. */
async function mintaTukar(peminta, { dariTugasId, keShiftId, keAnggotaId }) {
  const today = hariIni();
  const dari = await prisma.rondaTugas.findUnique({ where: { id: Number(dariTugasId) }, include: { shift: { include: { jadwal: true } } } });
  if (!dari || dari.anggotaId !== peminta.id) throw new AppError('Jadwal asal bukan milik Anda.');
  if (dari.shift.tanggal < today) throw new AppError('Jadwal yang sudah lewat tidak bisa ditukar.');
  if (dari.shift.jadwal.status !== 'TERKUNCI') throw new AppError('Jadwal belum disimpan pengurus.');
  const ke = await prisma.rondaShift.findUnique({ where: { id: Number(keShiftId) }, include: { tugas: true } });
  if (!ke || ke.jadwalId !== dari.shift.jadwalId || ke.id === dari.shiftId) throw new AppError('Malam tujuan tidak valid.');
  if (ke.tanggal < today) throw new AppError('Malam tujuan sudah lewat.');
  if (ke.tugas.some((t) => t.anggotaId === peminta.id)) throw new AppError('Anda sudah piket di malam tujuan.');
  const target = keAnggotaId ? Number(keAnggotaId) : null;
  const calon = ke.tugas.filter((t) => (target ? t.anggotaId === target : true));
  if (!calon.length) throw new AppError('Orang tujuan tidak piket di malam itu.');
  const ganda = await prisma.rondaTukar.findFirst({ where: { dariTugasId: dari.id, keShiftId: ke.id, keAnggotaId: target, status: 'MENUNGGU' } });
  if (ganda) throw new AppError('Permintaan yang sama masih menunggu jawaban.');
  const t = await prisma.rondaTukar.create({ data: { dariTugasId: dari.id, keShiftId: ke.id, keAnggotaId: target, pemintaId: peminta.id } });
  return { tukar: t, penerimaIds: calon.map((c) => c.anggotaId) };
}

/** Terima tukar: orang pertama yang menerima menang; permintaan lain yang terkait otomatis batal. */
async function terimaTukar(tukarId, penerima) {
  return prisma.$transaction(async (tx) => {
    const [t] = await tx.$queryRaw`SELECT * FROM "RondaTukar" WHERE id = ${tukarId} FOR UPDATE`;
    if (!t || t.status !== 'MENUNGGU') throw new AppError('Permintaan ini sudah tidak berlaku (mungkin sudah ditukar dengan orang lain).');
    if (t.keAnggotaId && t.keAnggotaId !== penerima.id) throw new AppError('Permintaan ini bukan untuk Anda.');
    if (t.pemintaId === penerima.id) throw new AppError('Tidak bisa menerima permintaan sendiri.');
    const dari = (await tx.$queryRaw`SELECT t.*, s.tanggal FROM "RondaTugas" t JOIN "RondaShift" s ON s.id = t."shiftId" WHERE t.id = ${t.dariTugasId} FOR UPDATE`)[0];
    const milik = (await tx.$queryRaw`SELECT t.*, s.tanggal FROM "RondaTugas" t JOIN "RondaShift" s ON s.id = t."shiftId" WHERE t."shiftId" = ${t.keShiftId} AND t."anggotaId" = ${penerima.id} FOR UPDATE`)[0];
    const batal = async (catatan) => { await tx.rondaTukar.update({ where: { id: t.id }, data: { status: 'BATAL', catatan, selesaiAt: new Date() } }); };
    if (!dari || dari.anggotaId !== t.pemintaId) { await batal('Jadwal peminta sudah berubah'); throw new AppError('Jadwal peminta sudah berubah, permintaan dibatalkan.'); }
    if (!milik) throw new AppError('Anda tidak piket di malam tujuan permintaan ini.');
    const today = hariIni();
    if (dari.tanggal < today || milik.tanggal < today) throw new AppError('Jadwal sudah lewat.');
    const bentrok = await tx.rondaTugas.findFirst({ where: { OR: [{ shiftId: dari.shiftId, anggotaId: penerima.id }, { shiftId: t.keShiftId, anggotaId: t.pemintaId }] } });
    if (bentrok) throw new AppError('Salah satu dari Anda sudah piket di malam yang sama.');
    await tx.rondaTugas.update({ where: { id: dari.id }, data: { anggotaId: penerima.id } });
    await tx.rondaTugas.update({ where: { id: milik.id }, data: { anggotaId: t.pemintaId } });
    await tx.rondaTukar.update({ where: { id: t.id }, data: { status: 'DITERIMA', diterimaOlehId: penerima.id, selesaiAt: new Date() } });
    // Permintaan lain yang memakai dua jadwal ini sudah tidak berlaku.
    await tx.rondaTukar.updateMany({
      where: { status: 'MENUNGGU', id: { not: t.id }, OR: [
        { dariTugasId: { in: [dari.id, milik.id] } },
        { keShiftId: t.keShiftId, keAnggotaId: penerima.id },
        { keShiftId: dari.shiftId, keAnggotaId: t.pemintaId },
      ] },
      data: { status: 'BATAL', catatan: 'Sudah bertukar dengan orang lain', selesaiAt: new Date() },
    });
    return t;
  });
}

async function tolakTukar(tukarId, anggota) {
  const t = await prisma.rondaTukar.findUnique({ where: { id: tukarId } });
  if (!t || t.status !== 'MENUNGGU') throw new AppError('Permintaan sudah tidak berlaku.');
  if (t.keAnggotaId !== anggota.id) throw new AppError('Hanya orang yang dituju yang bisa menolak.');
  return prisma.rondaTukar.update({ where: { id: t.id }, data: { status: 'DITOLAK', selesaiAt: new Date() } });
}

async function batalTukar(tukarId, anggota) {
  const t = await prisma.rondaTukar.findUnique({ where: { id: tukarId } });
  if (!t || t.status !== 'MENUNGGU' || t.pemintaId !== anggota.id) throw new AppError('Permintaan tidak bisa dibatalkan.');
  return prisma.rondaTukar.update({ where: { id: t.id }, data: { status: 'BATAL', catatan: 'Dibatalkan peminta', selesaiAt: new Date() } });
}

/** Data halaman pribadi anggota. */
async function halamanAnggota(anggota) {
  await sinkronNama();
  const today = hariIni();
  const tugas = await prisma.rondaTugas.findMany({
    where: { anggotaId: anggota.id, shift: { jadwal: { status: 'TERKUNCI' } } },
    include: { shift: { include: { regu: true, jadwal: true, tugas: { include: { anggota: { include: { rumah: true } } } } } } },
    orderBy: { shift: { tanggal: 'asc' } },
  });
  const mendatang = tugas.filter((t) => t.shift.tanggal >= today);
  const jadwalIds = [...new Set(tugas.map((t) => t.shift.jadwalId))];
  const shiftLain = await prisma.rondaShift.findMany({
    where: { jadwalId: { in: jadwalIds }, tanggal: { gte: today } },
    include: { regu: true, tugas: { include: { anggota: { include: { rumah: true } } } } },
    orderBy: { tanggal: 'asc' },
  });
  const myShiftIds = new Set(tugas.map((t) => t.shiftId));
  const masuk = (await prisma.rondaTukar.findMany({
    where: { status: 'MENUNGGU', pemintaId: { not: anggota.id }, OR: [{ keAnggotaId: anggota.id }, { keAnggotaId: null }], keShift: { tugas: { some: { anggotaId: anggota.id } } } },
    include: { dariTugas: { include: { shift: true } }, keShift: true },
    orderBy: { id: 'desc' },
  }));
  const keluar = await prisma.rondaTukar.findMany({
    where: { pemintaId: anggota.id }, include: { dariTugas: { include: { shift: true } }, keShift: true }, orderBy: { id: 'desc' }, take: 10,
  });
  const ids = [...new Set([...masuk.map((m) => m.pemintaId), ...keluar.flatMap((k) => [k.keAnggotaId, k.diterimaOlehId]).filter(Boolean)])];
  const nama = Object.fromEntries((await prisma.rondaAnggota.findMany({ where: { id: { in: ids } } })).map((a) => [a.id, a.nama]));
  return { mendatang, lewat: tugas.filter((t) => t.shift.tanggal < today).slice(-3), shiftLain: shiftLain.filter((s) => !myShiftIds.has(s.id)), masuk, keluar, nama };
}

module.exports = { sinkronNama, HARI, iso, tgl, hariIni, daftarTanggal, acakRegu, buatAcak, buatTetap, acakUlang, bolehUbah, aturAnggota, keluarkan, detail, mintaTukar, terimaTukar, tolakTukar, batalTukar, halamanAnggota };
