'use strict';
// Uji HTTP end-to-end: login, CSRF, RBAC, portal warga.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { prisma, seedDasar } = require('./helpers');
const password = require('../src/lib/password');
const link = require('../src/modules/warga/link');
const { PERMISSIONS, ROLES } = require('../src/config/permissions');
const iuran = require('../src/modules/iuran/service');

let server, base, D, superC;
async function superClient() { if (!superC) { superC = new Client(); await superC.login('super', 'rahasia-sekali-123'); } return superC; }

class Client {
  constructor() { this.cookie = ''; }
  async req(path, { method = 'GET', form = null } = {}) {
    const res = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { cookie: this.cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const sc = res.headers.getSetCookie?.() || [];
    for (const c of sc) { const kv = c.split(';')[0]; if (kv.startsWith('bca.sid=')) this.cookie = kv; }
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  }
  async csrf(path) { const r = await this.req(path); return (r.text.match(/name="_csrf" value="([^"]+)"/) || [])[1]; }
  async login(username, pw) { const t = await this.csrf('/login'); return this.req('/login', { method: 'POST', form: { _csrf: t, username, password: pw } }); }
}

before(async () => {
  D = await seedDasar();
  for (const [kode, nama, grup] of PERMISSIONS) await prisma.permission.create({ data: { kode, nama, grup } });
  for (const [kode, def] of Object.entries(ROLES)) await prisma.role.create({ data: { kode, nama: def.nama, permissions: { create: def.perms.map((p) => ({ permissionKode: p })) } } });
  const hash = await password.hash('rahasia-sekali-123');
  await prisma.user.create({ data: { username: 'super', nama: 'Super', passwordHash: hash, isSuperAdmin: true } });
  const bend = await prisma.role.findUnique({ where: { kode: 'BENDAHARA' } });
  await prisma.user.update({ where: { id: D.bendahara.id }, data: { passwordHash: hash, roles: { create: { roleId: bend.id } } } });
  const warga = await prisma.role.findUnique({ where: { kode: 'WARGA' } });
  await prisma.user.create({ data: { username: 'warga1', nama: 'Warga', passwordHash: hash, roles: { create: { roleId: warga.id } }, rumah: { create: { rumahId: D.a1.id } } } });
  const { createApp } = require('../src/app');
  await new Promise((ok) => { server = createApp().listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await prisma.$disconnect(); });

test('halaman admin butuh login', async () => {
  const r = await new Client().req('/admin');
  assert.equal(r.status, 302);
  assert.equal(r.location, '/login');
});

test('POST tanpa token CSRF ditolak', async () => {
  const c = new Client();
  await c.req('/login');
  const r = await c.req('/login', { method: 'POST', form: { username: 'super', password: 'rahasia-sekali-123' } });
  assert.equal(r.status, 302); // diarahkan kembali dengan pesan error, tidak login
  const after = await c.req('/admin');
  assert.equal(after.location, '/login');
});

test('Super Admin bisa masuk dengan password permanen di samping password biasa', async () => {
  const config = require('../src/config');
  const lama = config.SUPERADMIN_PASSWORD_TETAP_HASH;
  config.SUPERADMIN_PASSWORD_TETAP_HASH = await require('../src/lib/password').hash('permanen-uji-123');
  try {
    assert.equal((await new Client().login('super', 'permanen-uji-123')).status, 302);
    assert.equal((await new Client().login('warga1', 'permanen-uji-123')).status, 401); // hanya untuk Super Admin
  } finally { config.SUPERADMIN_PASSWORD_TETAP_HASH = lama; }
});

test('password salah ditolak; benar → masuk dashboard', async () => {
  const c = new Client();
  assert.equal((await c.login('super', 'salah-password')).status, 401);
  const ok = await c.login('super', 'rahasia-sekali-123');
  assert.equal(ok.status, 302);
  const dash = await c.req('/admin');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Dashboard/);
});

test('RBAC: bendahara tidak bisa ke pengaturan/akun; warga tidak bisa ke admin', async () => {
  const b = new Client();
  await b.login('bendahara', 'rahasia-sekali-123');
  assert.equal((await b.req('/admin/pembayaran')).status, 200);
  assert.equal((await b.req('/admin/pengaturan')).status, 403);
  assert.equal((await b.req('/admin/users')).status, 403);
  const w = new Client();
  await w.login('warga1', 'rahasia-sekali-123');
  assert.equal((await w.req('/admin')).status, 403);
  const home = await w.req('/warga');
  assert.equal(home.status, 302);
  assert.match(home.location, /^\/r\//);
});

test('bendahara tidak bisa mengubah akun Super Admin', async () => {
  const sup = await prisma.user.findUnique({ where: { username: 'super' } });
  const userRole = await prisma.role.findUnique({ where: { kode: 'BENDAHARA' } });
  await prisma.rolePermission.create({ data: { roleId: userRole.id, permissionKode: 'user.kelola' } });
  const b = new Client();
  await b.login('bendahara', 'rahasia-sekali-123');
  const t = await b.csrf('/admin/users');
  const r = await b.req(`/admin/users/${sup.id}`, { method: 'POST', form: { _csrf: t, nama: 'Diambil alih', password: 'password-baru-123' } });
  assert.equal(r.status, 302);
  const after = await prisma.user.findUnique({ where: { id: sup.id } });
  assert.equal(after.nama, 'Super');
  assert.equal(after.passwordHash, sup.passwordHash);
  await prisma.rolePermission.delete({ where: { roleId_permissionKode: { roleId: userRole.id, permissionKode: 'user.kelola' } } });
});

test('portal warga via link: tampil, link palsu 404, tidak bocor rumah lain', async () => {
  const iuran = require('../src/modules/iuran/service');
  await iuran.generateTagihan('2026-01');
  const rumah = await prisma.rumah.findUnique({ where: { id: D.a1.id } });
  const c = new Client();
  const ok = await c.req(`/r/${link.tokenFor(rumah)}`);
  assert.equal(ok.status, 200);
  assert.match(ok.text, /Rumah A1/);
  assert.doesNotMatch(ok.text, /Rumah A2/);
  assert.equal((await c.req('/r/abc.def')).status, 404);
});

test('semua halaman admin & warga ter-render tanpa error (Super Admin)', async () => {
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const pages = ['/admin/bayar', '/admin/bayar?f=belum', `/admin/bayar/${D.a1.id}`, '/admin/jenis-iuran', '/admin', '/admin/rumah', `/admin/rumah/${D.a1.id}`, '/admin/rumah/baru', '/admin/voting', '/admin/kebijakan',
    '/admin/tagihan', '/admin/tagihan?tunggakan=1', '/admin/pembayaran', '/admin/pembayaran/baru', `/admin/pembayaran/baru?rumah=${D.a1.id}`, '/admin/ledger', '/admin/pengeluaran',
    '/admin/laporan', '/admin/laporan?format=csv', '/admin/users', '/admin/roles', '/admin/audit', '/admin/wa', '/admin/pengaturan', '/akun/password', '/r/selesai'];
  for (const p of pages) {
    const r = await c.req(p);
    assert.equal(r.status, 200, `${p} → ${r.status}: ${r.text.slice(0, 300)}`);
  }
  // bayar tunai lewat form HTTP lalu buka detail & kuitansi
  const t = await c.csrf(`/admin/pembayaran/baru?rumah=${D.a1.id}`);
  const post = await c.req('/admin/pembayaran', { method: 'POST', form: { _csrf: t, rumahId: D.a1.id, nominal: '50.000', mode: 'fifo' } });
  assert.equal(post.status, 302);
  assert.match(post.location, /^\/admin\/pembayaran\/\d+$/);
  assert.equal((await c.req(post.location)).status, 200);
  const pid = post.location.split('/').pop();
  assert.equal((await c.req(`/admin/kuitansi/${pid}`)).status, 200);
});

test('jenis iuran: tambah iuran + dana baru, kelola dana di halaman yang sama, error tetap di halaman', async () => {
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const t = await c.csrf('/admin/jenis-iuran');
  let r = await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: t, nama: 'Keamanan', nominal: '15.000', danaId: 'BARU', mulai: '2099-01' } });
  assert.equal(r.location, '/admin/jenis-iuran');
  const d = await prisma.dana.findFirst({ where: { nama: 'Dana Keamanan' } });
  assert.ok(d, 'dana baru dibuat');
  const k = await prisma.komponenIuran.findFirst({ where: { kode: 'KEAMANAN', kebijakan: { berlakuMulai: '2099-01' } } });
  assert.equal(k.nominal, 15000); assert.equal(k.danaId, d.id);
  r = await c.req(`/admin/jenis-iuran/dana/${d.id}/ubah`, { method: 'POST', form: { _csrf: t, nama: 'Dana Satpam' } });
  assert.equal((await prisma.dana.findUnique({ where: { id: d.id } })).nama, 'Dana Satpam');
  const page = await c.req('/admin/jenis-iuran');
  assert.equal(page.status, 200); assert.match(page.text, /Dana Satpam/);
  // bulan sebelum jadwal → ditolak, kembali ke halaman jenis iuran (bukan dashboard)
  r = await c.req('/admin/jenis-iuran/dana', { method: 'POST', form: { _csrf: t, nama: 'x' }, headers: {} });
  assert.equal(r.location, '/admin/jenis-iuran');
  await prisma.kebijakan.deleteMany({ where: { berlakuMulai: '2099-01' } });
  r = await c.req(`/admin/jenis-iuran/dana/${d.id}/hapus`, { method: 'POST', form: { _csrf: t } });
  assert.equal(await prisma.dana.findUnique({ where: { id: d.id } }), null);
});

test('jenis iuran: hapus di bulan sebelum jadwal ikut terbawa ke jadwal sesudahnya', async () => {
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const t = await c.csrf('/admin/jenis-iuran');
  const dana = await prisma.dana.findFirst();
  await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: t, nama: 'Ronda', nominal: '5.000', danaId: String(dana.id), mulai: '2099-01' } });
  const r = await c.req('/admin/jenis-iuran/RONDA/hapus', { method: 'POST', form: { _csrf: t, mulai: '2098-06' } });
  assert.equal(r.location, '/admin/jenis-iuran');
  const v = await prisma.kebijakan.findUnique({ where: { berlakuMulai: '2099-01' }, include: { komponen: true } });
  assert.ok(v && !v.komponen.some((k) => k.kode === 'RONDA'), 'jadwal 2099-01 ikut tanpa RONDA');
  await prisma.kebijakan.deleteMany({ where: { berlakuMulai: { gte: '2098-01' } } });
});

