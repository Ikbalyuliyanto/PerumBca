'use strict';
const prisma = require('./prisma');
const { AppError } = require('./util');
const { PERMISSIONS } = require('../config/permissions');

/** Samakan daftar izin di database dengan kode (saat start, seed, dan setelah impor data versi lama). */
exports.sinkronIzin = () => prisma.$transaction(async (tx) => {
  const ada = new Set((await tx.permission.findMany()).map((p) => p.kode));
  for (const [kode, nama, grup] of PERMISSIONS) await tx.permission.upsert({ where: { kode }, update: { nama, grup }, create: { kode, nama, grup } });
  const salin = async (dari, ke) => {
    const rows = await tx.rolePermission.findMany({ where: { permissionKode: dari } });
    await tx.rolePermission.createMany({ data: rows.map((x) => ({ roleId: x.roleId, permissionKode: ke })), skipDuplicates: true });
  };
  // Dulu menu Akun Warga memakai izin menu Akun, dan Ronda bisa dibuka dengan izin kelola saja.
  if (!ada.has('akunwarga.kelola')) { await salin('user.kelola', 'akunwarga.kelola'); await salin('ronda.kelola', 'ronda.lihat'); }
});

/**
 * Pengelola akun (bukan Super Admin) tidak boleh menyentuh akun, atau memberi jabatan,
 * yang izinnya melebihi miliknya — supaya tidak bisa menaikkan hak aksesnya sendiri.
 */
exports.cekBolehKelola = async (req, { userId = null, roleIds = [] }) => {
  if (req.user.isSuperAdmin) return;
  const lebih = (perms) => perms.some((p) => !req.user.perms.has(p.permissionKode));
  if (userId) {
    const t = await prisma.user.findUnique({ where: { id: userId }, include: { roles: { include: { role: { include: { permissions: true } } } } } });
    if (t?.isSuperAdmin || t?.roles.some((x) => lebih(x.role.permissions))) throw new AppError('Akun ini punya hak akses lebih tinggi dari Anda, jadi hanya bisa diubah Super Admin.', 403);
  }
  const roles = await prisma.role.findMany({ where: { id: { in: roleIds } }, include: { permissions: true } });
  const r = roles.find((x) => lebih(x.permissions));
  if (r) throw new AppError(`Jabatan ${r.nama} punya hak akses lebih tinggi dari Anda. Minta Super Admin yang menentukan.`, 403);
};
