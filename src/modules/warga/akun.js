'use strict';
// Akun rumah: username = kode rumah (mis. "b3"), password standar 123456.
// Semua rumah punya akun; rumah kosong akunnya tidak aktif.
const prisma = require('../../lib/prisma');
const password = require('../../lib/password');
const config = require('../../config');
const wa = require('../wa/service');
const { AppError, periodeNow } = require('../../lib/util');

const PASSWORD_STANDAR = '123456';
exports.PASSWORD_STANDAR = PASSWORD_STANDAR;

/** Rumah + penghuni & kondisi sekarang, urut blok. */
exports.daftarRumah = async (where = {}) => {
  const rumah = await prisma.rumah.findMany({
    where: { aktif: true, ...where },
    include: { blok: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: 'desc' } }, status: { where: { berlakuMulai: { lte: periodeNow() } }, orderBy: { berlakuMulai: 'desc' }, take: 1 } },
  });
  rumah.sort((a, b) => a.blok.urutan - b.blok.urutan || a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));
  return rumah.map((x) => ({ id: x.id, kode: x.kode, username: x.kode.toLowerCase(), ph: x.penghunian[0] || null, kondisi: x.status[0]?.kondisi || 'AKTIF' }));
};

const keluarkan = (userId, db = prisma) => db.$executeRaw`DELETE FROM "session" WHERE (sess->>'userId')::int = ${userId}`;
exports.keluarkan = keluarkan;
/** Akun warga biasa (tanpa jabatan), jadi aman diaktif/nonaktifkan otomatis. */
const wargaBiasa = { isSuperAdmin: false, roles: { none: { role: { permissions: { some: {} } } } } };

async function setAktif(username, aktif) {
  const u = await prisma.user.findFirst({ where: { username, aktif: !aktif, ...wargaBiasa } });
  if (!u) return false;
  await prisma.user.update({ where: { id: u.id }, data: { aktif } });
  if (!aktif) await keluarkan(u.id);
  return true;
}

/** Buat akun untuk rumah yang belum punya, dan nonaktifkan akun rumah kosong. */
exports.lengkapi = async (where = {}) => {
  const role = await prisma.role.findUnique({ where: { kode: 'WARGA' } });
  if (!role) throw new AppError('Role WARGA tidak ada. Jalankan seed.');
  const rumah = await exports.daftarRumah(where);
  const ada = new Set((await prisma.user.findMany({ where: { username: { in: rumah.map((x) => x.username) } }, select: { username: true } })).map((x) => x.username));
  const hasil = { dibuat: 0, dinonaktifkan: 0 };
  for (const x of rumah) {
    const kosong = x.kondisi === 'KOSONG';
    if (ada.has(x.username)) { if (kosong && await setAktif(x.username, false)) hasil.dinonaktifkan++; continue; }
    await prisma.user.create({ data: { username: x.username, nama: x.ph?.nama || `Rumah ${x.kode}`, noWa: x.ph?.noWa || null, aktif: !kosong, passwordHash: await password.hash(PASSWORD_STANDAR), roles: { create: [{ roleId: role.id }] }, rumah: { create: [{ rumahId: x.id }] } } });
    hasil.dibuat++;
  }
  return hasil;
};

/** Dipanggil setelah status rumah berubah: jadi kosong → nonaktif, tidak kosong lagi → aktif. */
exports.ikutiStatus = async (rumahId, kondisiLama) => {
  const [x] = await exports.daftarRumah({ id: rumahId });
  if (!x || x.kondisi === kondisiLama || (x.kondisi !== 'KOSONG' && kondisiLama !== 'KOSONG')) return null;
  const aktif = x.kondisi !== 'KOSONG';
  return (await setAktif(x.username, aktif)) ? aktif : null;
};

/** Password rumah kembali ke standar. Status aktif tidak berubah. */
exports.reset = async (user, { kirimWa = false } = {}) => {
  const [x] = (await exports.daftarRumah()).filter((r) => r.username === user.username);
  if (!x) throw new AppError('Reset ke password standar hanya untuk akun rumah. Untuk akun lain, isi password baru.');
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await password.hash(PASSWORD_STANDAR) } });
  await keluarkan(user.id);
  if (!kirimWa || !x.ph?.noWa || !user.aktif) return false;
  const isi = `Assalamualaikum ${x.ph.nama} (blok ${x.kode}),\n\nAkun aplikasi iuran perumahan:\n${config.APP_URL.replace(/\/$/, '')}/login\nUsername: ${x.username}\nPassword: ${PASSWORD_STANDAR}\n\nSetelah masuk, password bisa diganti di menu akun. Jangan bagikan ke orang lain.`;
  const ok = await wa.enqueue({ tujuan: x.ph.noWa, jenis: 'AKUN', isi, rumahId: x.id, refKey: `akun:${x.id}:${Date.now()}` });
  if (ok) wa.prosesAntrean(10).catch(() => {});
  return Boolean(ok);
};
