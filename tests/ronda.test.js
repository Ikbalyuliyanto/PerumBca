'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma, reset } = require('./helpers');
const ronda = require('../src/modules/ronda/service');

let A; // anggota
let J; // jadwal
before(async () => {
  await reset();
  A = [];
  for (let i = 1; i <= 10; i++) A.push(await prisma.rondaAnggota.create({ data: { nama: `W${i}`, penasihat: i > 8 } }));
});
after(() => prisma.$disconnect());

const tahunDepan = new Date().getUTCFullYear() + 1;

test('acak: regu rata, penasihat tidak piket, tanggal Sabtu bergiliran', async () => {
  J = await ronda.buatAcak({ mulai: `${tahunDepan}-01-01`, selesai: `${tahunDepan}-03-31`, hari: 6, jumlahRegu: 2 }, A.map((a) => a.id), null);
  const d = await ronda.detail(J.id);
  assert.equal(d.regu.length, 2);
  for (const r of d.regu) {
    assert.equal(r.anggota.filter((x) => x.peran === 'KETUA').length, 1);
    assert.equal(r.anggota.filter((x) => x.peran === 'PENASIHAT').length, 1);
    assert.equal(r.anggota.length, 5);
  }
  assert.ok(d.shift.every((s) => s.tanggal.getUTCDay() === 6));
  assert.ok(d.shift.every((s, i) => s.reguId === d.regu[i % 2].id));
  assert.ok(d.shift.every((s) => s.tugas.length === 4)); // penasihat tidak ikut
  const penasihat = new Set(A.filter((a) => a.penasihat).map((a) => a.id));
  assert.ok(d.shift.every((s) => s.tugas.every((t) => !penasihat.has(t.anggotaId))));
});

test('tukar ke satu regu: yang pertama menerima menang, yang lain batal', async () => {
  await prisma.rondaJadwal.update({ where: { id: J.id }, data: { status: 'TERKUNCI' } });
  const d = await ronda.detail(J.id);
  const [s1, s2] = d.shift; // malam regu 1 & regu 2
  const peminta = await prisma.rondaAnggota.findUnique({ where: { id: s1.tugas[0].anggotaId } });
  const { tukar, penerimaIds } = await ronda.mintaTukar(peminta, { dariTugasId: s1.tugas[0].id, keShiftId: s2.id, keAnggotaId: '' });
  assert.equal(penerimaIds.length, 4);
  const [b, c] = await prisma.rondaAnggota.findMany({ where: { id: { in: penerimaIds.slice(0, 2) } } });
  await ronda.terimaTukar(tukar.id, b);
  await assert.rejects(() => ronda.terimaTukar(tukar.id, c), /sudah tidak berlaku/);
  const tugasS1 = await prisma.rondaTugas.findMany({ where: { shiftId: s1.id } });
  const tugasS2 = await prisma.rondaTugas.findMany({ where: { shiftId: s2.id } });
  assert.ok(tugasS1.some((t) => t.anggotaId === b.id));
  assert.ok(tugasS2.some((t) => t.anggotaId === peminta.id));
  assert.ok(!tugasS1.some((t) => t.anggotaId === peminta.id));
  // Halaman c tidak lagi menampilkan permintaan itu
  const hc = await ronda.halamanAnggota(c);
  assert.ok(!hc.masuk.some((m) => m.id === tukar.id));
});

test('permintaan lain dari jadwal yang sama otomatis batal setelah bertukar', async () => {
  const d = await ronda.detail(J.id);
  const [, , s3, s4] = d.shift; // regu 1 & regu 2 minggu berikutnya
  const pem = await prisma.rondaAnggota.findUnique({ where: { id: s3.tugas[0].anggotaId } });
  const t1 = (await ronda.mintaTukar(pem, { dariTugasId: s3.tugas[0].id, keShiftId: s4.id, keAnggotaId: String(s4.tugas[0].anggotaId) })).tukar;
  const t2 = (await ronda.mintaTukar(pem, { dariTugasId: s3.tugas[0].id, keShiftId: s4.id, keAnggotaId: String(s4.tugas[1].anggotaId) })).tukar;
  const x = await prisma.rondaAnggota.findUnique({ where: { id: s4.tugas[0].anggotaId } });
  const y = await prisma.rondaAnggota.findUnique({ where: { id: s4.tugas[1].anggotaId } });
  await assert.rejects(() => ronda.terimaTukar(t1.id, y), /bukan untuk Anda/);
  await ronda.terimaTukar(t1.id, x);
  assert.equal((await prisma.rondaTukar.findUnique({ where: { id: t2.id } })).status, 'BATAL');
  await assert.rejects(() => ronda.terimaTukar(t2.id, y), /sudah tidak berlaku/);
});

test('jadwal draft tidak bisa ditukar; terkunci tidak bisa diacak ulang', async () => {
  await assert.rejects(() => ronda.acakUlang(J.id), /sudah disimpan/);
  const D = await ronda.buatAcak({ mulai: `${tahunDepan}-05-01`, selesai: `${tahunDepan}-05-31`, hari: 6, jumlahRegu: 2 }, A.map((a) => a.id), null);
  const d = await ronda.detail(D.id);
  const pem = await prisma.rondaAnggota.findUnique({ where: { id: d.shift[0].tugas[0].anggotaId } });
  await assert.rejects(() => ronda.mintaTukar(pem, { dariTugasId: d.shift[0].tugas[0].id, keShiftId: d.shift[1].id }), /belum disimpan/);
  await ronda.acakUlang(D.id);
  const d2 = await ronda.detail(D.id);
  assert.equal(d2.shift.length, d.shift.length);
});

test('bolehUbah: draft = sekretaris, terkunci = superadmin saja', () => {
  const sek = { isSuperAdmin: false, perms: new Set(['ronda.kelola']) };
  const sa = { isSuperAdmin: true, perms: new Set() };
  assert.equal(ronda.bolehUbah({ status: 'DRAFT' }, sek), true);
  assert.equal(ronda.bolehUbah({ status: 'TERKUNCI' }, sek), false);
  assert.equal(ronda.bolehUbah({ status: 'TERKUNCI' }, sa), true);
});
