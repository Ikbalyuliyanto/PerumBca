'use strict';
// Portal warga lewat link rahasia /r/<token> (tanpa login) dan akun warga (/warga).
const express = require('express');
const { z } = require('zod');
const prisma = require('../lib/prisma');
const settings = require('../lib/settings');
const config = require('../config');
const { AppError, normWa } = require('../lib/util');
const { audit } = require('../lib/audit');
const link = require('../modules/warga/link');
const iuran = require('../modules/iuran/service');
const bayar = require('../modules/keuangan/pembayaran');
const ledger = require('../modules/keuangan/ledger');
const midtrans = require('../modules/midtrans/service');
const { upload, saveFile } = require('../middleware/upload');
const { verifyCsrf } = require('../middleware/csrf');
const { requireLogin } = require('../middleware/auth');
const { kirim } = require('./files');
const cepat = require('../modules/keuangan/bayarCepat');
const ronda = require('../modules/ronda/service');
const rlink = require('../modules/ronda/link');
const { periodeNow } = require('../lib/util');

const r = express.Router();

r.get('/r/selesai', (req, res) => res.render('warga/selesai', { title: 'Pembayaran diproses' }));

async function resolve(req, res, next) {
  const rumah = await link.resolve(req.params.token);
  if (!rumah) return res.status(404).render('errors/error', { title: 'Link tidak valid', status: 404, message: 'Link tidak valid atau sudah dicabut. Minta link baru ke pengurus.' });
  req.rumah = rumah;
  res.locals.token = req.params.token;
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  next();
}

async function ringkasanPublik() {
  if ((await settings.get('ringkasan_publik')) !== 'true') return null;
  const dana = (await ledger.saldoDana()).filter((d) => d.publik && d.aktif);
  return { dana, total: dana.reduce((s, d) => s + d.saldo, 0) };
}

r.get('/r/:token', resolve, async (req, res) => {
  const rumah = req.rumah;
  const [tg, penghuni, riwayat, pengajuan, s, publik] = await Promise.all([
    iuran.tunggakanRumah(rumah.id),
    prisma.penghunian.findFirst({ where: { rumahId: rumah.id, selesai: null }, orderBy: { mulai: 'desc' } }),
    prisma.pembayaran.findMany({ where: { rumahId: rumah.id }, orderBy: { createdAt: 'desc' }, take: 24 }),
    prisma.pengajuanPerubahan.findFirst({ where: { rumahId: rumah.id, status: 'PENDING' } }),
    settings.all(),
    ringkasanPublik(),
  ]);
  const tahunIni = Number(periodeNow().slice(0, 4));
  const tahun = Math.min(Math.max(Number(req.query.tahun) || tahunIni, 2020), tahunIni + 1);
  const [{ jenis, grid }, statusKini, keb] = await Promise.all([
    cepat.gridTahun(rumah.id, tahun),
    iuran.statusBerlaku(rumah.id, periodeNow()),
    iuran.kebijakanBerlaku(periodeNow()),
  ]);
  const wajib = keb ? iuran.komponenWajib(statusKini, keb.komponen) : [];
  // Jadwal ronda milik penghuni rumah ini (bila terdaftar sebagai anggota ronda).
  await ronda.sinkronNama();
  const anggota = await prisma.rondaAnggota.findMany({ where: { rumahId: rumah.id, aktif: true } });
  const rondaList = [];
  for (const a of anggota) {
    const tugas = await prisma.rondaTugas.findMany({
      where: { anggotaId: a.id, shift: { tanggal: { gte: ronda.hariIni() }, jadwal: { status: 'TERKUNCI' } } },
      include: { shift: { include: { regu: true } } }, orderBy: { shift: { tanggal: 'asc' } }, take: 4,
    });
    rondaList.push({ nama: a.nama, penasihat: a.penasihat, url: `/ronda/${rlink.tokenFor(a)}`, tugas });
  }
  res.render('warga/rumah', { title: `Iuran ${rumah.kode}`, rumah, tg, penghuni, riwayat, s, publik, midtransOn: config.midtransEnabled,
    tahun, tahunIni, jenis, grid, statusKini, wajib, rondaList });
});

r.post('/r/:token/transfer', resolve, upload.single('bukti'), verifyCsrf, async (req, res) => {
  const nominal = Number(String(req.body.nominal || '').replace(/\D/g, ''));
  const file = await saveFile(req.file, { rumahId: req.rumah.id });
  const p = await bayar.ajukanTransfer({ rumahId: req.rumah.id, nominal, buktiFileId: file?.id, catatan: String(req.body.catatan || '').slice(0, 300) || null, tanggal: req.body.tanggal ? new Date(req.body.tanggal) : undefined });
  await audit(req, 'UPLOAD_BUKTI_TRANSFER', 'Pembayaran', p.id, { rumah: req.rumah.kode, nominal });
  req.flash('success', `Bukti transfer terkirim (${p.nomor}). Menunggu verifikasi bendahara.`);
  res.redirect(`/r/${req.params.token}`);
});

