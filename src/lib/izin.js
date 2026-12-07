'use strict';
const prisma = require('./prisma');
const { AppError } = require('./util');
const { PERMISSIONS } = require('../config/permissions');

/** Samakan daftar izin di database dengan kode (saat start, seed, dan setelah impor data versi lama). */
exports.sinkronIzin = () => prisma.$transaction(async (tx) => {
  for (const [kode, nama, grup] of PERMISSIONS) await tx.permission.upsert({ where: { kode }, update: { nama, grup }, create: { kode, nama, grup } });
  // Menu Pengajuan Warga diganti Voting: jabatan yang dulu punya izinnya mendapat izin Voting.
  const lama = await tx.rolePermission.findMany({ where: { permissionKode: 'pengajuan.putuskan' } });
  await tx.rolePermission.createMany({ data: lama.flatMap((x) => ['voting.lihat', 'voting.kelola'].map((permissionKode) => ({ roleId: x.roleId, permissionKode }))), skipDuplicates: true });
  await tx.permission.deleteMany({ where: { kode: { notIn: PERMISSIONS.map((p) => p[0]) } } });
  // Aksi selalu butuh menunya: dulu Ronda bisa dibuka dengan izin kelola saja.
  const kelola = await tx.rolePermission.findMany({ where: { permissionKode: 'ronda.kelola' } });
  await tx.rolePermission.createMany({ data: kelola.map((x) => ({ roleId: x.roleId, permissionKode: 'ronda.lihat' })), skipDuplicates: true });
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
