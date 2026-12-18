'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma, seedDasar, saldo } = require('./helpers');
const iuran = require('../src/modules/iuran/service');
const bayar = require('../src/modules/keuangan/pembayaran');
const ledger = require('../src/modules/keuangan/ledger');
const pengeluaran = require('../src/modules/keuangan/pengeluaran');

let D;
before(async () => { D = await seedDasar(); });
after(() => prisma.$disconnect());

test('generate tagihan idempoten & menyimpan snapshot komponen', async () => {
  const r1 = await iuran.generateTagihan('2026-01');
  assert.equal(r1.dibuat.length, 2);
  const r2 = await iuran.generateTagihan('2026-01');
  assert.equal(r2.dibuat.length, 0);
  assert.equal(r2.dilewati, 2);
  const t = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-01' }, include: { items: true } });
  assert.equal(t.total, 50000);
  assert.deepEqual(t.items.map((i) => i.kodeKomponen).sort(), ['KAS', 'PEMBANGUNAN', 'SAMPAH']);
});

test('rumah KOSONG: bebas tagihan, atau hanya komponen wajib dengan nominal kebijakan umum', async () => {
  await prisma.statusRumah.create({ data: { rumahId: D.a2.id, kondisi: 'KOSONG', berlakuMulai: '2026-02', komponenWajib: [] } });
  await prisma.statusRumah.create({ data: { rumahId: D.a2.id, kondisi: 'KOSONG', berlakuMulai: '2026-03', komponenWajib: ['SAMPAH'] } });
  const feb = await iuran.generateTagihan('2026-02');
  assert.equal(feb.bebas, 1);
  assert.equal(await prisma.tagihan.count({ where: { rumahId: D.a2.id, periode: '2026-02' } }), 0);
  await iuran.generateTagihan('2026-03');
  const mar = await prisma.tagihan.findFirst({ where: { rumahId: D.a2.id, periode: '2026-03' }, include: { items: true } });
  assert.equal(mar.total, 20000);
  assert.deepEqual(mar.items.map((i) => i.kodeKomponen), ['SAMPAH']);
});

test('perubahan kebijakan tidak mengubah tagihan lama', async () => {
  const k = await prisma.kebijakan.findFirst({ include: { komponen: true } });
  await prisma.kebijakan.create({ data: { nama: 'K2', berlakuMulai: '2026-04', komponen: { create: k.komponen.map((c) => ({ kode: c.kode, nama: c.nama, nominal: c.nominal + 5000, danaId: c.danaId, urutan: c.urutan })) } } });
  await iuran.generateTagihan('2026-04');
  const jan = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-01' } });
  const apr = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-04' } });
  assert.equal(jan.total, 50000);
  assert.equal(apr.total, 65000);
});

test('pembayaran tunai dialokasikan FIFO (tertua dulu) dan masuk buku kas per dana', async () => {
  // A1 punya tagihan Jan, Feb, Mar (50rb) dan Apr (65rb).
  const out = await bayar.bayarTunai({ rumahId: D.a1.id, nominal: 75000, userId: D.bendahara.id });
  assert.equal(out.alokasi[0].periode, '2026-01');
  const jan = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-01' } });
  const feb = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-02' }, include: { items: true } });
  assert.equal(jan.status, 'LUNAS');
  assert.equal(feb.status, 'SEBAGIAN');
  assert.equal(feb.terbayar, 25000);
  const byKode = Object.fromEntries(feb.items.map((i) => [i.kodeKomponen, i.terbayar]));
  assert.deepEqual(byKode, { PEMBANGUNAN: 20000, KAS: 5000, SAMPAH: 0 });
  assert.deepEqual(await saldo(), { PEMBANGUNAN: 40000, KAS: 15000, SAMPAH: 20000 });
  const sumAlok = (await prisma.alokasiPembayaran.aggregate({ where: { pembayaranId: out.pembayaran.id }, _sum: { nominal: true } }))._sum.nominal;
  assert.equal(sumAlok, 75000);
});

test('kelebihan bayar ditolak tanpa mengubah data apa pun', async () => {
  const before = await saldo();
  const tg = await iuran.tunggakanRumah(D.a1.id);
  await assert.rejects(bayar.bayarTunai({ rumahId: D.a1.id, nominal: tg.total + 1, userId: D.bendahara.id }), /melebihi/);
  assert.deepEqual(await saldo(), before);
  assert.equal((await iuran.tunggakanRumah(D.a1.id)).total, tg.total);
});

