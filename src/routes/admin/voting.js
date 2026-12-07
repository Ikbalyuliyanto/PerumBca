'use strict';
// Voting warga: buat, pantau, catatkan suara, tutup.
const express = require('express');
const { z } = require('zod');
const prisma = require('../../lib/prisma');
const { AppError } = require('../../lib/util');
const { audit } = require('../../lib/audit');
const { requirePerm } = require('../../middleware/auth');
const voting = require('../../modules/voting/service');

const pesanKirim = (h) => `Link memilih diantrekan ke WA ${h.antre} rumah.${h.tanpaWa ? ` ${h.tanpaWa} rumah belum punya nomor WA, bagikan link grupnya.` : ''}${!h.antre && h.belum > h.tanpaWa ? ' Yang lain sudah dikirimi hari ini.' : ''}`;

const r = express.Router();
const lihat = requirePerm('voting.lihat'), kelola = requirePerm('voting.kelola');
const id = (req) => Number(req.params.id) || 0;

r.get('/voting', lihat, async (req, res) => {
  const [list, pemilih] = await Promise.all([
    prisma.voting.findMany({ orderBy: { id: 'desc' }, take: 100, include: { opsi: { orderBy: { urutan: 'asc' } } } }),
    voting.pemilih(),
  ]);
  const baris = [];
  for (const v of list) baris.push({ ...v, st: voting.statusTampil(v), hasil: await voting.hitung(v) });
  res.render('admin/voting', { title: 'Voting', list: baris, pemilih: pemilih.length });
});

r.post('/voting', kelola, async (req, res) => {
  const b = z.object({
    judul: z.string().trim().min(3, 'Judul minimal 3 huruf').max(150),
    keterangan: z.string().trim().max(1000).optional(),
    tanggal: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal tidak valid'),
    jam: z.string().regex(/^\d{2}:\d{2}$/, 'Jam tidak valid'),
  }).parse(req.body);
  const selesai = new Date(`${b.tanggal}T${b.jam}:00+07:00`);
  const v = await voting.buat({ judul: b.judul, keterangan: b.keterangan, selesai, wajib: req.body.wajib === 'on', rahasia: req.body.rahasia === 'on', opsi: [].concat(req.body.opsi || []), userId: req.user.id });
  await audit(req, 'VOTING_BUAT', 'Voting', v.id, { judul: v.judul, selesai });
  const h = req.body.kirimWa === 'on' ? await voting.kirimLink(v.id) : null;
  if (h) await audit(req, 'VOTING_KIRIM_LINK', 'Voting', v.id, h);
  req.flash('success', `Voting dibuka.${h ? ' ' + pesanKirim(h) : ''}`);
  res.redirect(`/admin/voting/${v.id}`);
});

r.get('/voting/:id', lihat, async (req, res) => {
  const v = await prisma.voting.findUnique({ where: { id: id(req) }, include: { opsi: { orderBy: { urutan: 'asc' } }, suara: { include: { rumah: { select: { kode: true } } } } } });
  if (!v) throw new AppError('Voting tidak ditemukan.', 404);
  const pemilih = await voting.pemilih();
  const suara = new Map(v.suara.map((s) => [s.rumahId, s]));
  const namaOpsi = new Map(v.opsi.map((o) => [o.id, o.nama]));
  const baris = (kode, nama, s) => ({ kode, nama, pengurus: Boolean(s.dicatatOlehId), pilihan: v.rahasia ? null : namaOpsi.get(s.opsiId) });
  const sudah = pemilih.filter((x) => suara.has(x.id)).map((x) => baris(x.kode, x.ph.nama, suara.get(x.id)));
  // Rumah yang sudah memilih tapi kini kosong tetap dihitung.
  const ada = new Set(pemilih.map((x) => x.id));
  for (const s of v.suara) if (!ada.has(s.rumahId)) sudah.push(baris(s.rumah.kode, '(kini kosong)', s));
  const kelolaBisa = req.can('voting.kelola') && voting.statusTampil(v) === 'DIBUKA';
  const rumah = kelolaBisa ? new Map((await prisma.rumah.findMany({ where: { aktif: true } })).map((x) => [x.id, x])) : null;
  res.render('admin/voting-detail', { linkGrup: voting.linkGrup(v.id), title: v.judul, v, st: voting.statusTampil(v), hasil: await voting.hitung(v), sudah, belum: pemilih.filter((x) => !suara.has(x.id)).map((x) => ({ ...x, link: rumah ? voting.linkRumah(v.id, rumah.get(x.id)) : null })) });
});

r.post('/voting/:id/catat', kelola, async (req, res) => {
  const rumahId = Number(req.body.rumahId) || 0;
  await voting.pilih(id(req), rumahId, Number(req.body.opsiId) || 0, { pengurusId: req.user.id });
  await audit(req, 'VOTING_CATAT', 'Voting', id(req), { rumahId }); // pilihannya sengaja tidak dicatat
  req.flash('success', 'Suara dicatat.');
  res.redirect(`/admin/voting/${id(req)}`);
});

r.post('/voting/:id/ingatkan', kelola, async (req, res) => {
  const h = await voting.kirimLink(id(req));
  await audit(req, 'VOTING_KIRIM_LINK', 'Voting', id(req), h);
  req.flash(h.antre ? 'success' : 'info', pesanKirim(h));
  res.redirect(`/admin/voting/${id(req)}`);
});

for (const [aksi, status, pesan] of [['tutup', 'DITUTUP', 'Voting ditutup. Hasilnya sekarang terlihat oleh warga.'], ['batal', 'DIBATALKAN', 'Voting dibatalkan.']]) {
  r.post(`/voting/:id/${aksi}`, kelola, async (req, res) => {
    await voting.ubahStatus(id(req), status);
    await audit(req, `VOTING_${aksi.toUpperCase()}`, 'Voting', id(req));
    req.flash('success', pesan);
    res.redirect(`/admin/voting/${id(req)}`);
  });
}

r.post('/voting/:id/hapus', kelola, async (req, res) => {
  const v = await voting.hapus(id(req));
  await audit(req, 'VOTING_HAPUS', 'Voting', v.id, { judul: v.judul });
  req.flash('success', 'Voting dihapus.');
  res.redirect('/admin/voting');
});

module.exports = r;
