'use strict';
// Jadwal ronda (admin): anggota, buat jadwal acak, edit draft, simpan (kunci), kirim WA.
const express = require('express');
const { z } = require('zod');
const prisma = require('../../lib/prisma');
const { AppError, normWa } = require('../../lib/util');
const { audit } = require('../../lib/audit');
const { requirePerm, requireSuperAdmin } = require('../../middleware/auth');
const ronda = require('../../modules/ronda/service');
const rlink = require('../../modules/ronda/link');
const wa = require('../../modules/wa/service');

const r = express.Router();
const id = (v) => Number(v) || 0;

async function jadwalOr404(req) {
  const j = await prisma.rondaJadwal.findUnique({ where: { id: id(req.params.id) } });
  if (!j) throw new AppError('Jadwal tidak ditemukan', 404);
  return j;
}
function cekUbah(j, req) {
  if (!ronda.bolehUbah(j, req.user)) throw new AppError(j.status === 'DRAFT' ? 'Tidak punya izin.' : 'Jadwal sudah disimpan. Hanya Super Admin yang bisa mengubah.', 403);
}

/** Nomor WA anggota: miliknya sendiri, atau penghuni rumah yang terhubung. */
async function noWaAnggota(a) {
  if (a.noWa) return a.noWa;
  if (!a.rumahId) return null;
  const ph = await prisma.penghunian.findFirst({ where: { rumahId: a.rumahId, selesai: null }, orderBy: { mulai: 'desc' } });
  return ph?.noWa || null;
}

// ── Daftar jadwal ──
r.get('/ronda', requirePerm('ronda.lihat', 'ronda.kelola'), async (req, res) => {
  await ronda.sinkronNama();
  const [list, nAnggota, menunggu] = await Promise.all([
    prisma.rondaJadwal.findMany({ orderBy: { mulai: 'desc' }, include: { _count: { select: { shift: true, regu: true } } } }),
    prisma.rondaAnggota.count({ where: { aktif: true } }),
    prisma.rondaTukar.count({ where: { status: 'MENUNGGU' } }),
  ]);
  res.render('admin/ronda-list', { title: 'Jadwal Ronda', list, nAnggota, menunggu, HARI: ronda.HARI });
});

// ── Anggota ronda ──
r.get('/ronda/anggota', requirePerm('ronda.lihat', 'ronda.kelola'), async (req, res) => {
  await ronda.sinkronNama();
  const [list, rumah] = await Promise.all([
    prisma.rondaAnggota.findMany({ orderBy: [{ aktif: 'desc' }, { nama: 'asc' }], include: { rumah: true } }),
    prisma.rumah.findMany({ where: { aktif: true }, select: { id: true, kode: true, penghunian: { where: { selesai: null }, take: 1, select: { nama: true } } }, orderBy: [{ blokId: 'asc' }, { nomor: 'asc' }] }),
  ]);
  res.render('admin/ronda-anggota', { title: 'Anggota Ronda', list: list.map((a) => ({ ...a, url: rlink.urlFor(a) })), rumah: rumah.map((x) => ({ id: x.id, kode: x.kode, nama: x.penghunian[0]?.nama || null })) });
});

const anggotaSchema = z.object({ nama: z.string().trim().max(100).optional(), rumahId: z.string().optional(), noWa: z.string().max(20).optional(), penasihat: z.string().optional(), aktif: z.string().optional() });
async function dataAnggota(b) {
  const rumahId = id(b.rumahId) || null;
  let nama = b.nama || '';
  if (rumahId) {
    const ph = await prisma.penghunian.findFirst({ where: { rumahId, selesai: null }, orderBy: { mulai: 'desc' } });
    if (ph) nama = ph.nama;
  }
  if (!nama) throw new AppError('Pilih rumah yang ada penghuninya, atau isi nama.');
  return { nama, rumahId, noWa: normWa(b.noWa || '') || null, penasihat: b.penasihat === '1' };
}

r.post('/ronda/anggota', requirePerm('ronda.kelola'), async (req, res) => {
  const a = await prisma.rondaAnggota.create({ data: await dataAnggota(anggotaSchema.parse(req.body)) });
  await audit(req, 'RONDA_ANGGOTA_BARU', 'RondaAnggota', a.id, { nama: a.nama });
  req.flash('success', `${a.nama} ditambahkan.`);
  res.redirect('/admin/ronda/anggota');
});

r.post('/ronda/anggota/:id', requirePerm('ronda.kelola'), async (req, res) => {
  const b = anggotaSchema.parse(req.body);
  const a = await prisma.rondaAnggota.update({ where: { id: id(req.params.id) }, data: { ...(await dataAnggota(b)), aktif: b.aktif === '1' } });
  await audit(req, 'RONDA_ANGGOTA_UBAH', 'RondaAnggota', a.id, { ...b });
  req.flash('success', `${a.nama} disimpan.`);
  res.redirect('/admin/ronda/anggota');
});

