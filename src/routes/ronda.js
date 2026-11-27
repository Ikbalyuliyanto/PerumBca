'use strict';
// Halaman pribadi anggota ronda lewat link /ronda/<token> (tanpa login): lihat jadwal & tukar jadwal.
const express = require('express');
const prisma = require('../lib/prisma');
const settings = require('../lib/settings');
const { AppError } = require('../lib/util');
const ronda = require('../modules/ronda/service');
const rlink = require('../modules/ronda/link');
const wa = require('../modules/wa/service');
const { noWaAnggota } = require('./admin/ronda');

const r = express.Router();
const fmt = (d) => d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

async function resolve(req, res, next) {
  const a = await rlink.resolve(req.params.token);
  if (!a) return res.status(404).render('errors/error', { title: 'Link tidak valid', status: 404, message: 'Link ronda tidak valid atau sudah dicabut. Minta link baru ke pengurus.' });
  req.anggota = a;
  res.locals.token = req.params.token;
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  next();
}

async function kirimWa(anggota, isi, refKey) {
  const no = await noWaAnggota(anggota);
  if (!no) return false;
  const ok = await wa.enqueue({ tujuan: no, jenis: 'RONDA', isi, refKey });
  wa.prosesAntrean(20).catch(() => {});
  return Boolean(ok);
}

r.get('/ronda/:token', resolve, async (req, res) => {
  const data = await ronda.halamanAnggota(req.anggota);
  res.render('ronda/saya', { title: 'Jadwal Ronda Saya', a: req.anggota, ...data, fmt, s: await settings.all() });
});

r.post('/ronda/:token/tukar', resolve, async (req, res) => {
  const a = req.anggota;
  const { tukar, penerimaIds } = await ronda.mintaTukar(a, req.body);
  const full = await prisma.rondaTukar.findUnique({ where: { id: tukar.id }, include: { dariTugas: { include: { shift: true } }, keShift: true } });
  const penerima = await prisma.rondaAnggota.findMany({ where: { id: { in: penerimaIds }, aktif: true } });
  let terkirim = 0;
  for (const p of penerima) {
    const isi = `Halo ${p.nama}, ${a.nama} ingin TUKAR JADWAL RONDA:\n`
      + `• ${a.nama} piket: ${fmt(full.dariTugas.shift.tanggal)}\n• Anda piket: ${fmt(full.keShift.tanggal)}\n`
      + (penerima.length > 1 ? `\nPermintaan ini dikirim ke ${penerima.length} orang; yang pertama menerima yang bertukar.\n` : '')
      + `\nTerima / tolak di: ${rlink.urlFor(p)}`;
    if (await kirimWa(p, isi, `tukar:${tukar.id}:${p.id}`)) terkirim++;
  }
  req.flash('success', `Permintaan tukar dikirim ke ${penerima.length} orang${terkirim < penerima.length ? ` (${penerima.length - terkirim} belum punya nomor WA — kabari langsung)` : ''}.`);
  res.redirect(`/ronda/${req.params.token}`);
});

r.post('/ronda/:token/tukar/:id/terima', resolve, async (req, res) => {
  const t = await ronda.terimaTukar(Number(req.params.id), req.anggota);
  const full = await prisma.rondaTukar.findUnique({ where: { id: t.id }, include: { dariTugas: { include: { shift: true } }, keShift: true } });
  const peminta = await prisma.rondaAnggota.findUnique({ where: { id: t.pemintaId } });
  if (peminta) {
    await kirimWa(peminta, `Tukar jadwal ronda DITERIMA oleh ${req.anggota.nama}.\nJadwal baru Anda: ${fmt(full.keShift.tanggal)} (menggantikan ${fmt(full.dariTugas.shift.tanggal)}).\n${rlink.urlFor(peminta)}`, `tukar-ok:${t.id}`);
  }
  req.flash('success', `Berhasil bertukar. Anda sekarang piket ${fmt(full.dariTugas.shift.tanggal)}.`);
  res.redirect(`/ronda/${req.params.token}`);
});

r.post('/ronda/:token/tukar/:id/tolak', resolve, async (req, res) => {
  const t = await ronda.tolakTukar(Number(req.params.id), req.anggota);
  const peminta = await prisma.rondaAnggota.findUnique({ where: { id: t.pemintaId } });
  if (peminta) await kirimWa(peminta, `${req.anggota.nama} menolak permintaan tukar jadwal ronda Anda.\n${rlink.urlFor(peminta)}`, `tukar-tolak:${t.id}`);
  req.flash('info', 'Permintaan ditolak.');
  res.redirect(`/ronda/${req.params.token}`);
});

r.post('/ronda/:token/tukar/:id/batal', resolve, async (req, res) => {
  await ronda.batalTukar(Number(req.params.id), req.anggota);
  req.flash('info', 'Permintaan dibatalkan.');
  res.redirect(`/ronda/${req.params.token}`);
});

r.use('/ronda/:token', (err, req, res, next) => {
  if (err instanceof AppError && err.status < 500 && req.method === 'POST') {
    req.flash('danger', err.message);
    return res.redirect(`/ronda/${req.params.token}`);
  }
  next(err);
});

module.exports = r;