test('alokasi manual oleh bendahara (mis. bayar sampah dulu) & validasi jumlah', async () => {
  const mar = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-03' }, include: { items: true } });
  const sampah = mar.items.find((i) => i.kodeKomponen === 'SAMPAH');
  await assert.rejects(bayar.bayarTunai({ rumahId: D.a1.id, nominal: 20000, alokasiManual: [{ tagihanItemId: sampah.id, nominal: 15000 }], userId: D.bendahara.id }), /harus sama/);
  await bayar.bayarTunai({ rumahId: D.a1.id, nominal: 20000, alokasiManual: [{ tagihanItemId: sampah.id, nominal: 20000 }], userId: D.bendahara.id });
  const after = await prisma.tagihanItem.findUnique({ where: { id: sampah.id } });
  assert.equal(after.terbayar, 20000);
  // Feb masih SEBAGIAN (FIFO tidak dipakai di mode manual)
  assert.equal((await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-02' } })).terbayar, 25000);
});

test('pembatalan membuat entri pembalik, tagihan kembali, buku kas tidak bisa diedit/hapus', async () => {
  const before = await saldo();
  const entriSebelum = await prisma.ledgerEntry.count();
  const out = await bayar.bayarTunai({ rumahId: D.a1.id, nominal: 25000, userId: D.bendahara.id }); // melunasi Feb
  assert.equal((await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-02' } })).status, 'LUNAS');
  await bayar.batalkan(out.pembayaran.id, { userId: D.bendahara.id, alasan: 'salah input' });
  assert.deepEqual(await saldo(), before);
  assert.equal((await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2026-02' } })).status, 'SEBAGIAN');
  assert.ok((await prisma.ledgerEntry.count()) > entriSebelum + 1, 'entri asli + pembalik tetap ada');
  await assert.rejects(bayar.batalkan(out.pembayaran.id, { userId: D.bendahara.id, alasan: 'lagi' }), /terposting/);
  const e = await prisma.ledgerEntry.findFirst();
  await assert.rejects(prisma.ledgerEntry.update({ where: { id: e.id }, data: { nominal: 1 } }), /append-only/);
  await assert.rejects(prisma.ledgerEntry.delete({ where: { id: e.id } }), /append-only/);
});

test('dua pembayaran bersamaan atas tunggakan yang sama: hanya satu yang berhasil', async () => {
  await iuran.generateTagihan('2026-05', { rumahIds: [D.a2.id] }); // A2 Mei: KOSONG → hanya SAMPAH 25rb (K2)
  const tg = await iuran.tunggakanRumah(D.a2.id);
  const total = tg.total;
  const res = await Promise.allSettled([
    bayar.bayarTunai({ rumahId: D.a2.id, nominal: total, userId: D.bendahara.id }),
    bayar.bayarTunai({ rumahId: D.a2.id, nominal: total, userId: D.bendahara.id }),
  ]);
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await iuran.tunggakanRumah(D.a2.id)).total, 0);
});

test('transfer: menunggu verifikasi tidak mengubah saldo; disetujui → diposting sekali', async () => {
  await iuran.generateTagihan('2026-06', { rumahIds: [D.a2.id] });
  const before = await saldo();
  const f = await prisma.fileUpload.create({ data: { path: 'x.jpg', namaAsli: 'x.jpg', mime: 'image/jpeg', ukuran: 1, sha256: 'x', rumahId: D.a2.id } });
  const p = await bayar.ajukanTransfer({ rumahId: D.a2.id, nominal: 25000, buktiFileId: f.id });
  assert.equal(p.status, 'MENUNGGU');
  assert.deepEqual(await saldo(), before);
  await bayar.setujuiTransfer(p.id, { userId: D.bendahara.id });
  const again = await bayar.setujuiTransfer(p.id, { userId: D.bendahara.id });
  assert.equal(again.already, true);
  assert.equal((await saldo()).SAMPAH, before.SAMPAH + 25000);
  await assert.rejects(bayar.tolakTransfer(p.id, { userId: D.bendahara.id, alasan: 'x' }), /MENUNGGU/);
});

test('saldo awal hanya sekali per dana; saldo akhir = awal + masuk − keluar', async () => {
  const before = await saldo();
  await ledger.setSaldoAwal({ danaId: D.dana.kas.id, nominal: 2000000, userId: D.bendahara.id });
  await assert.rejects(ledger.setSaldoAwal({ danaId: D.dana.kas.id, nominal: 1, userId: D.bendahara.id }), /sudah pernah/);
  assert.equal((await saldo()).KAS, before.KAS + 2000000);
});

test('pengeluaran: tidak bisa setujui sendiri, approve belum mengurangi saldo, PAID mengurangi, saldo kurang ditolak', async () => {
  const before = await saldo();
  const p = await pengeluaran.buat({ danaId: D.dana.kas.id, kategori: 'Kebersihan', nominal: 300000, alasan: 'Sapu', ajukan: true, userId: D.bendahara.id });
  assert.equal(p.status, 'PENDING');
  await assert.rejects(pengeluaran.putuskan(p.id, { userId: D.bendahara.id, setuju: true }), /sendiri/);
  await pengeluaran.putuskan(p.id, { userId: D.ketua.id, setuju: true });
  assert.deepEqual(await saldo(), before);
  await assert.rejects(pengeluaran.bayar(p.id, { userId: D.bendahara.id }), /Bukti/);
  const f = await prisma.fileUpload.create({ data: { path: 'b.jpg', namaAsli: 'b.jpg', mime: 'image/jpeg', ukuran: 1, sha256: 'x' } });
  await pengeluaran.bayar(p.id, { userId: D.bendahara.id, buktiFileId: f.id });
  assert.equal((await saldo()).KAS, before.KAS - 300000);
  await assert.rejects(pengeluaran.bayar(p.id, { userId: D.bendahara.id, buktiFileId: f.id }), /APPROVED/);

  const besar = await pengeluaran.buat({ danaId: D.dana.sampah.id, kategori: 'X', nominal: 99_000_000, alasan: 'terlalu besar', ajukan: true, userId: D.bendahara.id });
  await pengeluaran.putuskan(besar.id, { userId: D.ketua.id, setuju: true });
  await assert.rejects(pengeluaran.bayar(besar.id, { userId: D.bendahara.id, buktiFileId: f.id }), /tidak cukup/);
  await assert.rejects(pengeluaran.putuskan(besar.id, { userId: D.ketua.id, setuju: false, alasan: 'x' }), /PENDING/);
});

test('pengeluaran dengan rincian: total otomatis, tambah/hapus rincian sebelum disetujui', async () => {
  const pg = require('../src/modules/keuangan/pengeluaran');
  const dana = await prisma.dana.findFirst();
  const user = await prisma.user.findFirst();
  const p = await pg.buat({ danaId: dana.id, kategori: 'Pembangunan jalan', alasan: 'Jalan blok B', userId: user.id,
    rincian: [{ nama: 'Beli semen', nominal: 650000 }, { nama: 'Beli batako', nominal: 600000 }, { nama: '', nominal: 0 }] });
  assert.equal(p.nominal, 1250000);
  await pg.tambahRincian(p.id, { nama: 'Makan pekerja', nominal: 150000 });
  assert.equal((await prisma.pengeluaran.findUnique({ where: { id: p.id } })).nominal, 1400000);
  const semen = await prisma.pengeluaranRincian.findFirst({ where: { pengeluaranId: p.id, nama: 'Beli semen' } });
  await pg.hapusRincian(p.id, semen.id);
  assert.equal((await prisma.pengeluaran.findUnique({ where: { id: p.id } })).nominal, 750000);
  await prisma.pengeluaran.update({ where: { id: p.id }, data: { status: 'APPROVED' } });
  await assert.rejects(pg.tambahRincian(p.id, { nama: 'Pasir', nominal: 1000 }), /sebelum pengeluaran disetujui/);
});

test('pengeluaran tambahan: hanya setelah disetujui, terhubung ke induk, tetap perlu persetujuan', async () => {
  const pg = require('../src/modules/keuangan/pengeluaran');
  const dana = await prisma.dana.findFirst();
  const user = await prisma.user.findFirst();
  const induk = await pg.buat({ danaId: dana.id, kategori: 'Pembangunan jalan', alasan: 'Jalan', userId: user.id, rincian: [{ nama: 'Semen', nominal: 100000 }] });
  await assert.rejects(pg.ajukanTambahan(induk.id, { alasan: 'kurang', rincian: [{ nama: 'Semen lagi', nominal: 50000 }], userId: user.id }), /sudah disetujui/);
  await prisma.pengeluaran.update({ where: { id: induk.id }, data: { status: 'APPROVED' } });
  const t1 = await pg.ajukanTambahan(induk.id, { alasan: 'kurang', rincian: [{ nama: 'Semen lagi', nominal: 50000 }], userId: user.id });
  assert.equal(t1.status, 'PENDING'); assert.equal(t1.indukId, induk.id); assert.equal(t1.nominal, 50000);
  assert.equal(t1.kategori, 'Tambahan: Pembangunan jalan'); assert.equal(t1.danaId, induk.danaId);
  await prisma.pengeluaran.update({ where: { id: t1.id }, data: { status: 'APPROVED' } });
  const t2 = await pg.ajukanTambahan(t1.id, { alasan: 'lagi', rincian: [{ nama: 'Pasir', nominal: 20000 }], userId: user.id });
  assert.equal(t2.indukId, induk.id); assert.equal(t2.kategori, 'Tambahan: Pembangunan jalan');
});

test('resume bulanan: saldo akhir = total buku kas, saldo akhir bulan = saldo awal bulan berikutnya', async () => {
  const { periodeNow, addPeriode } = require('../src/lib/util');
  const resume = require('../src/modules/laporan/resume');
  const sampai = addPeriode(periodeNow(), 1);
  const bulan = await resume.data('2025-01', sampai);
  const total = (await ledger.saldoDana()).reduce((a, d) => a + d.saldo, 0);
  assert.equal(bulan.at(-1).saldoAkhir, total);
  for (let i = 1; i < bulan.length; i++) assert.equal(bulan[i].saldoAwal, bulan[i - 1].saldoAkhir);
  for (const b of bulan) {
    assert.equal(b.jumlah, b.saldoAwal + b.pemasukan.reduce((a, x) => a + x.nominal, 0));
    assert.equal(b.saldoAkhir, b.jumlah - b.totalKeluar);
  }
  assert.ok(bulan.some((b) => b.pemasukan.length), 'ada pemasukan tercatat');
});

test('pengeluaran: saldo dana kurang bisa ditalangi dana lain (tercatat pindah dana)', async () => {
  const s0 = await saldo();
  await ledger.entriManual({ danaId: D.dana.pemb.id, arah: 'MASUK', nominal: 1000000, keterangan: 'modal uji talangan', userId: D.bendahara.id });
  const nominal = s0.SAMPAH + 250000; // sampah pasti kurang 250rb
  const p = await pengeluaran.buat({ danaId: D.dana.sampah.id, kategori: 'Kebersihan', nominal, alasan: 'Gaji petugas', ajukan: true, userId: D.bendahara.id });
  await pengeluaran.putuskan(p.id, { userId: D.ketua.id, setuju: true });
  const f = await prisma.fileUpload.create({ data: { path: 't.jpg', namaAsli: 't.jpg', mime: 'image/jpeg', ukuran: 1, sha256: 't' } });
  await assert.rejects(pengeluaran.bayar(p.id, { userId: D.bendahara.id, buktiFileId: f.id }), /talangi|tidak cukup/i);
  await assert.rejects(pengeluaran.bayar(p.id, { userId: D.bendahara.id, buktiFileId: f.id, talanganDanaId: D.dana.sampah.id }), /berbeda/);
  await pengeluaran.bayar(p.id, { userId: D.bendahara.id, buktiFileId: f.id, talanganDanaId: D.dana.pemb.id });
  const s1 = await saldo();
  assert.equal(s1.SAMPAH, 0);
  assert.equal(s1.PEMBANGUNAN, s0.PEMBANGUNAN + 1000000 - 250000);
  assert.equal((await prisma.pengeluaran.findUnique({ where: { id: p.id } })).status, 'PAID');
  const pindah = await prisma.ledgerEntry.findMany({ where: { sumberTipe: 'PINDAH', keterangan: { contains: p.nomor } } });
  assert.equal(pindah.length, 2); assert.ok(pindah.every((e) => e.nominal === 250000));
});
