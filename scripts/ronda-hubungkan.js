'use strict';
// Hubungkan anggota ronda ke rumah (Data Warga) dari JSON { "nama anggota": "KODE_RUMAH" }.
// Setelah terhubung, nama anggota otomatis mengikuti penghuni aktif rumah tsb.
// Pakai: node scripts/ronda-hubungkan.js data/import/ronda-rumah.json
const fs = require('fs');
const prisma = require('../src/lib/prisma');
const { sinkronNama } = require('../src/modules/ronda/service');

(async () => {
  const map = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  let ok = 0;
  const gagal = [];
  for (const [nama, kode] of Object.entries(map)) {
    const rumah = await prisma.rumah.findUnique({ where: { kode } });
    const n = rumah ? (await prisma.rondaAnggota.updateMany({ where: { nama, rumahId: null }, data: { rumahId: rumah.id } })).count : 0;
    if (n) ok += n; else gagal.push(`${nama} → ${kode}`);
  }
  await sinkronNama();
  const sisa = await prisma.rondaAnggota.findMany({ where: { rumahId: null, aktif: true }, select: { nama: true } });
  console.log(`${ok} anggota dihubungkan.`);
  if (gagal.length) console.log('Dilewati (sudah terhubung / tidak ketemu):', gagal.join('; '));
  console.log(`Belum punya rumah (${sisa.length}):`, sisa.map((s) => s.nama).join(', ') || '-');
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