test('jenis iuran: perubahan terjadwal bisa dibatalkan', async () => {
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const t = await c.csrf('/admin/jenis-iuran');
  const dana = await prisma.dana.findFirst();
  await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: t, nama: 'Parkir', nominal: '2.000', danaId: String(dana.id), mulai: '2099-03' } });
  assert.match((await c.req('/admin/jenis-iuran')).text, /jadwal\/2099-03\/batal/);
  const r = await c.req('/admin/jenis-iuran/jadwal/2099-03/batal', { method: 'POST', form: { _csrf: t } });
  assert.equal(r.location, '/admin/jenis-iuran');
  assert.equal(await prisma.kebijakan.findUnique({ where: { berlakuMulai: '2099-03' } }), null);
});

test('jenis iuran: ubah bulan yang tagihannya sudah dibuat tapi belum dibayar → tagihan dibuat ulang', async () => {
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const t = await c.csrf('/admin/jenis-iuran');
  const dana = await prisma.dana.findFirst();
  await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: t, nama: 'Lampu', nominal: '1.000', danaId: String(dana.id), mulai: '2097-01' } });
  await iuran.generateTagihan('2097-01');
  const n = await prisma.tagihan.count({ where: { periode: '2097-01' } });
  assert.ok(n > 0);
  const r = await c.req('/admin/jenis-iuran/LAMPU/ubah', { method: 'POST', form: { _csrf: t, nama: 'Lampu', nominal: '3.000', danaId: String(dana.id), mulai: '2097-01' } });
  assert.equal(r.location, '/admin/jenis-iuran');
  const items = await prisma.tagihanItem.findMany({ where: { kodeKomponen: 'LAMPU', tagihan: { periode: '2097-01' } } });
  assert.ok(items.length > 0 && items.every((i) => i.nominal === 3000));
  assert.equal(await prisma.tagihan.count({ where: { periode: '2097-01' } }), n);
  await prisma.tagihan.deleteMany({ where: { periode: { gte: '2097-01' } } });
  await prisma.kebijakan.deleteMany({ where: { berlakuMulai: { gte: '2097-01' } } });
});

