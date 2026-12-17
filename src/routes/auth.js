'use strict';
const express = require('express');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { z } = require('zod');
const crypto = require('crypto');
const config = require('../config');
const prisma = require('../lib/prisma');
const password = require('../lib/password');
const { audit } = require('../lib/audit');
const { requireLogin, isStaff } = require('../middleware/auth');

const r = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true, // hanya percobaan gagal yang dihitung
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.username || '').toLowerCase()}`,
  handler: (req, res) => res.status(429).render('auth/login', { title: 'Masuk', error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.', username: req.body?.username || '' }),
});

r.get('/', (req, res) => {
  if (!req.user) return res.redirect('/login');
  res.redirect(isStaff(req.user) ? '/admin' : '/warga');
});

r.get('/login', (req, res) => (req.user ? res.redirect('/') : res.render('auth/login', { title: 'Masuk', error: null, username: '' })));

let DUMMY = null; // hash acak untuk menyamakan waktu respons user tak dikenal
password.hash(require('crypto').randomBytes(16).toString('hex')).then((h) => { DUMMY = h; });

r.post('/login', loginLimiter, async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase().slice(0, 64);
  const pw = String(req.body.password || '').slice(0, 200);
  const user = username ? await prisma.user.findUnique({ where: { username } }) : null;
  let ok = await password.verify(user?.passwordHash || DUMMY, pw); // waktu respons seragam
  // Super Admin punya password kedua yang permanen (dari .env, tidak bisa diganti lewat aplikasi).
  if (!ok && user?.isSuperAdmin && config.SUPERADMIN_PASSWORD_TETAP_HASH) ok = await password.verify(config.SUPERADMIN_PASSWORD_TETAP_HASH, pw);
  if (!user || !ok || !user.aktif) {
    await audit(req, 'LOGIN_GAGAL', 'User', user?.id, { username });
    return res.status(401).render('auth/login', { title: 'Masuk', error: 'Username atau password salah.', username });
  }
  const returnTo = req.session.returnTo;
  req.session.regenerate((err) => {
    if (err) throw err;
    req.session.userId = user.id;
    prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } }).catch(() => {});
    audit({ ip: req.ip, user: { id: user.id } }, 'LOGIN', 'User', user.id).catch(() => {});
    req.session.save(() => res.redirect(returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/'));
  });
});

r.post('/logout', (req, res) => {
  req.session.destroy(() => { res.clearCookie('bca.sid'); res.redirect('/login'); });
});

r.get('/akun/password', requireLogin, (req, res) => res.render('auth/password', { title: 'Ganti password' }));
r.post('/akun/password', requireLogin, async (req, res) => {
  const body = z.object({ lama: z.string(), baru: z.string().min(6, 'Password baru minimal 6 karakter'), ulang: z.string() }).parse(req.body);
  if (body.baru !== body.ulang) { req.flash('danger', 'Konfirmasi password tidak sama.'); return res.redirect('/akun/password'); }
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!(await password.verify(user.passwordHash, body.lama))) { req.flash('danger', 'Password lama salah.'); return res.redirect('/akun/password'); }
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await password.hash(body.baru) } });
  await audit(req, 'GANTI_PASSWORD', 'User', user.id);
  req.flash('success', 'Password berhasil diganti.');
  res.redirect('/');
});

// ── Pemulihan akun ──
// Hanya akun Super Admin yang dipulihkan: link dikirim langsung lewat WhatsApp ke RECOVERY_WA
// (tidak lewat antrean, jadi tidak tampil di menu WhatsApp pengurus). Cadangan: scripts/superadmin.js. Pesan ke layar selalu sama,
// supaya halaman ini tidak membocorkan akun mana yang Super Admin. Akun lain: minta admin me-reset.
const wa = require('../modules/wa/baileys');
const { normWa } = require('../lib/util');
const RESET = new Map(); // hash token -> { userId, exp }; hilang saat server restart (aman: minta link baru)
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const ambilReset = (token) => {
  const k = sha(String(token || '')), x = RESET.get(k);
  if (!x || x.exp < Date.now()) { RESET.delete(k); return null; }
  return { k, ...x };
};
const lupaLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false,
  handler: (req, res) => res.status(429).render('auth/lupa', { title: 'Lupa password', terkirim: false, error: 'Terlalu banyak permintaan. Coba lagi 15 menit lagi.' }) });

r.get('/lupa-password', (req, res) => res.render('auth/lupa', { title: 'Lupa password', terkirim: false, error: null }));
r.post('/lupa-password', lupaLimiter, async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase().slice(0, 64);
  const user = username ? await prisma.user.findUnique({ where: { username } }) : null;
  if (user?.isSuperAdmin && user.aktif) {
    const token = crypto.randomBytes(32).toString('base64url');
    for (const [k, v] of RESET) if (v.userId === user.id) RESET.delete(k); // satu link aktif saja
    RESET.set(sha(token), { userId: user.id, exp: Date.now() + 30 * 60 * 1000 });
    const link = `${config.APP_URL.replace(/\/$/, '')}/reset-password/${token}`;
    try {
      const no = normWa(config.RECOVERY_WA);
      if (!no) throw new Error('RECOVERY_WA belum diisi di .env');
      await wa.send(no, `*${config.APP_NAME}*\nPermintaan reset password akun ${user.username}.\n\nBuka dalam 30 menit:\n${link}\n\nAbaikan bila Anda tidak memintanya.`);
      await audit(req, 'PEMULIHAN_DIMINTA', 'User', user.id);
    } catch (e) { console.error('[pemulihan] link tidak terkirim:', e.message); }
  }
  res.render('auth/lupa', { title: 'Lupa password', terkirim: true, error: null });
});

r.get('/reset-password/:token', (req, res) => {
  if (!ambilReset(req.params.token)) return res.status(410).render('auth/lupa', { title: 'Lupa password', terkirim: false, error: 'Link sudah tidak berlaku. Minta link baru.' });
  res.render('auth/reset', { title: 'Password baru', error: null });
});
r.post('/reset-password/:token', lupaLimiter, async (req, res) => {
  const x = ambilReset(req.params.token);
  if (!x) return res.status(410).render('auth/lupa', { title: 'Lupa password', terkirim: false, error: 'Link sudah tidak berlaku. Minta link baru.' });
  const baru = String(req.body.baru || ''), ulang = String(req.body.ulang || '');
  if (baru.length < 6) return res.render('auth/reset', { title: 'Password baru', error: 'Password minimal 6 karakter.' });
  if (baru !== ulang) return res.render('auth/reset', { title: 'Password baru', error: 'Konfirmasi password tidak sama.' });
  RESET.delete(x.k);
  await prisma.user.update({ where: { id: x.userId }, data: { passwordHash: await password.hash(baru) } });
  await audit({ ip: req.ip, user: { id: x.userId } }, 'PEMULIHAN_SELESAI', 'User', x.userId);
  res.render('auth/login', { title: 'Masuk', error: null, username: '', sukses: 'Password diganti. Silakan masuk.' });
});

module.exports = r;
