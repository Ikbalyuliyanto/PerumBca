'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma, seedDasar, saldo } = require('./helpers');
const cepat = require('../src/modules/keuangan/bayarCepat');

let D;
before(async () => { D = await seedDasar(); });
after(() => prisma.$disconnect());

test('bayar semua: tagihan dibuat otomatis dan semua jenis iuran lunas', async () => {
  const out = await cepat.bayarPilihan(D.a1.id, [{ periode: '2026-12', kode: null }], { userId: D.bendahara.id });
  assert.equal(out.pembayaran.nominal, 50000);
  const t = await prisma.tagihan.findUnique({ where: { rumahId_periode: { rumahId: D.a1.id, periode: '2026-12' } } });
  assert.equal(t.status, 'LUNAS');
  assert.deepEqual(await saldo(), { PEMBANGUNAN: 20000, KAS: 10000, SAMPAH: 20000 });
  // bayar lagi → sudah lunas, tidak ada pembayaran baru
  assert.equal(await cepat.bayarPilihan(D.a1.id, [{ periode: '2026-12', kode: null }], { userId: D.bendahara.id }), null);
});

test('bayar pilihan: hanya iuran yang dicentang, lintas bulan', async () => {
  const out = await cepat.bayarPilihan(D.a2.id, [{ periode: '2026-11', kode: 'SAMPAH' }, { periode: '2026-12', kode: 'SAMPAH' }, { periode: '2026-12', kode: 'KAS' }], { userId: D.bendahara.id });
  assert.equal(out.pembayaran.nominal, 50000);
  const nov = await prisma.tagihan.findUnique({ where: { rumahId_periode: { rumahId: D.a2.id, periode: '2026-11' } }, include: { items: true } });
  assert.equal(nov.status, 'SEBAGIAN');
  assert.equal(nov.items.find((i) => i.kodeKomponen === 'SAMPAH').terbayar, 20000);
  assert.equal(nov.items.find((i) => i.kodeKomponen === 'PEMBANGUNAN').terbayar, 0);
});

test('ringkasan bulan menampilkan status per jenis iuran', async () => {
  const r = await cepat.ringkasanBulan('2026-11');
  const a2 = r.rumah.find((x) => x.kode === 'A2');
  assert.equal(a2.per.SAMPAH, 'LUNAS');
  assert.equal(a2.per.PEMBANGUNAN, 'BELUM');
  assert.equal(a2.sisa, 30000);
});

test("komponenWajib: penghuni bisa dikecualikan dari iuran tertentu", () => {
  const iuran = require("../src/modules/iuran/service");
  const k = [{ kode: "KAS" }, { kode: "SAMPAH" }];
  assert.deepEqual(iuran.komponenWajib({ kondisi: "AKTIF", komponenWajib: [] }, k).map((x) => x.kode), ["KAS", "SAMPAH"]);
  assert.deepEqual(iuran.komponenWajib({ kondisi: "AKTIF", komponenWajib: ["KAS"] }, k).map((x) => x.kode), ["KAS"]);
  assert.deepEqual(iuran.komponenWajib({ kondisi: "KOSONG", komponenWajib: [] }, k), []);
});

test('cara bayar: default tunai, bisa transfer (langsung diposting), selain itu ditolak', async () => {
  const t = await cepat.bayarPilihan(D.a2.id, [{ periode: '2026-10', kode: null }], { userId: D.bendahara.id });
  assert.equal(t.pembayaran.metode, 'TUNAI');
  const s0 = await saldo();
  const x = await cepat.bayarPilihan(D.a2.id, [{ periode: '2026-11', kode: null }], { userId: D.bendahara.id, metode: 'TRANSFER' });
  assert.equal(x.pembayaran.metode, 'TRANSFER');
  assert.equal((await prisma.pembayaran.findUnique({ where: { id: x.pembayaran.id } })).status, 'DIPOSTING');
  const s1 = await saldo();
  assert.ok(Object.keys(s1).reduce((a, k) => a + s1[k] - s0[k], 0) === x.pembayaran.nominal, 'masuk buku kas');
  await assert.rejects(cepat.bayarPilihan(D.a2.id, [{ periode: '2026-09', kode: null }], { userId: D.bendahara.id, metode: 'QRIS' }), /Cara bayar/);
});

test('kirim WA dari detail rumah: pesan teks tagihan & kuitansi (dengan link)', async () => {
  const wa = require('../src/modules/wa/service');
  const iuran = require('../src/modules/iuran/service');
  const b1 = await prisma.rumah.create({ data: { blokId: D.a1.blokId, nomor: '91', kode: 'A91' } });
  await assert.rejects(wa.kirimTagihan(b1.id), /nomor WhatsApp/);
  await prisma.penghunian.create({ data: { rumahId: b1.id, nama: 'Pak Uji', noWa: '081234567891', mulai: new Date('2026-01-01') } });
  await assert.rejects(wa.kirimTagihan(b1.id), /tidak punya tunggakan/);
  await iuran.generateTagihan('2026-08');
  const t = await wa.kirimTagihan(b1.id);
  assert.equal(t.jenis, 'TAGIHAN');
  assert.equal(t.pesan.lampiran, null);
  assert.match(t.pesan.isi, /Periode: Agustus 2026\n[^]*Total: Rp50\.000/); assert.match(t.pesan.isi, /\/r\//);
  await iuran.generateTagihan('2026-07');
  const jul = await prisma.tagihan.findFirst({ where: { rumahId: b1.id, periode: '2026-07' } });
  const satu = await wa.kirimTagihan(b1.id, jul.id);
  assert.match(satu.pesan.isi, /Periode: Juli 2026\n[^]*Total: Rp50\.000/); assert.doesNotMatch(satu.pesan.isi, /Agustus/);
  await cepat.bayarPilihan(b1.id, [{ periode: '2026-07', kode: null }], { userId: D.bendahara.id });
  await assert.rejects(wa.kirimTagihan(b1.id, jul.id), /sudah lunas/);
  const bp = await cepat.bayarPilihan(b1.id, [{ periode: '2026-08', kode: null }], { userId: D.bendahara.id, metode: 'TRANSFER' });
  const k = await wa.kirimKuitansi(bp.pembayaran.id);
  assert.equal(k.jenis, 'KUITANSI');
  assert.match(k.pesan.isi, /LUNAS\* s\.d\. Agustus 2026/);
  assert.match(k.pesan.isi, new RegExp(`/kuitansi/${bp.pembayaran.id}\\n\\n_Pesan`));
  await prisma.waPesan.deleteMany({ where: { rumahId: b1.id } });
});