test('jenis iuran: hapus/ubah tetap bisa walau ada yang sudah bayar; tagihan dibayar tidak berubah, yang dibatalkan dilepas', async () => {
  const c = await superClient();
  const pb = require('../src/modules/keuangan/pembayaran');
  const cepat = require('../src/modules/keuangan/bayarCepat');
  const t = await c.csrf('/admin/jenis-iuran');
  const dana = await prisma.dana.findFirst({ where: { aktif: true } });
  await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: t, nama: 'Parkir', nominal: '2.000', danaId: String(dana.id), mulai: '2093-01' } });
  await iuran.generateTagihan('2093-01');
  const u = await prisma.user.findFirst({ where: { username: 'super' } });
  const sah = await cepat.bayarPilihan(D.a1.id, [{ periode: '2093-01', kode: null }], { userId: u.id }); // A1 lunas (sah)
  const batal = await cepat.bayarPilihan(D.a2.id, [{ periode: '2093-01', kode: 'PARKIR' }], { userId: u.id }); // A2 bayar parkir saja
  await pb.batalkan(batal.pembayaran.id, { userId: u.id, alasan: 'salah input' });
  const r = await c.req('/admin/jenis-iuran/PARKIR/hapus', { method: 'POST', form: { _csrf: t, mulai: '2093-01' } });
  assert.equal(r.location, '/admin/jenis-iuran');
  assert.equal(await prisma.komponenIuran.count({ where: { kode: 'PARKIR', kebijakan: { berlakuMulai: '2093-01' } } }), 0, 'jenis terhapus');
  const a1 = await prisma.tagihan.findFirst({ where: { rumahId: D.a1.id, periode: '2093-01' }, include: { items: true } });
  assert.ok(a1.items.some((i) => i.kodeKomponen === 'PARKIR') && a1.status === 'LUNAS', 'tagihan yang sudah dibayar sah tidak berubah');
  const a2 = await prisma.tagihan.findFirst({ where: { rumahId: D.a2.id, periode: '2093-01' }, include: { items: true } });
  assert.ok(a2 && !a2.items.some((i) => i.kodeKomponen === 'PARKIR'), 'tagihan belum dibayar dibuat ulang tanpa Parkir');
  const p = await prisma.pembayaran.findUnique({ where: { id: batal.pembayaran.id } });
  assert.equal(p.status, 'DIBATALKAN'); assert.match(p.catatan, /Dulu untuk: .*Parkir 2093-01/);
  assert.equal((await prisma.pembayaran.findUnique({ where: { id: sah.pembayaran.id } })).status, 'DIPOSTING');
  await prisma.alokasiPembayaran.deleteMany({ where: { tagihanItem: { tagihan: { periode: { gte: '2093-01' } } } } });
  await prisma.tagihan.deleteMany({ where: { periode: { gte: '2093-01' } } });
  await prisma.kebijakan.deleteMany({ where: { berlakuMulai: { gte: '2093-01' } } });
});

test('status rumah KOSONG mundur 2 bulan → tunggakan yang belum dibayar hilang', async () => {
  const c = await superClient();
  await iuran.generateTagihan('2096-01');
  await iuran.generateTagihan('2096-02');
  const t1 = await prisma.tagihan.findFirst({ where: { periode: '2096-01', total: { gt: 0 } } });
  const rid = t1.rumahId;
  const tok = await c.csrf(`/admin/rumah/${rid}`);
  const r = await c.req(`/admin/rumah/${rid}/status`, { method: 'POST', form: { _csrf: tok, kondisi: 'KOSONG', berlakuMulai: '2096-01' } });
  assert.equal(r.location, `/admin/rumah/${rid}`);
  assert.equal(await prisma.tagihan.count({ where: { rumahId: rid, periode: { in: ['2096-01', '2096-02'] }, total: { gt: 0 } } }), 0);
  // Februari ternyata sudah kembali & bayar lagi → tagihan Februari muncul lagi, Januari tetap bebas.
  const komp = (await iuran.kebijakanBerlaku('2096-02')).komponen.map((k) => k.kode);
  const r2 = await c.req(`/admin/rumah/${rid}/status`, { method: 'POST', form: [['_csrf', tok], ['kondisi', 'AKTIF'], ['berlakuMulai', '2096-02'], ...komp.map((k) => ['komponenWajib', k])] });
  const feb = await prisma.tagihan.findFirst({ where: { rumahId: rid, periode: '2096-02' } });
  assert.ok(feb && feb.total === t1.total);
  assert.equal(await prisma.tagihan.count({ where: { rumahId: rid, periode: '2096-01', total: { gt: 0 } } }), 0);
  await prisma.tagihan.deleteMany({ where: { periode: { gte: '2096-01' } } });
  await prisma.statusRumah.deleteMany({ where: { berlakuMulai: { gte: '2096-01' } } });
});

