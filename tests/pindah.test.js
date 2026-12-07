'use strict';
// Ekspor → server "baru" → impor: semua tabel & file harus kembali persis sama.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { prisma, reset, seedDasar } = require('./helpers');
const password = require('../src/lib/password');
const iuran = require('../src/modules/iuran/service');
const cepat = require('../src/modules/keuangan/bayarCepat');
const pindah = require('../src/modules/pindah/service');
const { UPLOAD_DIR } = require('../src/middleware/upload');

const SANDI = 'sandi-file-123';
const KERJA = path.join(UPLOAD_DIR, '.pindah');
const ISI = Buffer.from([0xff, 0xd8, 1, 2, 3, 0, 255]);
let server, base;

async function potret() {
  const t = (await prisma.$queryRaw`SELECT tablename t FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('_prisma_migrations','session','AuditLog','WaPesan') ORDER BY 1`).map((x) => x.t);
  const out = {};
  for (const n of t) out[n] = (await prisma.$queryRawUnsafe(`SELECT to_jsonb(x)::text j FROM "${n}" x ORDER BY 1`)).map((x) => x.j);
  return out;
}

before(async () => {
  const D = await seedDasar();
  await prisma.user.create({ data: { username: 'lama', nama: 'Super lama', passwordHash: await password.hash('rahasia-lama-1'), isSuperAdmin: true } });
  await prisma.statusRumah.create({ data: { rumahId: D.a2.id, kondisi: 'KOSONG', berlakuMulai: '2026-01', komponenWajib: ['KAS'] } });
  await prisma.penghunian.create({ data: { rumahId: D.a1.id, nama: 'Pak Uji', noWa: '6281234567789' } });
  await iuran.generateTagihan('2026-01');
  await cepat.bayarPilihan(D.a1.id, [{ periode: '2026-01', kode: null }], { userId: D.bendahara.id });
  fs.writeFileSync(path.join(UPLOAD_DIR, 'ujipindah.jpg'), ISI);
  await prisma.fileUpload.create({ data: { path: 'ujipindah.jpg', namaAsli: "nota 'é'\n.jpg", mime: 'image/jpeg', ukuran: ISI.length, sha256: 'x' } });
  await prisma.waPesan.create({ data: { tujuan: '628', jenis: 'UJI', isi: 'antre' } });
  const induk = await prisma.pengeluaran.create({ data: { nomor: 'P1', danaId: D.dana.kas.id, kategori: 'Jalan', nominal: 1, alasan: 'x', dibuatOlehId: D.bendahara.id } });
  await prisma.pengeluaran.create({ data: { nomor: 'P2', danaId: D.dana.kas.id, kategori: 'Tambahan', nominal: 1, alasan: 'x', dibuatOlehId: D.bendahara.id, indukId: induk.id } });
  const { createApp } = require('../src/app');
  await new Promise((ok) => { server = createApp().listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); fs.rmSync(KERJA, { recursive: true, force: true }); fs.rmSync(path.join(UPLOAD_DIR, 'ujipindah.jpg'), { force: true }); await prisma.$disconnect(); });

test('ekspor lalu impor ke server kosong: data & file identik, id lanjut, WA antre tidak terkirim ulang', async () => {
  const awal = await potret();
  const { file } = await pindah.ekspor(SANDI);
  assert.ok(!fs.readFileSync(file).includes('bendahara'), 'isi file terenkripsi');
  await reset();
  fs.rmSync(path.join(UPLOAD_DIR, 'ujipindah.jpg'));
  const h = await pindah.impor(file, SANDI);
  assert.equal(h.cadangan, null);
  assert.deepEqual(await potret(), awal);
  assert.deepEqual(fs.readFileSync(path.join(UPLOAD_DIR, 'ujipindah.jpg')), ISI);
  assert.equal((await prisma.waPesan.findFirst()).status, 'GAGAL');
  const maks = (await prisma.rumah.aggregate({ _max: { id: true } }))._max.id;
  const b = await prisma.blok.findFirst();
  const baru = await prisma.rumah.create({ data: { blokId: b.id, nomor: '9', kode: 'A9' } });
  assert.equal(baru.id, maks + 1);
  // Buku kas tetap append-only setelah impor.
  await assert.rejects(prisma.ledgerEntry.updateMany({ data: { nominal: 1 } }));
  await prisma.rumah.delete({ where: { id: baru.id } });
  fs.rmSync(file);
});

test('password salah, file terpotong, file asing, versi beda: ditolak tanpa mengubah data', async () => {
  const { file } = await pindah.ekspor(SANDI);
  const awal = await potret();
  await assert.rejects(pindah.impor(file, 'password-salah'), /Password file salah/);
  const isi = fs.readFileSync(file);
  fs.writeFileSync(file + '2', isi.subarray(0, isi.length - 40));
  await assert.rejects(pindah.impor(file + '2', SANDI), /rusak/);
  fs.writeFileSync(file + '2', 'bukan file ekspor sama sekali, hanya teks biasa yang panjang');
  await assert.rejects(pindah.impor(file + '2', SANDI), /bukan hasil ekspor/);
  await prisma.$executeRaw`UPDATE "_prisma_migrations" SET migration_name = migration_name || '_x' WHERE migration_name = '0004_pengeluaran_tambahan'`;
  try { await assert.rejects(pindah.impor(file, SANDI), /Versi aplikasi/); } finally {
    await prisma.$executeRaw`UPDATE "_prisma_migrations" SET migration_name = '0004_pengeluaran_tambahan' WHERE migration_name = '0004_pengeluaran_tambahan_x'`;
  }
  assert.deepEqual(await potret(), awal);
});

test('file dari versi lebih lama tetap bisa diimpor', async () => {
  const [m] = await prisma.$queryRaw`SELECT migration_name n FROM "_prisma_migrations" ORDER BY 1 DESC LIMIT 1`;
  await prisma.$executeRaw`UPDATE "_prisma_migrations" SET finished_at = NULL WHERE migration_name = ${m.n}`;
  let file;
  try { ({ file } = await pindah.ekspor(SANDI)); } finally { await prisma.$executeRaw`UPDATE "_prisma_migrations" SET finished_at = now() WHERE migration_name = ${m.n}`; }
  const awal = await potret();
  const h = await pindah.impor(file, SANDI);
  assert.deepEqual(await potret(), awal);
  fs.rmSync(path.join(KERJA, h.cadangan));
});

test('gagal di tengah impor → data lama utuh', async () => {
  await prisma.user.updateMany({ where: { isSuperAdmin: true }, data: { aktif: false } });
  const { file } = await pindah.ekspor(SANDI); // tanpa Super Admin aktif: ditolak setelah semua tabel terisi
  await prisma.user.updateMany({ where: { isSuperAdmin: true }, data: { aktif: true } });
  const awal = await potret();
  await assert.rejects(pindah.impor(file, SANDI), /Super Admin/);
  assert.deepEqual(await potret(), awal);
});

test('lewat web: unduh, impor menimpa data (cadangan dibuat), sesi berakhir, login akun lama; selain Super Admin ditolak', async () => {
  let ck = '';
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: ck } }); for (const c of r.headers.getSetCookie()) if (c.startsWith('bca.sid=')) ck = c.split(';')[0]; return r; };
  const csrf = async (p) => (await (await req(p)).text()).match(/name="_csrf" value="([^"]+)"/)[1];
  const masuk = async (username, pw) => req('/login', { method: 'POST', body: new URLSearchParams({ _csrf: await csrf('/login'), username, password: pw }) });
  await prisma.user.update({ where: { username: 'bendahara' }, data: { passwordHash: await password.hash('rahasia-bend-1') } });
  await masuk('bendahara', 'rahasia-bend-1');
  assert.notEqual((await req('/admin/pindah-data')).status, 200);
  ck = '';
  await masuk('lama', 'rahasia-lama-1');
  const tok = await csrf('/admin/pindah-data');
  const dl = await req('/admin/pindah-data/ekspor', { method: 'POST', body: new URLSearchParams({ _csrf: tok, sandi: SANDI, ulang: SANDI }) });
  assert.equal(dl.status, 200); assert.match(dl.headers.get('content-disposition'), /\.zip/);
  const isi = await dl.arrayBuffer();
  // Isi ZIP: Excel terbaca dengan nomor WA disamarkan; Excel-nya sendiri ditolak untuk impor.
  const zip = await require('jszip').loadAsync(isi);
  const x = await zip.file('1-LIHAT-DATA.xlsx').async('nodebuffer');
  const wb = new (require('exceljs').Workbook)(); await wb.xlsx.load(x);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Ringkasan', 'Warga', 'Iuran 2026', 'Pembayaran', 'Buku Kas', 'Pengeluaran']);
  const teks = JSON.stringify(wb.worksheets.map((w) => w.getSheetValues()));
  assert.match(teks, /Pak Uji/); assert.match(teks, /6281\*+789/); assert.doesNotMatch(teks, /6281234567789/);
  fs.writeFileSync(path.join(KERJA, 'x.xlsx'), x);
  await assert.rejects(pindah.impor(path.join(KERJA, 'x.xlsx'), SANDI), /hanya untuk dilihat/);
  await prisma.dana.create({ data: { kode: 'SETELAH', nama: 'Dibuat setelah ekspor' } });
  const kirim = (t, yakin) => { const f = new FormData(); f.set('_csrf', t); f.set('sandi', SANDI); f.set('yakin', yakin); f.set('file', new Blob([isi]), 'a.zip'); return req('/admin/pindah-data/impor', { method: 'POST', body: f }); };
  await kirim('palsu', 'GANTI'); await kirim(tok, 'tidak');
  assert.ok(await prisma.dana.findUnique({ where: { kode: 'SETELAH' } }));
  const r = await kirim(tok, 'GANTI');
  assert.equal(r.headers.get('location'), '/login?impor=1');
  assert.equal(await prisma.dana.findUnique({ where: { kode: 'SETELAH' } }), null);
  assert.equal(fs.readdirSync(KERJA).filter((x) => x.startsWith('sebelum-impor-')).length, 1);
  assert.equal(fs.readdirSync(KERJA).filter((x) => x.endsWith('.unggah')).length, 0);
  ck = '';
  assert.equal((await masuk('lama', 'rahasia-lama-1')).status, 302);
});
