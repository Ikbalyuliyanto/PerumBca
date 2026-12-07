'use strict';
// Pindah server: ekspor & impor semua data (khusus Super Admin).
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { AppError } = require('../../lib/util');
const { sinkronIzin } = require('../../lib/izin');
const { audit } = require('../../lib/audit');
const { requireSuperAdmin } = require('../../middleware/auth');
const { verifyCsrf } = require('../../middleware/csrf');
const pindah = require('../../modules/pindah/service');

const r = express.Router();
const sandi = (v) => { const p = z.string().min(8).max(200).safeParse(v); if (!p.success) throw new AppError('Password file minimal 8 karakter.'); return p.data; };
const hapus = (f) => fs.promises.rm(f, { force: true }).catch(() => {});
const unggah = multer({
  storage: multer.diskStorage({ destination: (q, f, cb) => cb(null, path.dirname(pindah.fileKerja(''))), filename: (q, f, cb) => cb(null, path.basename(pindah.fileKerja('.unggah'))) }),
  limits: { fileSize: 2 * 1024 ** 3, files: 1 },
});

r.get('/pindah-data', requireSuperAdmin, (req, res) => res.render('admin/pindah-data', { title: 'Ekspor & Impor Data' }));

r.post('/pindah-data/ekspor', requireSuperAdmin, async (req, res) => {
  const p = sandi(req.body.sandi);
  if (p !== req.body.ulang) throw new AppError('Ulangi password tidak sama.');
  const { file, ringkasan } = await pindah.eksporZip(p);
  try {
    await audit(req, 'DATA_EKSPOR', 'Sistem', null, ringkasan);
  } catch (e) { await hapus(file); throw e; }
  const tgl = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' }).slice(0, 16).replace(/[-:]/g, '').replace(' ', '-');
  res.set('Cache-Control', 'no-store');
  res.download(file, `data-iuran-${tgl}.zip`, { dotfiles: 'allow' }, (e) => { hapus(file); if (e && !res.headersSent) res.status(500).end(); });
});

r.post('/pindah-data/impor', requireSuperAdmin, unggah.single('file'), (req, res, next) => verifyCsrf(req, res, (e) => { if (e && req.file) hapus(req.file.path); next(e); }), async (req, res) => {
  let hasil;
  try {
    if (!req.file) throw new AppError('Pilih file ekspor dulu.');
    if (String(req.body.yakin || '').trim().toUpperCase() !== 'GANTI') throw new AppError('Ketik GANTI untuk melanjutkan.');
    hasil = await pindah.impor(req.file.path, sandi(req.body.sandi));
    await sinkronIzin(); // file dari versi lama bisa belum punya izin menu terbaru
  } finally { if (req.file) await hapus(req.file.path); }
  console.log(`[pindah] impor selesai: ${hasil.tabel.Rumah || 0} rumah, ${hasil.file} file`);
  // Akun ikut berganti, jadi semua sesi (termasuk yang ini) diakhiri.
  req.session.destroy(() => { res.clearCookie('bca.sid'); res.redirect('/login?impor=1'); });
});

module.exports = r;
