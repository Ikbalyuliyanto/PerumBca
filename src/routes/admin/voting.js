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
  const st = voting.statusTampil(v);
  const suara = new Map(v.suara.map((x) => [x.rumahId, x]));
  const namaOpsi = new Map(v.opsi.map((o) => [o.id, o.nama]));
  // Pesan WA terakhir untuk voting ini, per rumah.
  const pesan = new Map((await prisma.waPesan.findMany({ where: { jenis: 'VOTING', refKey: { startsWith: `voting:${v.id}:` } }, orderBy: { id: 'asc' }, select: { rumahId: true, status: true, error: true } })).map((x) => [x.rumahId, x]));
  const rumah = req.can('voting.kelola') && st === 'DIBUKA' ? new Map((await prisma.rumah.findMany({ where: { aktif: true } })).map((x) => [x.id, x])) : null;
  const ketSuara = (sr) => `Sudah memilih${v.rahasia ? '' : ': ' + namaOpsi.get(sr.opsiId)}${sr.dicatatOlehId ? ' (dicatat pengurus)' : ''}`;
  // Kolom status = pengiriman link ke WA; sudah memilih ditandai terpisah.
  const statusWa = (x) => {
    const p = pesan.get(x.id);
    if (p?.status === 'TERKIRIM') return { kode: 'TERKIRIM', teks: 'Terkirim', ket: 'Link sudah terkirim ke WA' };
    if (p?.status === 'GAGAL') return { kode: 'GAGAL', teks: 'Gagal', ket: `Link gagal dikirim: ${p.error || 'tidak diketahui'}` };
    if (p) return { kode: 'ANTRE', teks: 'Antre', ket: 'Link menunggu dikirim' };
    return x.ph?.noWa ? { kode: 'BELUM', teks: 'Belum dikirim', ket: 'Ada nomor WA, link belum dikirim' } : { kode: 'TANPA_WA', teks: 'Tanpa WA', ket: 'Belum ada nomor WA' };
  };
  const pemilih = await voting.pemilih();
  const ada = new Set(pemilih.map((x) => x.id));
  // Rumah yang sudah memilih tapi kini kosong tetap dihitung.
  const semua = [...pemilih, ...v.suara.filter((x) => !ada.has(x.rumahId)).map((x) => ({ id: x.rumahId, kode: x.rumah.kode, ph: null }))];
  const list = semua.map((x) => ({ id: x.id, kode: x.kode, nama: x.ph?.nama || '(kini kosong)', st: statusWa(x), memilih: suara.has(x.id) ? ketSuara(suara.get(x.id)) : null, link: rumah && !suara.has(x.id) ? voting.linkRumah(v.id, rumah.get(x.id)) : null }));
  const jumlah = {};
  for (const x of list) jumlah[x.st.kode] = (jumlah[x.st.kode] || 0) + 1;
  res.render('admin/voting-detail', { title: v.judul, v, st, hasil: await voting.hitung(v), list, jumlah, linkGrup: voting.linkGrup(v.id) });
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