r.post('/ronda/anggota/:id/cabut-link', requirePerm('ronda.kelola'), async (req, res) => {
  const a = await prisma.rondaAnggota.update({ where: { id: id(req.params.id) }, data: { tokenVersi: { increment: 1 } } });
  await audit(req, 'RONDA_LINK_CABUT', 'RondaAnggota', a.id, {});
  req.flash('success', `Link lama ${a.nama} dicabut. Kirim link baru.`);
  res.redirect('/admin/ronda/anggota');
});

// ── Buat jadwal acak ──
r.get('/ronda/baru', requirePerm('ronda.kelola'), async (req, res) => {
  await ronda.sinkronNama();
  const anggota = await prisma.rondaAnggota.findMany({ where: { aktif: true }, orderBy: [{ penasihat: 'asc' }, { nama: 'asc' }], include: { rumah: true } });
  const last = await prisma.rondaJadwal.findFirst({ orderBy: { selesai: 'desc' } });
  let mulai = '';
  if (last) { const d = new Date(last.selesai); d.setUTCDate(d.getUTCDate() + 1); mulai = ronda.iso(d); }
  res.render('admin/ronda-baru', { title: 'Buat Jadwal Ronda', anggota, mulai, HARI: ronda.HARI, jumlahReguLalu: last?.jumlahRegu || 4 });
});

r.post('/ronda/baru', requirePerm('ronda.kelola'), async (req, res) => {
  const b = z.object({ nama: z.string().max(100).optional(), mulai: z.string(), selesai: z.string(), hari: z.string(), jumlahRegu: z.string() }).parse(req.body);
  const ids = [].concat(req.body.anggota || []).map(Number).filter(Boolean);
  const j = await ronda.buatAcak(b, ids, req.user.id);
  await audit(req, 'RONDA_BUAT', 'RondaJadwal', j.id, { ...b, anggota: ids.length });
  req.flash('success', 'Jadwal diacak. Periksa, acak ulang bila perlu, lalu klik Simpan jadwal.');
  res.redirect(`/admin/ronda/${j.id}`);
});

// ── Detail jadwal ──
r.get('/ronda/:id', requirePerm('ronda.lihat', 'ronda.kelola'), async (req, res) => {
  const j = await ronda.detail(id(req.params.id));
  if (!j) throw new AppError('Jadwal tidak ditemukan', 404);
  const tukar = await prisma.rondaTukar.findMany({
    where: { keShift: { jadwalId: j.id } }, orderBy: { id: 'desc' }, take: 50,
    include: { dariTugas: { include: { shift: true } }, keShift: true },
  });
  const semua = await prisma.rondaAnggota.findMany({ where: { aktif: true }, orderBy: { nama: 'asc' } });
  const nama = Object.fromEntries(semua.map((a) => [a.id, a.nama]));
  const ikut = new Set(j.regu.flatMap((rg) => rg.anggota.map((x) => x.anggotaId)));
  for (const t of tukar) for (const k of [t.pemintaId, t.keAnggotaId, t.diterimaOlehId]) if (k && !nama[k]) nama[k] = (await prisma.rondaAnggota.findUnique({ where: { id: k } }))?.nama || `#${k}`;
  res.render('admin/ronda-detail', { title: j.nama, j, tukar, nama, belumIkut: semua.filter((a) => !ikut.has(a.id)), bisaUbah: ronda.bolehUbah(j, req.user), HARI: ronda.HARI, today: ronda.hariIni() });
});

r.post('/ronda/:id/acak', requirePerm('ronda.kelola'), async (req, res) => {
  const j = await jadwalOr404(req);
  cekUbah(j, req);
  await ronda.acakUlang(j.id);
  await audit(req, 'RONDA_ACAK_ULANG', 'RondaJadwal', j.id, {});
  req.flash('success', 'Diacak ulang.');
  res.redirect(`/admin/ronda/${j.id}`);
});

r.post('/ronda/:id/atur', requirePerm('ronda.kelola'), async (req, res) => {
  const j = await jadwalOr404(req);
  cekUbah(j, req);
  const b = z.object({ anggotaId: z.string(), reguId: z.string(), peran: z.string() }).parse(req.body);
  if (b.reguId === 'keluar') await ronda.keluarkan(j.id, id(b.anggotaId));
  else await ronda.aturAnggota(j.id, id(b.anggotaId), { reguId: b.reguId, peran: b.peran });
  await audit(req, 'RONDA_ATUR', 'RondaJadwal', j.id, b);
  req.flash('success', j.status === 'DRAFT' ? 'Disimpan.' : 'Disimpan. Malam yang sudah lewat tidak berubah.');
  res.redirect(`/admin/ronda/${j.id}`);
});