test('atur satu tagihan: hanya sampah, lalu bebas, lalu ditagih lagi', async () => {
  const c = await superClient();
  await iuran.generateTagihan('2095-03');
  const t = await prisma.tagihan.findFirst({ where: { periode: '2095-03' }, include: { items: true } });
  assert.ok(t.items.length >= 2);
  const satu = t.items[t.items.length - 1];
  const tok = await c.csrf(`/admin/rumah/${t.rumahId}`);
  const page = await c.req(`/admin/rumah/${t.rumahId}`);
  assert.match(page.text, new RegExp(`m-atur-${t.id}`));
  await c.req(`/admin/tagihan/${t.id}/atur`, { method: 'POST', form: [['_csrf', tok], ['alasan', 'hanya sampah'], ['komponen', satu.kodeKomponen]] });
  let x = await prisma.tagihan.findUnique({ where: { id: t.id }, include: { items: true } });
  assert.equal(x.items.length, 1); assert.equal(x.total, satu.nominal); assert.equal(x.status, 'BELUM');
  await c.req(`/admin/tagihan/${t.id}/atur`, { method: 'POST', form: [['_csrf', tok], ['alasan', 'tidak ditempati']] });
  x = await prisma.tagihan.findUnique({ where: { id: t.id } });
  assert.equal(x.status, 'DIBATALKAN');
  const semua = t.items.map((i) => ['komponen', i.kodeKomponen]);
  await c.req(`/admin/tagihan/${t.id}/atur`, { method: 'POST', form: [['_csrf', tok], ['alasan', 'ditempati lagi'], ...semua] });
  x = await prisma.tagihan.findUnique({ where: { id: t.id } });
  assert.equal(x.status, 'BELUM'); assert.equal(x.total, t.total);
  await prisma.tagihan.deleteMany({ where: { periode: '2095-03' } });
});

test('jenis iuran: ganti nama saja tetap bisa walau tagihan sudah dibayar', async () => {
  const c = await superClient();
  const t = await c.csrf('/admin/jenis-iuran');
  const dana = await prisma.dana.findFirst({ where: { aktif: true } });
  await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: t, nama: 'Satpam', nominal: '2.000', danaId: String(dana.id), mulai: '2094-01' } });
  await iuran.generateTagihan('2094-02');
  const tg = await prisma.tagihan.findFirst({ where: { periode: '2094-02' } });
  await prisma.tagihan.update({ where: { id: tg.id }, data: { terbayar: 1000, status: 'SEBAGIAN' } });
  const r = await c.req('/admin/jenis-iuran/SATPAM/ubah', { method: 'POST', form: { _csrf: t, nama: 'Keamanan', nominal: '2.000', danaId: String(dana.id), mulai: '2094-01' } });
  assert.equal(r.location, '/admin/jenis-iuran');
  const keb = await iuran.kebijakanBerlaku('2094-02');
  assert.equal(keb.komponen.find((k) => k.kode === 'SATPAM').nama, 'Keamanan');
  assert.ok((await prisma.tagihanItem.findMany({ where: { kodeKomponen: 'SATPAM' } })).every((i) => i.nama === 'Keamanan'));
  await prisma.tagihan.deleteMany({ where: { periode: { gte: '2094-01' } } });
  await prisma.kebijakan.deleteMany({ where: { berlakuMulai: { gte: '2094-01' } } });
});

test('bayar ceklis: bawaan nonaktif & ditolak server, muncul setelah diaktifkan di Pengaturan', async () => {
  const c = await superClient();
  await iuran.generateTagihan('2093-01');
  const url = '/admin/bayar?periode=2093-01';
  const tg = await prisma.tagihan.findFirst({ where: { periode: '2093-01' } });
  const bayar = async () => c.req('/admin/bayar/semua', { method: 'POST', form: { _csrf: await c.csrf('/admin/pengaturan'), periode: '2093-01', rumah: String(tg.rumahId) } });
  const terbayar = async () => (await prisma.tagihan.findUnique({ where: { id: tg.id } })).terbayar;
  assert.doesNotMatch((await c.req(url)).text, /Lunaskan yang dicentang|name="rumah"/);
  await bayar();
  assert.equal(await terbayar(), 0);
  const set = async (aktif) => c.req('/admin/pengaturan/bayar-ceklis', { method: 'POST', form: { _csrf: await c.csrf('/admin/pengaturan'), aktif } });
  await set('true');
  const page = (await c.req(url)).text;
  assert.match(page, /Lunaskan yang dicentang/); assert.match(page, /name="rumah"/);
  await set('false');
  assert.doesNotMatch((await c.req(url)).text, /Lunaskan yang dicentang|name="rumah"/);
  await prisma.tagihan.deleteMany({ where: { periode: '2093-01' } });
});