r.post('/r/:token/midtrans', resolve, async (req, res) => {
  const nominal = req.body.nominal ? Number(String(req.body.nominal).replace(/\D/g, '')) : null;
  const out = await midtrans.buatSnap(req.rumah, nominal);
  res.json(out);
});

// Warga mengubah nama & nomor WA sendiri (langsung, tercatat di audit). Blok/nomor rumah tidak bisa diubah.
r.post('/r/:token/profil', resolve, async (req, res) => {
  const b = z.object({ nama: z.string().trim().min(2, 'Nama minimal 2 huruf').max(100), noWa: z.string().trim().max(20).optional() }).parse(req.body);
  const noWa = b.noWa ? normWa(b.noWa) : null;
  if (b.noWa && !noWa) throw new AppError('Nomor WhatsApp tidak valid. Contoh: 081234567890');
  const ph = await prisma.penghunian.findFirst({ where: { rumahId: req.rumah.id, selesai: null }, orderBy: { mulai: 'desc' } });
  if (!ph) throw new AppError('Data penghuni belum ada. Hubungi pengurus.');
  await prisma.penghunian.update({ where: { id: ph.id }, data: { nama: b.nama, noWa } });
  await prisma.user.updateMany({ where: { username: req.rumah.kode.toLowerCase() }, data: { nama: b.nama, noWa } });
  await audit(req, 'WARGA_UBAH_PROFIL', 'Penghunian', ph.id, { rumah: req.rumah.kode, lama: { nama: ph.nama, noWa: ph.noWa }, baru: { nama: b.nama, noWa } });
  req.flash('success', 'Data Anda disimpan.');
  res.redirect(`/r/${req.params.token}`);
});

r.post('/r/:token/pengajuan', resolve, async (req, res) => {
  const body = z.object({ nama: z.string().trim().max(100).optional(), noWa: z.string().trim().max(20).optional(), alasan: z.string().trim().max(300).optional() }).parse(req.body);
  const noWa = body.noWa ? normWa(body.noWa) : null;
  if (body.noWa && !noWa) throw new AppError('Nomor WhatsApp tidak valid.');
  if (!body.nama && !noWa) throw new AppError('Isi nama atau nomor WhatsApp baru.');
  const ada = await prisma.pengajuanPerubahan.findFirst({ where: { rumahId: req.rumah.id, status: 'PENDING' } });
  if (ada) throw new AppError('Masih ada pengajuan yang menunggu keputusan pengurus.');
  const p = await prisma.pengajuanPerubahan.create({ data: { rumahId: req.rumah.id, namaBaru: body.nama || null, noWaBaru: noWa, alasan: body.alasan || null } });
  await audit(req, 'PENGAJUAN_PERUBAHAN', 'PengajuanPerubahan', p.id, { rumah: req.rumah.kode });
  req.flash('success', 'Pengajuan terkirim. Menunggu persetujuan pengurus.');
  res.redirect(`/r/${req.params.token}`);
});

r.get('/r/:token/kuitansi/:id', resolve, async (req, res) => {
  const p = await prisma.pembayaran.findFirst({ where: { id: Number(req.params.id) || 0, rumahId: req.rumah.id }, include: { rumah: true, alokasi: { include: { tagihanItem: { include: { tagihan: true } } } } } });
  if (!p || p.status !== 'DIPOSTING') throw new AppError('Kuitansi tidak ditemukan.', 404);
  res.render('kuitansi', { title: `Kuitansi ${p.nomor}`, p, s: await settings.all() });
});

r.get('/r/:token/file/:id', resolve, async (req, res) => {
  const f = await prisma.fileUpload.findFirst({ where: { id: Number(req.params.id) || 0, rumahId: req.rumah.id } });
  if (!f) throw new AppError('File tidak ditemukan.', 404);
  await kirim(res, f);
});

// Akun warga (opsional): daftar rumah yang terhubung ke akun.
r.get('/warga', requireLogin, async (req, res) => {
  const rumah = await prisma.rumah.findMany({ where: { id: { in: req.user.rumahIds } } });
  if (rumah.length === 1) return res.redirect(`/r/${link.tokenFor(rumah[0])}`);
  res.render('warga/akun', { title: 'Rumah saya', rumah: rumah.map((x) => ({ ...x, token: link.tokenFor(x) })) });
});

// Link warga memakai no-referrer: kembalikan pesan error ke halaman link itu sendiri.
r.use('/r/:token', (err, req, res, next) => {
  if (err.expose && (err.status || 400) < 500 && req.method === 'POST' && req.session) {
    req.flash('danger', err.name === 'ZodError' ? err.issues.map((i) => i.message).join('; ') : err.message);
    return res.redirect(`/r/${req.params.token}`);
  }
  if (err.name === 'ZodError' && req.method === 'POST') { req.flash('danger', err.issues.map((i) => i.message).join('; ')); return res.redirect(`/r/${req.params.token}`); }
  next(err);
});

module.exports = r;
