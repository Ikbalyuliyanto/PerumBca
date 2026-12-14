'use strict';
// Akun, role & permission, audit log, WhatsApp, pengaturan.
const express = require('express');
const { z } = require('zod');
const prisma = require('../../lib/prisma');
const password = require('../../lib/password');
const settings = require('../../lib/settings');
const { AppError, normWa } = require('../../lib/util');
const { cekBolehKelola } = require('../../lib/izin');
const { MENU, rapikanIzin } = require('../../config/menu');
const { audit } = require('../../lib/audit');
const { requirePerm, requireSuperAdmin } = require('../../middleware/auth');
const wa = require('../../modules/wa/service');
const akun = require('../../modules/warga/akun');
const jobs = require('../../jobs');

const r = express.Router();

// ── Akun ──
r.get('/users', requirePerm('user.kelola'), async (req, res) => {
  const [users, roles, rumah] = await Promise.all([
    // Super Admin (khusus programmer) tidak pernah tampil di daftar akun.
    prisma.user.findMany({ where: { isSuperAdmin: false }, include: { roles: { include: { role: true } }, rumah: true } }),
    prisma.role.findMany({ orderBy: { id: 'asc' } }),
    akun.daftarRumah(),
  ]);
  const urut = new Map(rumah.map((x, i) => [x.username, { ...x, i }]));
  const semua = users.map((x) => {
    const r = urut.get(x.username);
    return { ...x, akunRumah: Boolean(r), kondisi: r?.kondisi, adaWa: Boolean(r?.ph?.noWa), tampil: r?.ph?.nama || x.nama, pengurus: x.isSuperAdmin || x.roles.some((y) => y.role.kode !== 'WARGA'), i: r ? r.i : -1 };
  }).sort((a, b) => b.isSuperAdmin - a.isSuperAdmin || b.pengurus - a.pengurus || a.i - b.i || a.username.localeCompare(b.username));
  const counts = { semua: semua.length, pengurus: semua.filter((x) => x.pengurus).length, warga: semua.filter((x) => !x.pengurus).length, nonaktif: semua.filter((x) => !x.aktif).length };
  const q = String(req.query.q || '').trim().toLowerCase(), f = req.query.f;
  const list = semua.filter((x) => (f === 'pengurus' ? x.pengurus : f === 'warga' ? !x.pengurus : f === 'nonaktif' ? !x.aktif : true) && (!q || x.username.includes(q) || x.tampil.toLowerCase().includes(q)));
  const ada = new Set(users.map((x) => x.username));
  res.render('admin/users', { title: 'Akun', list, counts, roles, rumah, belum: rumah.filter((x) => !ada.has(x.username)).length });
});

r.post('/users/lengkapi', requirePerm('user.kelola'), async (req, res) => {
  const h = await akun.lengkapi();
  await audit(req, 'AKUN_RUMAH_LENGKAPI', 'User', null, h);
  req.flash('success', `${h.dibuat} akun rumah dibuat (password 123456).${h.dinonaktifkan ? ` ${h.dinonaktifkan} akun rumah kosong dinonaktifkan.` : ''}`);
  res.redirect('/admin/users');
});

r.post('/users/:id/reset', requirePerm('user.kelola'), async (req, res) => {
  const t = await prisma.user.findUnique({ where: { id: Number(req.params.id) || 0 } });
  if (!t) throw new AppError('Akun tidak ditemukan', 404);
  if (t.isSuperAdmin) throw new AppError('Akun Super Admin tidak bisa direset ke password standar.', 403);
  await cekBolehKelola(req, { userId: t.id });
  const terkirim = await akun.reset(t, { kirimWa: req.body.kirimWa === '1' });
  await audit(req, 'AKUN_RESET', 'User', t.id, { kirimWa: terkirim });
  req.flash('success', `Password ${t.username} kembali ke ${akun.PASSWORD_STANDAR}${terkirim ? ' dan dikirim ke WA' : ''}.`);
  res.redirect('/admin/users');
});

const userSchema = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,32}$/, 'Username 3-32 karakter (huruf kecil, angka, . _ -)'),
  nama: z.string().trim().min(2).max(80),
  noWa: z.string().trim().max(20).optional(),
  password: z.string().optional(),
});