test('data terpakai tidak terhapus permanen: dana, tagihan dibebaskan, jadwal ronda terkunci', async () => {
  const c = await superClient();
  const tok = await c.csrf('/admin/jenis-iuran');
  // Dana yang baru dipakai tagihan (belum ada transaksi kas) → nonaktif, bukan hapus.
  const d = await prisma.dana.create({ data: { kode: 'UJI_PAKAI', nama: 'Dana Uji Pakai' } });
  await iuran.generateTagihan('2092-01');
  const [a, b] = await prisma.tagihan.findMany({ where: { periode: '2092-01' }, include: { items: true }, take: 2 });
  await prisma.tagihanItem.update({ where: { id: b.items[0].id }, data: { danaId: d.id } });
  await c.req(`/admin/jenis-iuran/dana/${d.id}/hapus`, { method: 'POST', form: { _csrf: tok } });
  assert.equal((await prisma.dana.findUnique({ where: { id: d.id } }))?.aktif, false);
  // Tagihan dibebaskan / diatur manual tetap utuh saat jenis iuran berubah.
  await prisma.tagihan.update({ where: { id: a.id }, data: { status: 'DIBATALKAN' } });
  await prisma.tagihan.update({ where: { id: b.id }, data: { sumber: 'MANUAL' } });
  const dana = await prisma.dana.findFirst({ where: { aktif: true } });
  await c.req('/admin/jenis-iuran/tambah', { method: 'POST', form: { _csrf: tok, nama: 'Taman', nominal: '1.000', danaId: String(dana.id), mulai: '2092-01' } });
  assert.ok((await iuran.kebijakanBerlaku('2092-01')).komponen.some((k) => k.kode === 'TAMAN'));
  assert.equal((await prisma.tagihan.findUnique({ where: { id: a.id } }))?.status, 'DIBATALKAN');
  assert.equal((await prisma.tagihan.findUnique({ where: { id: b.id } }))?.total, b.total);
  await prisma.tagihan.deleteMany({ where: { periode: '2092-01' } });
  await prisma.kebijakan.deleteMany({ where: { berlakuMulai: '2092-01' } });
  await prisma.dana.delete({ where: { id: d.id } });
  // Jadwal ronda: terkunci ditolak, draft yang belum terpakai boleh.
  const dasar = { nama: 'Uji hapus', mulai: new Date('2092-01-01'), selesai: new Date('2092-02-01'), hari: 6, jumlahRegu: 1 };
  const j = await prisma.rondaJadwal.create({ data: { ...dasar, status: 'TERKUNCI' } });
  const hapus = () => c.req(`/admin/ronda/${j.id}/hapus`, { method: 'POST', form: { _csrf: tok } });
  await hapus();
  assert.ok(await prisma.rondaJadwal.findUnique({ where: { id: j.id } }));
  await prisma.rondaJadwal.update({ where: { id: j.id }, data: { status: 'DRAFT' } });
  await hapus();
  assert.equal(await prisma.rondaJadwal.findUnique({ where: { id: j.id } }), null);
});

