'use strict';
// Impor jadwal ronda kertas (susunan regu tetap) dari JSON. Idempoten: lewati bila nama jadwal sudah ada.
// Pakai: node scripts/ronda-impor.js data/import/ronda-awal.json
// Format: { nama, mulai, selesai, hari, status, regu: [[ [nama, peran, kodeRumah?], ... ], ...] }
const fs = require('fs');
const prisma = require('../src/lib/prisma');
const ronda = require('../src/modules/ronda/service');

(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Pakai: node scripts/ronda-impor.js <file.json>');
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (await prisma.rondaJadwal.findFirst({ where: { nama: d.nama } })) { console.log('Jadwal sudah ada, dilewati:', d.nama); return; }
  const regu = [];
  for (const anggota of d.regu) {
    const rows = [];
    for (const [nama, peran, kode] of anggota) {
      const rumah = kode ? await prisma.rumah.findUnique({ where: { kode } }) : null;
      let a = await prisma.rondaAnggota.findFirst({ where: { nama } });
      if (!a) a = await prisma.rondaAnggota.create({ data: { nama, rumahId: rumah?.id || null, penasihat: peran === 'PENASIHAT' } });
      rows.push({ anggotaId: a.id, peran });
    }
    regu.push(rows);
  }
  const j = await ronda.buatTetap({ nama: d.nama, mulai: d.mulai, selesai: d.selesai, hari: d.hari }, regu, { status: d.status || 'DRAFT' });
  const n = await prisma.rondaShift.count({ where: { jadwalId: j.id } });
  console.log(`Jadwal "${j.nama}" dibuat: ${regu.length} regu, ${n} malam, ${regu.flat().length} anggota.`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
