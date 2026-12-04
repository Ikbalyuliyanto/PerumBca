'use strict';
// Isi database LOKAL dengan contoh data yang mencakup semua kemungkinan (untuk mencoba aplikasi).
// JANGAN dijalankan di STB/produksi. Pakai:  node --env-file=.env scripts/contoh-data.js
// Kembalikan ke data asli: bash scripts/tarik-data-stb.sh
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const prisma = require('../src/lib/prisma');
const password = require('../src/lib/password');
const config = require('../src/config');
const ledger = require('../src/modules/keuangan/ledger');
const bayar = require('../src/modules/keuangan/pembayaran');
const cepat = require('../src/modules/keuangan/bayarCepat');
const pg = require('../src/modules/keuangan/pengeluaran');
const iuran = require('../src/modules/iuran/service');

if (/192\.168\.|100\.\d+\.|prod/i.test(process.env.DATABASE_URL || '') || !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) {
  console.error('Berhenti: skrip ini hanya untuk database lokal.');
  process.exit(1);
}

const tgl = (s) => new Date(`${s}T10:00:00+07:00`);
const log = (...a) => console.log('  ✓', ...a);

async function userContoh(username, nama, roleKode) {
  const ada = await prisma.user.findUnique({ where: { username } });
  if (ada) return ada;
  const role = await prisma.role.findUnique({ where: { kode: roleKode } });
  return prisma.user.create({ data: { username, nama, passwordHash: await password.hash('123456'), roles: { create: [{ roleId: role.id }] } } });
}

async function fileContoh(nama, userId) {
  // PNG 1x1 sebagai "foto bukti"
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const dir = path.resolve(config.UPLOAD_DIR || './storage/uploads');
  fs.mkdirSync(dir, { recursive: true });
  const file = `contoh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`;
  fs.writeFileSync(path.join(dir, file), png);
  return prisma.fileUpload.create({ data: { path: file, namaAsli: nama, mime: 'image/png', ukuran: png.length, sha256: crypto.createHash('sha256').update(png).digest('hex'), uploadedById: userId } });
}