r.post('/ronda/:id/kunci', requirePerm('ronda.kelola'), async (req, res) => {
  const j = await jadwalOr404(req);
  if (j.status !== 'DRAFT') throw new AppError('Jadwal sudah disimpan.');
  await prisma.rondaJadwal.update({ where: { id: j.id }, data: { status: 'TERKUNCI', terkunciAt: new Date() } });
  await audit(req, 'RONDA_KUNCI', 'RondaJadwal', j.id, {});
  req.flash('success', 'Jadwal disimpan. Sekarang anggota bisa tukar jadwal; perubahan lain hanya oleh Super Admin.');
  res.redirect(`/admin/ronda/${j.id}`);
});

r.post('/ronda/:id/buka', requireSuperAdmin, async (req, res) => {
  const j = await jadwalOr404(req);
  await prisma.rondaJadwal.update({ where: { id: j.id }, data: { status: 'DRAFT', terkunciAt: null } });
  await prisma.rondaTukar.updateMany({ where: { keShift: { jadwalId: j.id }, status: 'MENUNGGU' }, data: { status: 'BATAL', catatan: 'Jadwal dibuka untuk diedit', selesaiAt: new Date() } });
  await audit(req, 'RONDA_BUKA', 'RondaJadwal', j.id, {});
  req.flash('success', 'Jadwal dikembalikan ke draft.');
  res.redirect(`/admin/ronda/${j.id}`);
});

r.post('/ronda/:id/hapus', requirePerm('ronda.kelola'), async (req, res) => {
  const j = await jadwalOr404(req);
  cekUbah(j, req);
  // Hanya draft yang belum terpakai yang boleh dihapus permanen; selebihnya disimpan sebagai riwayat.
  const hariIni = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }));
  const terpakai = j.status !== 'DRAFT'
    || (await prisma.rondaShift.count({ where: { jadwalId: j.id, tanggal: { lt: hariIni } } }))
    || (await prisma.rondaTukar.count({ where: { keShift: { jadwalId: j.id } } }));
  if (terpakai) throw new AppError('Jadwal ini sudah dipakai, jadi tidak bisa dihapus dan tetap disimpan sebagai riwayat.');
  await prisma.rondaJadwal.delete({ where: { id: j.id } });
  await audit(req, 'RONDA_HAPUS', 'RondaJadwal', j.id, { nama: j.nama });
  req.flash('success', 'Jadwal dihapus.');
  res.redirect('/admin/ronda');
});

// Kirim jadwal + link pribadi ke WA semua anggota jadwal ini.
r.post('/ronda/:id/kirim-wa', requirePerm('ronda.kelola'), async (req, res) => {
  const j = await ronda.detail(id(req.params.id));
  if (!j || j.status !== 'TERKUNCI') throw new AppError('Simpan jadwal dulu sebelum dikirim.');
  const fmt = (d) => d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  let antre = 0, tanpa = 0;
  const kunci = Date.now().toString(36);
  for (const rg of j.regu) {
    for (const x of rg.anggota) {
      const no = await noWaAnggota(x.anggota);
      if (!no) { tanpa++; continue; }
      const malam = j.shift.filter((s) => s.tugas.some((t) => t.anggotaId === x.anggotaId)).map((s) => fmt(s.tanggal));
      const isi = `Assalamualaikum ${x.anggota.nama},\n\nJadwal ronda ${j.nama}: Regu ${rg.nomor}${x.peran === 'KETUA' ? ' (Ketua Regu)' : x.peran === 'PENASIHAT' ? ' (Penasihat)' : ''}.\n`
        + (malam.length ? `Malam piket: ${malam.join(', ')}.\n` : '')
        + `\nLihat jadwal & tukar jadwal: ${rlink.urlFor(x.anggota)}\n(Link pribadi, jangan dibagikan.)`;
      if (await wa.enqueue({ tujuan: no, jenis: 'RONDA', isi, refKey: `ronda:${j.id}:${x.anggotaId}:${kunci}` })) antre++;
    }
  }
  wa.prosesAntrean(50).catch(() => {});
  await audit(req, 'RONDA_KIRIM_WA', 'RondaJadwal', j.id, { antre, tanpa });
  req.flash(antre ? 'success' : 'info', `${antre} pesan jadwal diantrekan${tanpa ? `, ${tanpa} anggota tanpa nomor WA` : ''}.`);
  res.redirect(`/admin/ronda/${j.id}`);
});

module.exports = r;
module.exports.noWaAnggota = noWaAnggota;
