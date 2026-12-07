'use strict';
// Akun login warga paling sederhana: username = kode rumah (mis. "b3"), password standar 123456.
// Warga bisa ganti sendiri lewat menu Ganti PIN; Reset mengembalikan ke 123456.
const express = require('express');
const prisma = require('../../lib/prisma');
const password = require('../../lib/password');
const config = require('../../config');
const { AppError } = require('../../lib/util');
const { cekBolehKelola } = require('../../lib/izin');
const { audit } = require('../../lib/audit');
const { requirePerm } = require('../../middleware/auth');
const wa = require('../../modules/wa/service');

const r = express.Router();
const PIN_STANDAR = '123456';
const pin = () => PIN_STANDAR;
const loginUrl = () => `${config.APP_URL.replace(/\/$/, '')}/login`;

async function daftar() {
  const rumah = await prisma.rumah.findMany({
    where: { aktif: true },
    include: { blok: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: 'desc' } } },
  });
  rumah.sort((a, b) => a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));
  const users = await prisma.user.findMany({ where: { username: { in: rumah.map((x) => x.kode.toLowerCase()) } } });
  const byName = new Map(users.map((u) => [u.username, u]));
  return rumah.map((x) => ({ id: x.id, kode: x.kode, username: x.kode.toLowerCase(), ph: x.penghunian[0] || null, user: byName.get(x.kode.toLowerCase()) || null }));
}

function pesanWa(row, p) {
  return `Assalamualaikum ${row.ph?.nama || 'Bapak/Ibu'} (rumah ${row.kode}),\n\nAkun aplikasi iuran perumahan:\n${loginUrl()}\nUsername: ${row.username}\nPIN: ${p}\n\nSetelah masuk, PIN bisa diganti di menu akun. Jangan bagikan PIN ini.`;
}

async function antreWa(row, p) {
  if (!row.ph?.noWa) return false;
  const ok = await wa.enqueue({ tujuan: row.ph.noWa, jenis: 'AKUN', isi: pesanWa(row, p), rumahId: row.id, refKey: `akun:${row.id}:${Date.now()}` });
  return Boolean(ok);
}

r.get('/akun-warga', requirePerm('akunwarga.kelola'), async (req, res) => {
  const list = await daftar();
  res.render('admin/akun-warga', { title: 'Akun Warga', list, hasil: null, loginUrl: loginUrl() });
});

// Buat akun untuk semua rumah berpenghuni yang belum punya akun.
r.post('/akun-warga/buat', requirePerm('akunwarga.kelola'), async (req, res) => {
  const role = await prisma.role.findUnique({ where: { kode: 'WARGA' } });
  if (!role) throw new AppError('Role WARGA tidak ada. Jalankan seed.');
  const kirim = req.body.kirimWa === '1';
  const list = await daftar();
  const hasil = [];
  for (const row of list.filter((x) => !x.user && x.ph)) {
    const p = pin();
    await prisma.user.create({
      data: { username: row.username, nama: row.ph.nama, noWa: row.ph.noWa || null, passwordHash: await password.hash(p),
        roles: { create: [{ roleId: role.id }] }, rumah: { create: [{ rumahId: row.id }] } },
    });
    hasil.push({ ...row, pin: p, wa: kirim ? await antreWa(row, p) : false });
  }
  if (kirim) wa.prosesAntrean(50).catch(() => {});
  await audit(req, 'AKUN_WARGA_BUAT', 'User', null, { n: hasil.length, kirimWa: kirim });
  res.render('admin/akun-warga', { title: 'Akun Warga', list: await daftar(), hasil, loginUrl: loginUrl() });
});

// Reset PIN satu rumah (sekalian buat akun bila belum ada).
r.post('/akun-warga/:rumahId/reset', requirePerm('akunwarga.kelola'), async (req, res) => {
  const row = (await daftar()).find((x) => x.id === Number(req.params.rumahId));
  if (!row) throw new AppError('Rumah tidak ditemukan', 404);
  if (!row.user && !row.ph) throw new AppError('Rumah belum ada penghuni di Data Warga.');
  const p = pin();
  const hash = await password.hash(p);
  if (row.user) {
    await cekBolehKelola(req, { userId: row.user.id }); // warga yang juga pengurus
    await prisma.user.update({ where: { id: row.user.id }, data: { passwordHash: hash, aktif: true } });
    await prisma.$executeRaw`DELETE FROM "session" WHERE (sess->>'userId')::int = ${row.user.id}`;
  } else {
    const role = await prisma.role.findUnique({ where: { kode: 'WARGA' } });
    await prisma.user.create({ data: { username: row.username, nama: row.ph.nama, noWa: row.ph.noWa || null, passwordHash: hash, roles: { create: [{ roleId: role.id }] }, rumah: { create: [{ rumahId: row.id }] } } });
  }
  const terkirim = req.body.kirimWa === '1' ? await antreWa(row, p) : false;
  if (terkirim) wa.prosesAntrean(10).catch(() => {});
  await audit(req, 'AKUN_WARGA_RESET', 'Rumah', row.id, { kirimWa: terkirim });
  req.flash('success', `Rumah ${row.kode}: username ${row.username}, password ${p}${terkirim ? ' (dikirim ke WA)' : ''}.`);
  res.redirect('/admin/akun-warga');
});

r.post('/akun-warga/:rumahId/nonaktif', requirePerm('akunwarga.kelola'), async (req, res) => {
  const row = (await daftar()).find((x) => x.id === Number(req.params.rumahId));
  if (!row?.user) throw new AppError('Akun tidak ditemukan', 404);
  await cekBolehKelola(req, { userId: row.user.id });
  await prisma.user.update({ where: { id: row.user.id }, data: { aktif: !row.user.aktif } });
  await prisma.$executeRaw`DELETE FROM "session" WHERE (sess->>'userId')::int = ${row.user.id}`;
  await audit(req, 'AKUN_WARGA_AKTIF', 'User', row.user.id, { aktif: !row.user.aktif });
  req.flash('success', `Akun ${row.username} ${row.user.aktif ? 'dinonaktifkan' : 'diaktifkan'}.`);
  res.redirect('/admin/akun-warga');
});

module.exports = r;