async function main() {
  const admin = await prisma.user.findFirst({ where: { isSuperAdmin: true } });
  const bend = await userContoh('bendahara', 'Bendahara (contoh)', 'BENDAHARA');
  const ketua = await userContoh('ketua', 'Ketua RT (contoh)', 'KETUA_RT');
  log('User contoh: bendahara / ketua (password 123456)');

  const dana = Object.fromEntries((await prisma.dana.findMany({ where: { aktif: true } })).map((d) => [d.kode, d]));
  const rumah = (await prisma.rumah.findMany({ where: { aktif: true }, include: { blok: true, penghunian: { where: { selesai: null }, take: 1 } } }))
    .filter((r) => r.penghunian[0])
    .sort((a, b) => a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));
  if (rumah.length < 10) throw new Error('Butuh minimal 10 rumah berpenghuni.');

  // 1. Deposit awal (uang tahun lalu, belum dirinci) + pindah sebagian ke dana
  const awal = await ledger.danaSaldoAwal();
  await ledger.setSaldoAwal({ danaId: awal.id, nominal: 5250000, tanggal: tgl('2026-12-01'), userId: admin.id, keterangan: 'Sisa uang tahun 2026 (contoh)' });
  await ledger.pindahDana({ dariId: awal.id, keId: dana.KAS.id, nominal: 3000000, tanggal: tgl('2026-12-01'), keterangan: 'Rincian deposit: bagian kas', userId: admin.id });
  await ledger.pindahDana({ dariId: awal.id, keId: dana.SAMPAH.id, nominal: 1500000, tanggal: tgl('2026-12-01'), keterangan: 'Rincian deposit: bagian sampah', userId: admin.id });
  log('Deposit awal Rp5.250.000 → Kas 3jt, Sampah 1,5jt, sisa 750rb belum dirinci');

  // 2. Tagihan Nov & Des 2026
  for (const p of ['2026-11', '2026-12']) await iuran.generateTagihan(p);
  log('Tagihan November & Desember 2026');

  // 3. Pembayaran warga — berbagai kasus (rumah yang memang punya tagihan)
  const berutang = [];
  for (const r of rumah) if ((await iuran.tunggakanRumah(r.id)).total >= 30000) berutang.push(r);
  if (berutang.length < 9) throw new Error("Butuh minimal 9 rumah yang punya tagihan.");
  const R = (i) => berutang[i];
  await cepat.bayarPilihan(R(0).id, [{ periode: '2026-11' }, { periode: '2026-12' }], { userId: bend.id, tanggal: tgl('2026-12-02'), catatan: 'Lunas 2 bulan' });
  log(`${R(0).kode}: tunai, lunas Nov+Des`);
  await cepat.bayarPilihan(R(1).id, [{ periode: '2026-11' }], { userId: bend.id, tanggal: tgl('2026-12-02') });
  log(`${R(1).kode}: tunai, lunas Nov saja (Des belum)`);
  await cepat.bayarPilihan(R(2).id, [{ periode: '2026-11', kode: 'SAMPAH' }], { userId: bend.id, tanggal: tgl('2026-12-03'), catatan: 'Baru bayar sampah' });
  log(`${R(2).kode}: bayar sebagian (Sampah Nov saja)`);
  await cepat.bayarPilihan(R(3).id, [{ periode: '2026-11' }, { periode: '2026-12' }, { periode: '2027-01' }, { periode: '2027-02' }], { userId: bend.id, tanggal: tgl('2026-12-03'), catatan: 'Bayar di muka sampai Feb 2027' });
  log(`${R(3).kode}: bayar di muka sampai Februari 2027`);

  const b4 = await fileContoh('bukti-transfer.png', null);
  await bayar.ajukanTransfer({ rumahId: R(4).id, nominal: Math.min(30000, (await iuran.tunggakanRumah(R(4).id)).total), tanggal: tgl('2026-12-03'), catatan: 'Transfer BCA', buktiFileId: b4.id });
  log(`${R(4).kode}: transfer MENUNGGU verifikasi`);
  const b5 = await fileContoh('bukti-transfer.png', null);
  const t5 = await bayar.ajukanTransfer({ rumahId: R(5).id, nominal: (await iuran.tunggakanRumah(R(5).id)).total, tanggal: tgl('2026-12-02'), catatan: 'Transfer 2 bulan', buktiFileId: b5.id });
  await bayar.setujuiTransfer(t5.id, { userId: bend.id });
  log(`${R(5).kode}: transfer DISETUJUI (lunas)`);
  const b6 = await fileContoh('bukti-buram.png', null);
  const t6 = await bayar.ajukanTransfer({ rumahId: R(6).id, nominal: Math.min(30000, (await iuran.tunggakanRumah(R(6).id)).total), tanggal: tgl('2026-12-02'), buktiFileId: b6.id });
  await bayar.tolakTransfer(t6.id, { userId: bend.id, alasan: 'Foto bukti buram, mohon kirim ulang' });
  log(`${R(6).kode}: transfer DITOLAK`);
  const p7 = await cepat.bayarPilihan(R(7).id, [{ periode: '2026-11' }], { userId: bend.id, tanggal: tgl('2026-12-01') });
  await bayar.batalkan(p7.pembayaran.id, { userId: admin.id, alasan: 'Salah input rumah (contoh)' });
  log(`${R(7).kode}: pembayaran DIBATALKAN (ada entri pembalik)`);
  log(`${R(8).kode} dst: belum bayar sama sekali`);

  // 4. Uang lain di luar iuran
  await ledger.entriManual({ danaId: dana.KAS.id, arah: 'MASUK', nominal: 500000, tanggal: tgl('2026-12-02'), keterangan: 'Sumbangan warga untuk 17-an (contoh)', userId: bend.id });
  await ledger.entriManual({ danaId: dana.KAS.id, arah: 'KELUAR', nominal: 6500, tanggal: tgl('2026-12-03'), keterangan: 'Biaya admin bank (contoh)', userId: bend.id });
  log('Uang lain: sumbangan masuk Rp500.000, biaya admin bank Rp6.500');

  // 5. Pengeluaran — semua status
  const jalan = await pg.buat({ danaId: dana.KAS.id, kategori: 'Pembangunan jalan blok B', alasan: 'Perbaikan jalan rusak depan B5–B9', userId: bend.id, ajukan: true,
    rincian: [{ nama: 'Beli semen 10 sak', nominal: 650000 }, { nama: 'Beli batako 200 buah', nominal: 600000 }, { nama: 'Beli pasir 1 truk', nominal: 350000 }, { nama: 'Makan & minum pekerja', nominal: 150000 }] });
  await pg.putuskan(jalan.id, { userId: ketua.id, setuju: true });
  await pg.bayar(jalan.id, { userId: bend.id, buktiFileId: (await fileContoh('nota-toko-bangunan.png', bend.id)).id, tanggal: tgl('2026-12-03') });
  const tb1 = await pg.ajukanTambahan(jalan.id, { alasan: 'Jalan ternyata lebih panjang dari perkiraan', rincian: [{ nama: 'Tambah semen 5 sak', nominal: 325000 }, { nama: 'Upah tukang tambahan 1 hari', nominal: 150000 }], userId: bend.id });
  await pg.putuskan(tb1.id, { userId: ketua.id, setuju: true });
  await pg.bayar(tb1.id, { userId: bend.id, buktiFileId: (await fileContoh('nota-tambahan.png', bend.id)).id, tanggal: tgl('2026-12-04') });
  await pg.ajukanTambahan(jalan.id, { alasan: 'Butuh cat marka jalan', rincian: [{ nama: 'Cat marka 2 kaleng', nominal: 180000 }], userId: bend.id });
  log('Pembangunan jalan: SUDAH DIBAYAR + tambahan 1 dibayar + tambahan 2 menunggu');

  const sampah = await pg.buat({ danaId: dana.SAMPAH.id, kategori: 'Gaji petugas sampah Desember', alasan: 'Honor bulanan', userId: bend.id, ajukan: true, rincian: [{ nama: 'Honor petugas', nominal: 400000 }] });
  await pg.putuskan(sampah.id, { userId: ketua.id, setuju: true });
  log('Gaji petugas sampah: DISETUJUI, siap dibayar');

  await pg.buat({ danaId: dana.KAS.id, kategori: 'Lampu jalan blok A', alasan: 'Ganti 3 lampu mati', userId: bend.id, ajukan: true, rincian: [{ nama: 'Lampu LED 3 buah', nominal: 135000 }, { nama: 'Kabel & fitting', nominal: 45000 }] });
  log('Lampu jalan: MENUNGGU persetujuan Ketua RT');

  await pg.buat({ danaId: dana.KAS.id, kategori: 'Konsumsi rapat warga', alasan: 'Rapat akhir tahun (draft)', userId: bend.id, rincian: [{ nama: 'Snack 30 orang', nominal: 150000 }] });
  log('Konsumsi rapat: DRAFT');

  const tolak = await pg.buat({ danaId: dana.KAS.id, kategori: 'Beli tenda', alasan: 'Tenda acara', userId: bend.id, ajukan: true, rincian: [{ nama: 'Tenda 4x6', nominal: 2500000 }] });
  await pg.putuskan(tolak.id, { userId: ketua.id, setuju: false, alasan: 'Sewa saja, lebih murah' });
  log('Beli tenda: DITOLAK');

  const batal = await pg.buat({ danaId: dana.KAS.id, kategori: 'Cetak spanduk', alasan: 'Spanduk iuran', userId: bend.id, rincian: [{ nama: 'Spanduk 1x3m', nominal: 75000 }] });
  await pg.batal(batal.id);
  log('Cetak spanduk: DIBATALKAN');

  const s = await ledger.saldoDana();
  console.log('\nSaldo sekarang:');
  for (const d of s.filter((x) => x.aktif)) console.log(`  ${d.nama.padEnd(32)} Rp${d.saldo.toLocaleString('id-ID')}`);
}

main().then(() => prisma.$disconnect()).catch(async (e) => { console.error('\nGAGAL:', e.message); await prisma.$disconnect(); process.exit(1); });