function rolesDariForm(body) { return [].concat(body.roles || []).map(Number).filter(Boolean); }
function rumahDariForm(body) { return [].concat(body.rumah || []).map(Number).filter(Boolean); }

r.post('/users', requirePerm('user.kelola'), async (req, res) => {
  const b = userSchema.parse(req.body);
  if (!password.validateStrength(b.password)) throw new AppError('Password minimal 6 karakter.');
  const roleIds = rolesDariForm(req.body);
  await cekBolehKelola(req, { roleIds });
  const u = await prisma.user.create({
    data: {
      username: b.username, nama: b.nama, noWa: normWa(b.noWa), passwordHash: await password.hash(b.password),
      roles: { create: roleIds.map((roleId) => ({ roleId })) }, rumah: { create: rumahDariForm(req.body).map((rumahId) => ({ rumahId })) },
    },
  });
  await audit(req, 'USER_BARU', 'User', u.id, { username: u.username, roleIds });
  req.flash('success', `Akun ${u.username} dibuat.`);
  res.redirect('/admin/users');
});

r.post('/users/:id', requirePerm('user.kelola'), async (req, res) => {
  const uid = Number(req.params.id);
  const target = await prisma.user.findUnique({ where: { id: uid } });
  if (!target) throw new AppError('Akun tidak ditemukan', 404);
  // Super Admin hanya bisa diubah oleh dirinya sendiri; pengurus tidak bisa menurunkannya.
  if (target.isSuperAdmin && req.user.id !== target.id) throw new AppError('Akun Super Admin tidak dapat diubah oleh akun lain.', 403);
  const b = userSchema.omit({ username: true }).parse(req.body);
  const data = { nama: b.nama, noWa: normWa(b.noWa) };
  if (!target.isSuperAdmin) data.aktif = req.body.aktif === 'on';
  if (b.password) {
    if (!password.validateStrength(b.password)) throw new AppError('Password minimal 6 karakter.');
    data.passwordHash = await password.hash(b.password);
  }
  const roleIds = rolesDariForm(req.body);
  await cekBolehKelola(req, { userId: uid, roleIds });
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: uid }, data });
    if (!target.isSuperAdmin) {
      await tx.userRole.deleteMany({ where: { userId: uid } });
      if (roleIds.length) await tx.userRole.createMany({ data: roleIds.map((roleId) => ({ userId: uid, roleId })) });
    }
    await tx.userRumah.deleteMany({ where: { userId: uid } });
    const rumah = rumahDariForm(req.body);
    if (rumah.length) await tx.userRumah.createMany({ data: rumah.map((rumahId) => ({ userId: uid, rumahId })) });
    if (data.aktif === false || b.password) await tx.$executeRaw`DELETE FROM "session" WHERE (sess->>'userId')::int = ${uid}`;
  });
  await audit(req, 'USER_UBAH', 'User', uid, { nama: b.nama, aktif: data.aktif, roleIds, gantiPassword: Boolean(b.password) });
  req.flash('success', 'Akun diperbarui.');
  res.redirect('/admin/users');
});

// ── Jabatan (role) & menu yang boleh dibuka (Super Admin) ──
// Role WARGA tidak ditampilkan: dipakai semua akun warga, jadi tidak boleh diberi menu pengurus.
const jabatanOr404 = async (req) => {
  const role = await prisma.role.findUnique({ where: { id: Number(req.params.id) || 0 }, include: { _count: { select: { users: true } } } });
  if (!role || role.kode === 'WARGA') throw new AppError('Jabatan tidak ditemukan.', 404);
  return role;
};
const namaJabatan = async (v, kecuali = 0) => {
  const nama = z.string().trim().min(2, 'Nama jabatan minimal 2 huruf').max(60).parse(v);
  if (await prisma.role.findFirst({ where: { id: { not: kecuali }, nama: { equals: nama, mode: 'insensitive' } } })) throw new AppError(`Jabatan ${nama} sudah ada.`);
  return nama;
};

r.get('/roles', requireSuperAdmin, async (req, res) => {
  const roles = await prisma.role.findMany({ where: { kode: { not: 'WARGA' } }, orderBy: { id: 'asc' }, include: { permissions: true, _count: { select: { users: true } }, users: { include: { user: { select: { nama: true } } } } } });
  res.render('admin/roles', { title: 'Jabatan & Hak Akses', roles, pilih: roles.find((x) => x.id === Number(req.query.id)) || roles[0] || null, menu: MENU.filter((m) => m.izin !== '*super') });
});