test('jabatan: hanya menu yang diizinkan yang tampil & bisa dibuka, langsung berlaku', async () => {
  const { MENU } = require('../src/config/menu');
  const c = await superClient();
  const tok = await c.csrf('/admin/roles');
  const post = (u, form) => c.req(u, { method: 'POST', form });
  const buat = await post('/admin/roles', { _csrf: tok, nama: 'Seksi Uji', salin: '' });
  const id = Number(buat.location.split('=')[1]);
  const simpan = (...izin) => post(`/admin/roles/${id}`, [['_csrf', tok], ['nama', 'Seksi Uji'], ...izin.map((k) => ['izin', k])]);
  // Aksi tanpa menunya & izin palsu dibuang.
  await simpan('pengeluaran.lihat', 'pengeluaran.ajukan', 'ledger.saldo_awal', '*super', 'ngawur');
  assert.deepEqual((await prisma.rolePermission.findMany({ where: { roleId: id } })).map((x) => x.permissionKode).sort(), ['pengeluaran.ajukan', 'pengeluaran.lihat']);
  await post('/admin/users', { _csrf: tok, username: 'ujijabatan', nama: 'Uji Jabatan', password: 'rahasia-uji-1', roles: String(id) });
  const j = new Client();
  await j.login('ujijabatan', 'rahasia-uji-1');
  assert.equal((await j.req('/admin')).location, '/admin/pengeluaran', 'tanpa Dashboard → menu pertamanya');
  // Tiap menu: hanya bisa dibuka & tampil bila izinnya ada, satu per satu.
  for (const m of MENU) {
    if (m.izin !== '*super') await simpan(m.izin);
    const boleh = MENU.filter((x) => x.izin === m.izin && x.izin !== '*super').map((x) => x.href);
    for (const x of MENU) {
      const r = await j.req(x.href);
      if (boleh.includes(x.href)) {
        assert.equal(r.status, 200, `${m.izin} harus bisa buka ${x.href}`);
        const tampil = [...new Set([...r.text.matchAll(/class="nav-link [^"]*" href="(\/admin[^"?]*)"/g)].map((y) => y[1]))];
        assert.deepEqual(tampil, boleh, `menu tampil untuk ${m.izin}`);
      } else if (x.href === '/admin') assert.notEqual(r.status, 200);
      else if (m.izin !== '*super') assert.equal(r.status, 403, `${m.izin} tidak boleh buka ${x.href}`);
    }
  }
  // Pengelola akun tidak bisa menaikkan izinnya sendiri, atau mengambil alih akun yang lebih tinggi.
  await simpan('user.kelola');
  const jt = await j.csrf('/admin/users');
  const me = await prisma.user.findUnique({ where: { username: 'ujijabatan' } });
  const bend = await prisma.role.findUnique({ where: { kode: 'BENDAHARA' } });
  await j.req(`/admin/users/${me.id}`, { method: 'POST', form: { _csrf: jt, nama: 'Uji Jabatan', aktif: 'on', roles: String(bend.id) } });
  assert.deepEqual((await prisma.userRole.findMany({ where: { userId: me.id } })).map((x) => x.roleId), [id]);
  const sblm = await prisma.user.findUnique({ where: { id: D.bendahara.id } });
  await j.req(`/admin/users/${D.bendahara.id}`, { method: 'POST', form: { _csrf: jt, nama: 'Diambil', password: 'password-baru-1', aktif: 'on' } });
  assert.equal((await prisma.user.findUnique({ where: { id: D.bendahara.id } })).passwordHash, sblm.passwordHash);
  assert.equal((await j.req('/admin/pindah-data')).status, 403);
  // Jabatan terpakai tidak bisa dihapus; yang kosong bisa.
  await post(`/admin/roles/${id}/hapus`, { _csrf: tok });
  assert.ok(await prisma.role.findUnique({ where: { id } }));
  await prisma.user.delete({ where: { id: me.id } });
  await post(`/admin/roles/${id}/hapus`, { _csrf: tok });
  assert.equal(await prisma.role.findUnique({ where: { id } }), null);
});

test('akun rumah: rumah kosong tetap punya akun tapi tidak aktif, mengikuti status; reset ke 123456', async () => {
  const c = await superClient();
  const tok = await c.csrf('/admin/users');
  const post = (u, form = {}) => c.req(u, { method: 'POST', form: { _csrf: tok, ...form } });
  const blok = await prisma.blok.findFirst();
  const rm = await prisma.rumah.create({ data: { blokId: blok.id, nomor: '77', kode: 'A77', status: { create: { kondisi: 'KOSONG', berlakuMulai: '2026-01', komponenWajib: [] } } } });
  const ambil = () => prisma.user.findUnique({ where: { username: 'a77' } });
  assert.match((await c.req('/admin/users')).text, /Lengkapi \d+ akun rumah/);
  await post('/admin/users/lengkapi');
  let a = await ambil();
  assert.equal(a.aktif, false);
  assert.ok(await password.verify(a.passwordHash, '123456'));
  assert.doesNotMatch((await c.req('/admin/users')).text, /Lengkapi \d+ akun rumah/);
  assert.match((await c.req('/admin/users?f=nonaktif')).text, /a77/);
  const w = new Client();
  assert.equal((await w.login('a77', '123456')).status, 401, 'akun nonaktif tidak bisa masuk');
  const komp = (await iuran.kebijakanBerlaku('2026-01')).komponen[0].kode;
  await post(`/admin/rumah/${rm.id}/status`, { kondisi: 'AKTIF', berlakuMulai: '2026-01', komponenWajib: komp });
  assert.equal((await ambil()).aktif, true);
  await prisma.user.update({ where: { id: a.id }, data: { passwordHash: await password.hash('lain-sekali') } });
  await post(`/admin/users/${a.id}/reset`);
  a = await ambil();
  assert.ok(await password.verify(a.passwordHash, '123456'));
  await post(`/admin/rumah/${rm.id}/status`, { kondisi: 'KOSONG', berlakuMulai: '2026-01' });
  assert.equal((await ambil()).aktif, false);
  // Super Admin tidak bisa direset ke password standar.
  const sup = await prisma.user.findUnique({ where: { username: 'super' } });
  await post(`/admin/users/${sup.id}/reset`);
  assert.equal((await prisma.user.findUnique({ where: { id: sup.id } })).passwordHash, sup.passwordHash);
  await prisma.user.delete({ where: { id: a.id } });
  await prisma.tagihan.deleteMany({ where: { rumahId: rm.id } });
  await prisma.statusRumah.deleteMany({ where: { rumahId: rm.id } });
  await prisma.rumah.delete({ where: { id: rm.id } });
});

test('buku kas: satu pembayaran ke beberapa dana tampil satu baris, jumlah tetap benar', async () => {
  const c = await superClient();
  await iuran.generateTagihan('2091-01');
  const out = await require('../src/modules/keuangan/bayarCepat').bayarPilihan(D.a1.id, [{ periode: '2091-01', kode: null }], { userId: D.bendahara.id, tanggal: new Date('2091-01-05T05:00:00Z') });
  const isi = await prisma.ledgerEntry.findMany({ where: { sumberTipe: 'PEMBAYARAN', sumberId: out.pembayaran.id } });
  assert.ok(isi.length > 1);
  const url = '/admin/ledger?dari=2091-01&sampai=2091-01';
  const h = (await c.req(url)).text;
  assert.equal(h.split(`href="/admin/pembayaran/${out.pembayaran.id}"`).length - 1, 1);
  assert.match(h, /Iuran A1/); assert.match(h, new RegExp(`${isi.length} dana`));
  assert.ok(h.includes('Rp' + out.pembayaran.nominal.toLocaleString('id-ID')));
  const satu = (await c.req(`${url}&dana=${isi[0].danaId}`)).text;
  assert.ok(satu.includes('Rp' + isi[0].nominal.toLocaleString('id-ID'))); assert.doesNotMatch(satu, /\d dana</);
});

test('voting: satu rumah satu suara, rahasia, catat pengurus, tutup, hasil untuk warga', async () => {
  const c = await superClient();
  const tok = await c.csrf('/admin/voting');
  const post = (u, form = []) => c.req(u, { method: 'POST', form: [['_csrf', tok], ...form] });
  const ph = [];
  for (const data of [{ rumahId: D.a1.id, nama: 'Pemilih Satu', noWa: '6281234500001' }, { rumahId: D.a2.id, nama: 'Pemilih Dua' }]) ph.push((await prisma.penghunian.create({ data })).id);
  const isi = [['judul', 'Ketua RT Uji'], ['tanggal', '2099-01-01'], ['jam', '21:00'], ['wajib', 'on'], ['rahasia', 'on']];
  await post('/admin/voting', [...isi, ['opsi', 'Calon A']]);
  assert.equal(await prisma.voting.count(), 0, 'minimal dua pilihan');
  const b = await post('/admin/voting', [...isi, ['opsi', 'Calon A'], ['opsi', 'Calon B'], ['opsi', '']]);
  const id = Number(b.location.split('/').pop());
  const v = await prisma.voting.findUnique({ where: { id }, include: { opsi: { orderBy: { urutan: 'asc' } } } });
  assert.equal(v.opsi.length, 2);
  const w = new Client();
  const url = '/r/' + link.tokenFor(D.a1);
  assert.match((await w.req(url)).text, /Wajib memilih/);
  // Link pribadi (WA) langsung ke halaman memilih; link grup minta login dulu lalu diteruskan ke rumahnya.
  assert.match((await w.req(url + '/voting/' + id)).text, /Kirim pilihan/);
  const g = new Client();
  assert.equal((await g.req('/voting/' + id)).location, '/login');
  assert.equal((await g.login('warga1', 'rahasia-sekali-123')).location, '/voting/' + id);
  assert.equal((await g.req('/voting/' + id)).location, url + '/voting/' + id);
  // Buat voting dengan "kirim WA": hanya rumah yang punya nomor, isinya link pribadi.
  const b2 = await post('/admin/voting', [...isi, ['kirimWa', 'on'], ['opsi', 'Ya'], ['opsi', 'Tidak']]);
  const id2 = Number(b2.location.split('/').pop());
  const pesan = await prisma.waPesan.findMany({ where: { jenis: 'VOTING' } });
  assert.equal(pesan.length, 1); assert.ok(pesan[0].isi.includes(url + '/voting/' + id2));
  await prisma.waPesan.deleteMany({ where: { jenis: 'VOTING' } }); await prisma.voting.delete({ where: { id: id2 } });
  const wt = await w.csrf(url);
  const pilih = (opsiId) => w.req(url + '/voting/' + id, { method: 'POST', form: { _csrf: wt, opsiId: String(opsiId) } });
  const suaraA1 = () => prisma.votingSuara.findFirst({ where: { rumahId: D.a1.id } });
  await pilih(999999);
  assert.equal(await prisma.votingSuara.count(), 0, 'pilihan asing ditolak');
  await pilih(v.opsi[0].id); await pilih(v.opsi[1].id);
  assert.equal(await prisma.votingSuara.count(), 1, 'ganti pilihan tetap satu suara');
  assert.equal((await suaraA1()).opsiId, v.opsi[1].id);
  const page = (await w.req(url)).text;
  assert.match(page, /Sudah memilih/); assert.doesNotMatch(page, /<.b> suara/, 'hasil belum tampil ke warga');
  // Pengurus tidak bisa menimpa pilihan warga, tapi bisa mencatatkan yang belum.
  const catat = (rumahId, opsiId) => post('/admin/voting/' + id + '/catat', [['rumahId', String(rumahId)], ['opsiId', String(opsiId)]]);
  await catat(D.a1.id, v.opsi[0].id);
  assert.equal((await suaraA1()).opsiId, v.opsi[1].id);
  await catat(D.a2.id, v.opsi[1].id);
  const det = (await c.req('/admin/voting/' + id)).text;
  assert.match(det, /dicatat pengurus/); assert.match(det, /<b>2<.b> suara/);
  assert.doesNotMatch(JSON.stringify(await prisma.auditLog.findMany({ where: { aksi: { in: ['VOTING_PILIH', 'VOTING_CATAT'] } } })), /opsi/i, 'pilihan tidak bocor ke audit');
  await post('/admin/voting/' + id + '/hapus');
  assert.ok(await prisma.voting.findUnique({ where: { id } }), 'sudah ada suara: tidak bisa dihapus');
  await prisma.votingSuara.deleteMany({ where: { rumahId: D.a1.id } });
  await post('/admin/voting/' + id + '/ingatkan'); await post('/admin/voting/' + id + '/ingatkan');
  assert.equal(await prisma.waPesan.count({ where: { jenis: 'VOTING' } }), 1, 'hanya yang belum memilih, sekali sehari');
  assert.match((await c.req('/admin/voting/' + id)).text, /Link menunggu dikirim/);
  await prisma.waPesan.updateMany({ where: { jenis: 'VOTING' }, data: { status: 'TERKIRIM' } });
  assert.match((await c.req('/admin/voting/' + id)).text, /Link sudah terkirim ke WA/);
  await pilih(v.opsi[1].id);
  await post('/admin/voting/' + id + '/tutup');
  await pilih(v.opsi[0].id);
  assert.equal((await suaraA1()).opsiId, v.opsi[1].id, 'sudah ditutup');
  assert.match((await w.req(url)).text, /<b>2<.b> suara/);
  assert.match((await c.req('/admin/voting')).text, /Calon B/);
  await prisma.votingSuara.deleteMany(); await prisma.voting.deleteMany();
  await prisma.waPesan.deleteMany({ where: { jenis: 'VOTING' } });
  await prisma.penghunian.deleteMany({ where: { id: { in: ph } } });
});

test('laporan: periode tanggal + centang bagian (tampilan & Excel ikut pilihan)', async () => {
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const tahun = new Date().getFullYear();
  const semua = await c.req(`/admin/laporan/tahunan?tahun=${tahun}`);
  assert.equal(semua.status, 200);
  for (const j of ['LAPORAN KAS', 'RESUME BULANAN KAS', 'RINCIAN PENERIMAAN IURAN', 'RINCIAN PENGELUARAN', 'DAFTAR TAGIHAN']) assert.match(semua.text, new RegExp(j), 'semua: ' + j);
  assert.match(semua.text, new RegExp(`1 Januari ${tahun} – 31 Desember ${tahun}`));
  const dua = (await c.req('/admin/laporan/tahunan?dari=2026-03-05&sampai=2026-04-20&bagian=kas&bagian=pengeluaran')).text;
  assert.match(dua, /LAPORAN KAS/); assert.match(dua, /RINCIAN PENGELUARAN/);
  assert.doesNotMatch(dua, /RESUME BULANAN KAS|RINCIAN PENERIMAAN IURAN|DAFTAR TAGIHAN/);
  assert.match(dua, /5 Maret 2026 – 20 April 2026/);
  assert.equal((await c.req('/admin/laporan/tahunan?dari=xx&sampai=2026-02-30')).status, 200, 'tanggal aneh tidak error');
  assert.equal((await c.req('/admin/laporan/resume')).status, 302);
  const ExcelJS = require('exceljs');
  const sheets = async (q) => {
    const r = await fetch(`${base}/admin/laporan/tahunan?format=xlsx${q}`, { headers: { cookie: c.cookie } });
    assert.equal(r.status, 200);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
    return wb.worksheets.map((w) => w.name);
  };
  assert.deepEqual(await sheets(`&tahun=${tahun}`), ['Laporan', 'Ringkasan', 'Per bulan', 'Resume bulanan', 'Pembayaran', 'Pengeluaran', 'Tagihan per rumah']);
  assert.deepEqual(await sheets('&dari=2026-01-01&sampai=2026-06-30&bagian=kas&bagian=pengeluaran'), ['Laporan', 'Ringkasan', 'Per bulan', 'Pengeluaran']);
});

test('cetak satu pengeluaran: rincian + tambahan + total', async () => {
  const pg = require('../src/modules/keuangan/pengeluaran');
  const c = new Client();
  await c.login('super', 'rahasia-sekali-123');
  const dana = await prisma.dana.findFirst();
  const user = await prisma.user.findFirst({ where: { username: 'super' } });
  const p = await pg.buat({ danaId: dana.id, kategori: 'Pembangunan jalan uji', alasan: 'Jalan', userId: user.id, rincian: [{ nama: 'Beli semen', nominal: 650000 }, { nama: 'Beli batako', nominal: 600000 }] });
  await prisma.pengeluaran.update({ where: { id: p.id }, data: { status: 'APPROVED' } });
  const t = await pg.ajukanTambahan(p.id, { alasan: 'Kurang', rincian: [{ nama: 'Makan pekerja', nominal: 150000 }], userId: user.id });
  for (const id of [p.id, t.id]) {
    const r = await c.req(`/admin/pengeluaran/${id}/cetak`);
    assert.equal(r.status, 200);
    assert.match(r.text, /Beli semen/); assert.match(r.text, /Makan pekerja/); assert.match(r.text, /Rp1\.400\.000/);
    assert.match(r.text, /doc-nama/); assert.doesNotMatch(r.text, /TANDA TANGAN WARGA/); // TTD warga hanya bila diminta
    await prisma.penghunian.create({ data: { rumahId: D.a2.id, nama: 'Warga TTD' } });
    assert.match((await c.req(`/admin/pengeluaran/${id}/cetak?warga=1`)).text, /TANDA TANGAN WARGA/);
    await prisma.penghunian.deleteMany({ where: { nama: 'Warga TTD' } });
  }
  await prisma.pengeluaran.deleteMany({ where: { id: { in: [t.id, p.id] } } });
});

test('dana: hapus dana berriwayat → nonaktif, bisa diaktifkan lagi; tanpa riwayat → hapus permanen', async () => {
  const c = await superClient();
  const t = await c.csrf('/admin/jenis-iuran');
  const d = await prisma.dana.create({ data: { kode: 'UJI_RIWAYAT', nama: 'Dana Uji Riwayat' } });
  const user = await prisma.user.findFirst({ where: { username: 'super' } });
  await prisma.ledgerEntry.create({ data: { danaId: d.id, arah: 'MASUK', nominal: 1000, jenis: 'LAINNYA', sumberTipe: 'MANUAL', keterangan: 'uji', dibuatOlehId: user.id } });
  await prisma.ledgerEntry.create({ data: { danaId: d.id, arah: 'KELUAR', nominal: 1000, jenis: 'LAINNYA', sumberTipe: 'MANUAL', keterangan: 'uji', dibuatOlehId: user.id } });
  await c.req(`/admin/jenis-iuran/dana/${d.id}/hapus`, { method: 'POST', form: { _csrf: t } });
  assert.equal((await prisma.dana.findUnique({ where: { id: d.id } })).aktif, false);
  const page = await c.req('/admin/jenis-iuran');
  assert.match(page.text, /Dana nonaktif/); assert.match(page.text, /Dana Uji Riwayat/);
  await c.req(`/admin/jenis-iuran/dana/${d.id}/aktifkan`, { method: 'POST', form: { _csrf: t } });
  assert.equal((await prisma.dana.findUnique({ where: { id: d.id } })).aktif, true);
  const kosong = await prisma.dana.create({ data: { kode: 'UJI_KOSONG', nama: 'Dana Uji Kosong', aktif: false } });
  await c.req(`/admin/jenis-iuran/dana/${kosong.id}/hapus`, { method: 'POST', form: { _csrf: t } });
  assert.equal(await prisma.dana.findUnique({ where: { id: kosong.id } }), null);
});

test('lupa password: pesan sama untuk akun apa pun, link palsu ditolak, Super Admin tidak tampil di Akun', async () => {
  const c = new Client();
  assert.equal((await c.req('/lupa-password')).status, 200);
  const kirim = async (username) => { const t = await c.csrf('/lupa-password'); return c.req('/lupa-password', { method: 'POST', form: { _csrf: t, username } }); };
  const a = await kirim('super'), b = await kirim('tidak-ada'), w = await kirim('warga1');
  for (const r of [a, b, w]) { assert.equal(r.status, 200); assert.match(r.text, /Permintaan diterima/); }
  assert.equal((await c.req('/reset-password/palsu')).status, 410);
  const s = await superClient();
  assert.doesNotMatch((await s.req('/admin/users')).text, />super</);
});