r.post('/roles', requireSuperAdmin, async (req, res) => {
  const nama = await namaJabatan(req.body.nama);
  const dari = req.body.salin ? await prisma.rolePermission.findMany({ where: { roleId: Number(req.body.salin), role: { kode: { not: 'WARGA' } } } }) : [];
  const izin = rapikanIzin(dari.map((x) => x.permissionKode));
  const kode = `${nama.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 20)}_${Date.now().toString(36).toUpperCase()}`;
  const role = await prisma.role.create({ data: { kode, nama, permissions: { create: izin.map((permissionKode) => ({ permissionKode })) } } });
  await audit(req, 'JABATAN_BARU', 'Role', role.id, { nama, izin });
  req.flash('success', `Jabatan ${nama} ditambahkan. Tentukan menu yang boleh dibuka.`);
  res.redirect(`/admin/roles?id=${role.id}`);
});

r.post('/roles/:id', requireSuperAdmin, async (req, res) => {
  const role = await jabatanOr404(req);
  const nama = await namaJabatan(req.body.nama, role.id);
  const izin = rapikanIzin([].concat(req.body.izin || []).map(String));
  await prisma.$transaction([
    prisma.role.update({ where: { id: role.id }, data: { nama } }),
    prisma.rolePermission.deleteMany({ where: { roleId: role.id } }),
    prisma.rolePermission.createMany({ data: izin.map((permissionKode) => ({ roleId: role.id, permissionKode })) }),
  ]);
  await audit(req, 'JABATAN_UBAH', 'Role', role.id, { nama, izin });
  req.flash('success', `Hak akses ${nama} disimpan dan langsung berlaku.`);
  res.redirect(`/admin/roles?id=${role.id}`);
});

r.post('/roles/:id/hapus', requireSuperAdmin, async (req, res) => {
  const role = await jabatanOr404(req);
  if (role.sistem) throw new AppError('Jabatan bawaan tidak bisa dihapus. Hilangkan saja semua centang menunya.');
  if (role._count.users) throw new AppError('Jabatan ini masih dipakai. Pindahkan dulu orangnya ke jabatan lain.');
  await prisma.role.delete({ where: { id: role.id } });
  await audit(req, 'JABATAN_HAPUS', 'Role', role.id, { nama: role.nama });
  req.flash('success', `Jabatan ${role.nama} dihapus.`);
  res.redirect('/admin/roles');
});

// ── Audit ──
r.get('/audit', requirePerm('audit.lihat'), async (req, res) => {
  const where = { ...(req.query.entitas ? { entitas: req.query.entitas } : {}), ...(req.query.aksi ? { aksi: req.query.aksi } : {}) };
  const list = await prisma.auditLog.findMany({ where, orderBy: { id: 'desc' }, take: 300 });
  const users = await prisma.user.findMany({ select: { id: true, username: true, isSuperAdmin: true } });
  // Selain Super Admin sendiri, aksi Super Admin tercatat sebagai "Sistem".
  res.render('admin/audit', { title: 'Audit log', list, userMap: Object.fromEntries(users.map((u) => [u.id, u.isSuperAdmin && !req.user.isSuperAdmin ? 'Sistem' : u.username])) });
});

// ── WhatsApp ──
r.get('/wa', requirePerm('wa.kelola'), async (req, res) => {
  const list = await prisma.waPesan.findMany({ where: req.query.status ? { status: req.query.status } : {}, orderBy: { id: 'desc' }, take: 200 });
  const [bloks, rumah] = await Promise.all([
    prisma.blok.findMany({ orderBy: { kode: 'asc' } }),
    prisma.rumah.findMany({ where: { aktif: true }, select: { id: true, kode: true }, orderBy: [{ blokId: 'asc' }, { nomor: 'asc' }] }),
  ]);
  res.render('admin/wa', { title: 'WhatsApp', list, st: wa.status(), waMeUrl: wa.waMeUrl, bloks, rumah });
});

// Status koneksi + QR (dipanggil berkala oleh halaman).
r.get("/wa/status.json", requirePerm("wa.kelola"), async (req, res) => {
  const st = wa.status();
  let qr = null;
  if (st.qr) qr = await require("qrcode").toDataURL(st.qr, { margin: 1, width: 264 });
  res.set("Cache-Control", "no-store").json({ state: st.state, connected: st.connected, info: st.info, qr });
});

r.post("/wa/hubungkan", requirePerm("wa.kelola"), async (req, res) => {
  await wa.hubungkan();
  await audit(req, "WA_HUBUNGKAN", "WaPesan", null, {});
  res.redirect("/admin/wa");
});

r.post("/wa/putuskan", requirePerm("wa.kelola"), async (req, res) => {
  await wa.putuskan();
  await audit(req, "WA_PUTUSKAN", "WaPesan", null, {});
  req.flash("success", "WhatsApp diputuskan. Sesi dihapus.");
  res.redirect("/admin/wa");
});

r.post("/wa/kirim", requirePerm("wa.kelola"), async (req, res) => {
  const b = z.object({ target: z.enum(["semua", "nunggak", "blok", "rumah"]), blokId: z.string().optional(), rumahId: z.string().optional(), isi: z.string().trim().min(1, "Isi pesan kosong").max(1500) }).parse(req.body);
  const out = await wa.kirimKeWarga(b);
  await audit(req, "WA_KIRIM", "WaPesan", null, { target: b.target, blokId: b.blokId, rumahId: b.rumahId, ...out });
  wa.prosesAntrean(50).catch(() => {});
  req.flash(out.antre ? "success" : "info", `${out.antre} pesan diantrekan${out.tanpaWa ? `, ${out.tanpaWa} rumah dilewati (belum ada nomor WA)` : ""}.`);
  res.redirect("/admin/wa");
});

r.post('/wa/pengingat', requirePerm('wa.kelola'), async (req, res) => {
  const n = await jobs.kirimPengingat(`manual-${Date.now()}`);
  await audit(req, 'WA_PENGINGAT_MANUAL', 'WaPesan', null, { n });
  req.flash('success', `${n} pengingat diantrekan.`);
  res.redirect('/admin/wa');
});

r.post('/wa/:id/:aksi', requirePerm('wa.kelola'), async (req, res) => {
  const id = Number(req.params.id);
  if (req.params.aksi === 'retry') await prisma.waPesan.update({ where: { id }, data: { status: 'ANTRI', nextRetryAt: new Date(), percobaan: 0 } });
  else if (req.params.aksi === 'manual') await prisma.waPesan.update({ where: { id }, data: { status: 'TERKIRIM', sentAt: new Date(), error: 'dikirim manual via wa.me' } });
  else if (req.params.aksi === 'batal') await prisma.waPesan.update({ where: { id }, data: { status: 'GAGAL', error: 'dibatalkan' } });
  res.redirect('/admin/wa');
});

// ── Pengaturan (Super Admin) ──
r.get('/pengaturan', requirePerm('pengaturan.kelola'), async (req, res) => {
  res.render('admin/pengaturan', { title: 'Pengaturan', s: await settings.all(), keys: Object.keys(settings.DEFAULTS).filter((k) => k !== 'bayar_ceklis') });
});

// Tombol aktif/nonaktif fitur bayar berdasarkan ceklis di halaman Bayar Iuran.
r.post('/pengaturan/bayar-ceklis', requirePerm('pengaturan.kelola'), async (req, res) => {
  const aktif = req.body.aktif === 'true';
  await settings.set('bayar_ceklis', String(aktif));
  await audit(req, 'PENGATURAN_UBAH', 'Pengaturan', null, { bayar_ceklis: String(aktif) });
  req.flash('success', `Bayar berdasarkan ceklis ${aktif ? 'diaktifkan' : 'dinonaktifkan'}.`);
  res.redirect('/admin/pengaturan');
});

r.post('/pengaturan', requirePerm('pengaturan.kelola'), async (req, res) => {
  const changed = {};
  for (const k of Object.keys(settings.DEFAULTS)) {
    if (req.body[k] === undefined) continue;
    const v = String(req.body[k]).slice(0, 2000);
    await settings.set(k, v);
    changed[k] = v;
  }
  await audit(req, 'PENGATURAN_UBAH', 'Pengaturan', null, changed);
  req.flash('success', 'Pengaturan disimpan.');
  res.redirect('/admin/pengaturan');
});

module.exports = r;
