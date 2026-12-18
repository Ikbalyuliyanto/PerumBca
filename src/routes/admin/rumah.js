'use strict';
// Rumah, penghuni, status, pengajuan perubahan, impor data.
const express = require('express');
const { z } = require('zod');
const prisma = require('../../lib/prisma');
const { AppError, normWa, isPeriode, periodeNow, rupiah } = require('../../lib/util');
const { audit } = require('../../lib/audit');
const { requirePerm, requireSuperAdmin } = require('../../middleware/auth');
const iuran = require('../../modules/iuran/service');
const impor = require('../../modules/impor/service');
const link = require('../../modules/warga/link');
const akun = require('../../modules/warga/akun');

const r = express.Router();
const id = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new AppError('ID tidak valid', 404); return n; };

r.get('/rumah', requirePerm('rumah.lihat'), async (req, res) => {
  const { blok, kondisi, q, verifikasi } = req.query;
  const periode = periodeNow();
  const rumah = await prisma.rumah.findMany({
    where: {
      ...(blok ? { blok: { kode: blok } } : {}),
      ...(verifikasi ? { verifikasi } : {}),
      ...(q ? { OR: [{ kode: { contains: q, mode: 'insensitive' } }, { penghunian: { some: { selesai: null, nama: { contains: q, mode: 'insensitive' } } } }] } : {}),
    },
    include: { blok: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: 'desc' } }, status: { where: { berlakuMulai: { lte: periode } }, orderBy: { berlakuMulai: 'desc' }, take: 1 } },
  });
  rumah.sort((a, b) => a.blok.urutan - b.blok.urutan || a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, 'id', { numeric: true }));
  const tung = await iuran.tunggakanSemua();
  let list = rumah.map((x) => ({ ...x, kondisi: x.status[0]?.kondisi || 'AKTIF', tunggakan: tung.get(x.id) || { sisa: 0, bulan: 0 } }));
  const counts = { semua: list.length, AKTIF: 0, KOSONG: 0, TIDAK_DITEMPATI: 0, PIHAK_KEDUA: 0, cek: 0, nunggak: 0 };
  for (const x of list) { counts[x.kondisi]++; if (x.verifikasi === 'PERLU_VERIFIKASI') counts.cek++; if (x.tunggakan.sisa) counts.nunggak++; }
  if (kondisi) list = list.filter((x) => x.kondisi === kondisi);
  res.render('admin/rumah-list', { title: 'Data Warga', counts, list, bloks: await prisma.blok.findMany({ orderBy: [{ urutan: 'asc' }, { kode: 'asc' }] }) });
});

r.get('/rumah/baru', requireSuperAdmin, async (req, res) => {
  res.render('admin/rumah-baru', { title: 'Tambah rumah', bloks: await prisma.blok.findMany({ orderBy: { kode: 'asc' } }) });
});

r.post('/rumah/baru', requireSuperAdmin, async (req, res) => {
  const b = z.object({ blok: z.string().trim().min(1).max(10), nomor: z.string().trim().min(1).max(10), kondisi: z.enum(['AKTIF', 'KOSONG', 'TIDAK_DITEMPATI', 'PIHAK_KEDUA']), berlakuMulai: z.string().refine(isPeriode, 'Periode YYYY-MM') }).parse(req.body);
  const blokKode = b.blok.toUpperCase(), nomor = b.nomor.toUpperCase();
  const rumah = await prisma.$transaction(async (tx) => {
    const blok = await tx.blok.upsert({ where: { kode: blokKode }, update: {}, create: { kode: blokKode, urutan: blokKode.charCodeAt(0) } });
    const rm = await tx.rumah.create({ data: { blokId: blok.id, nomor, kode: blokKode + nomor } });
    await tx.statusRumah.create({ data: { rumahId: rm.id, kondisi: b.kondisi, berlakuMulai: b.berlakuMulai, komponenWajib: [], createdById: req.user.id } });
    return rm;
  });
  await akun.lengkapi({ id: rumah.id });
  await audit(req, 'RUMAH_BARU', 'Rumah', rumah.id, b);
  res.redirect(`/admin/rumah/${rumah.id}`);
});

r.get('/rumah/:id', requirePerm('rumah.lihat'), async (req, res) => {
  const rumah = await prisma.rumah.findUnique({
    where: { id: id(req.params.id) },
    include: { blok: true, penghunian: { orderBy: { mulai: 'desc' } }, status: { orderBy: { berlakuMulai: 'desc' } }, users: { include: { user: true } } },
  });
  if (!rumah) throw new AppError('Rumah tidak ditemukan', 404);
  const [tagihan, pembayaran, riwayat, kebijakan, pengajuan] = await Promise.all([
    prisma.tagihan.findMany({ where: { rumahId: rumah.id }, orderBy: { periode: 'desc' }, include: { items: { orderBy: { urutan: 'asc' } }, kebijakan: { include: { komponen: { orderBy: { urutan: 'asc' } } } } }, take: 36 }),
    prisma.pembayaran.findMany({ where: { rumahId: rumah.id }, orderBy: { createdAt: 'desc' }, take: 30 }),
    prisma.riwayatImpor.findMany({ where: { rumahId: rumah.id }, orderBy: { periode: 'asc' } }),
    iuran.kebijakanBerlaku(periodeNow()),
    prisma.pengajuanPerubahan.findMany({ where: { rumahId: rumah.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
  ]);
  const statusKini = await iuran.statusBerlaku(rumah.id, periodeNow());
  res.render('admin/rumah-detail', { title: `Rumah ${rumah.kode}`, rumah, tagihan, pembayaran, riwayat, kebijakan, pengajuan, statusKini, linkWarga: req.can('rumah.kelola') || req.can('pembayaran.input') ? link.urlFor(rumah) : null });
});

// Kirim pesan WA (teks + link) ke penghuni: tagihan (semua tunggakan) atau kuitansi satu pembayaran.
r.post(['/rumah/:id/kirim-tagihan', '/rumah/:id/kirim-tagihan/:tid', '/rumah/:id/kirim-kuitansi/:pid'], requirePerm('wa.kelola'), async (req, res) => {
  const wa = require('../../modules/wa/service');
  const rumahId = id(req.params.id);
  let out;
  if (req.params.pid) {
    const p = await prisma.pembayaran.findFirst({ where: { id: id(req.params.pid), rumahId } });
    if (!p) throw new AppError('Pembayaran tidak ditemukan.', 404);
    out = await wa.kirimKuitansi(p.id);
  } else out = await wa.kirimTagihan(rumahId, req.params.tid ? id(req.params.tid) : null);
  await audit(req, 'WA_KIRIM_' + out.jenis, 'Rumah', rumahId, { pesan: out.pesan?.id, pembayaran: req.params.pid || null });
  const nama = out.jenis === 'TAGIHAN' ? 'Pesan tagihan' : 'Pesan kuitansi';
  if (wa.status().connected) {
    wa.prosesAntrean().catch(() => {});
    req.flash('success', `${nama} sedang dikirim ke WhatsApp penghuni.`);
  } else req.flash('warning', `${nama} masuk antrean, tapi WhatsApp aplikasi belum terhubung. Hubungkan di menu WhatsApp, nanti terkirim otomatis.`);
  const balik = req.get('referer') || '';
  res.redirect((balik.includes('/admin/tagihan') || balik.includes('/admin/bayar')) ? balik : `/admin/rumah/${rumahId}`);
});

r.post('/rumah/:id/penghuni', requirePerm('rumah.kelola'), async (req, res) => {
  const rumahId = id(req.params.id);
  const b = z.object({ nama: z.string().trim().min(1, 'Nama wajib').max(100), noWa: z.string().trim().max(20).optional(), mulai: z.string().optional(), catatan: z.string().max(300).optional() }).parse(req.body);
  const noWa = b.noWa ? normWa(b.noWa) : null;
  if (b.noWa && !noWa) throw new AppError('Nomor WhatsApp tidak valid.');
  const mulai = b.mulai ? new Date(b.mulai) : new Date();
  await prisma.$transaction(async (tx) => {
    await tx.penghunian.updateMany({ where: { rumahId, selesai: null }, data: { selesai: mulai } });
    await tx.penghunian.create({ data: { rumahId, nama: b.nama, noWa, mulai, catatan: b.catatan || null } });
  });
  await audit(req, 'GANTI_PENGHUNI', 'Rumah', rumahId, b);
  req.flash('success', 'Penghuni baru dicatat. Riwayat penghuni lama tetap tersimpan.');
  res.redirect(`/admin/rumah/${rumahId}`);
});

// Koreksi data penghuni aktif (salah ketik / verifikasi hasil impor), bukan ganti penghuni.
r.post('/rumah/:id/penghuni/:pid', requirePerm('rumah.kelola'), async (req, res) => {
  const rumahId = id(req.params.id), pid = id(req.params.pid);
  const b = z.object({ nama: z.string().trim().min(1).max(100), noWa: z.string().trim().max(20).optional(), verifikasi: z.enum(['OK', 'PERLU_VERIFIKASI']) }).parse(req.body);
  const noWa = b.noWa ? normWa(b.noWa) : null;
  if (b.noWa && !noWa) throw new AppError('Nomor WhatsApp tidak valid.');
  const lama = await prisma.penghunian.findFirst({ where: { id: pid, rumahId } });
  if (!lama) throw new AppError('Data penghuni tidak ditemukan', 404);
  await prisma.penghunian.update({ where: { id: pid }, data: { nama: b.nama, noWa, verifikasi: b.verifikasi } });
  await audit(req, 'KOREKSI_PENGHUNI', 'Penghunian', pid, { sebelum: { nama: lama.nama, noWa: lama.noWa }, sesudah: { nama: b.nama, noWa } });
  req.flash('success', 'Data penghuni dikoreksi.');
  res.redirect(`/admin/rumah/${rumahId}`);
});

r.post('/rumah/:id/status', requirePerm('rumah.kelola'), async (req, res) => {
  const rumahId = id(req.params.id);
  const b = z.object({ kondisi: z.enum(['AKTIF', 'KOSONG', 'TIDAK_DITEMPATI', 'PIHAK_KEDUA']), berlakuMulai: z.string().refine(isPeriode, 'Periode YYYY-MM'), catatan: z.string().max(300).optional() }).parse(req.body);
  let komponenWajib = [].concat(req.body.komponenWajib || []).map(String).slice(0, 20);
  if (b.kondisi === 'AKTIF') {
    const keb = await iuran.kebijakanBerlaku(b.berlakuMulai);
    const semua = keb ? keb.komponen.map((k) => k.kode) : [];
    if (!komponenWajib.length) throw new AppError('Rumah berpenghuni minimal ikut satu iuran. Kalau tidak bayar sama sekali, ubah statusnya.');
    if (semua.every((k) => komponenWajib.includes(k))) komponenWajib = []; // ikut semua
  }
  const kondisiLama = (await iuran.statusBerlaku(rumahId, periodeNow())).kondisi;
  await prisma.statusRumah.upsert({
    where: { rumahId_berlakuMulai: { rumahId, berlakuMulai: b.berlakuMulai } },
    update: { kondisi: b.kondisi, komponenWajib, catatan: b.catatan || null, createdById: req.user.id },
    create: { rumahId, kondisi: b.kondisi, berlakuMulai: b.berlakuMulai, komponenWajib, catatan: b.catatan || null, createdById: req.user.id },
  });
  // Tagihan rumah ini yang sudah terlanjur dibuat mulai bulan itu & belum dibayar: dibuat ulang sesuai status baru
  // (mis. rumah ternyata kosong → tunggakannya hilang). Yang sudah ada pembayaran tidak disentuh.
  const lama = await prisma.tagihan.findMany({
    where: { rumahId, periode: { gte: b.berlakuMulai }, status: { not: 'DIBATALKAN' } },
    select: { id: true, periode: true, total: true, terbayar: true, _count: { select: { items: { where: { alokasi: { some: {} } } } } } },
    orderBy: { periode: 'asc' },
  });
  const ulang = lama.filter((t) => t.terbayar === 0 && t._count.items === 0);
  const tetap = lama.filter((t) => !ulang.includes(t));
  if (ulang.length) await prisma.tagihan.deleteMany({ where: { id: { in: ulang.map((t) => t.id) } } });
  // Bulan yang perlu dibuat ulang: yang tadi dihapus + bulan yang sudah ditagihkan ke rumah lain tapi rumah ini
  // belum punya tagihan (mis. dulu kosong, sekarang ditempati lagi).
  const sudahDibuat = await prisma.tagihan.findMany({ where: { periode: { gte: b.berlakuMulai } }, distinct: ['periode'], select: { periode: true } });
  const punyaTetap = new Set(tetap.map((t) => t.periode));
  const periodeUlang = [...new Set([...ulang.map((t) => t.periode), ...sudahDibuat.map((x) => x.periode)])].filter((p) => !punyaTetap.has(p)).sort();
  let sisaBaru = 0;
  const berubah = [];
  for (const p of periodeUlang) {
    await iuran.generateTagihan(p, { rumahIds: [rumahId] });
    const baru = await prisma.tagihan.findFirst({ where: { rumahId, periode: p, status: { not: 'DIBATALKAN' } }, select: { total: true } });
    const lamaT = ulang.find((t) => t.periode === p);
    if ((baru ? baru.total : 0) !== (lamaT ? lamaT.total : 0)) berubah.push(p);
    sisaBaru += baru ? baru.total : 0;
  }
  const sisaLama = ulang.reduce((s, t) => s + t.total, 0);
  await audit(req, 'STATUS_RUMAH', 'Rumah', rumahId, { ...b, komponenWajib, tagihanDisesuaikan: berubah, sebelum: sisaLama, sesudah: sisaBaru });
  let pesan = `Status rumah berlaku mulai ${b.berlakuMulai}.`;
  if (berubah.length) pesan += ` Tagihan ${berubah.join(', ')} disesuaikan: ${rupiah(sisaLama)} → ${rupiah(sisaBaru)}.`;
  if (tetap.length) pesan += ` Tagihan ${tetap.map((t) => t.periode).join(', ')} sudah ada pembayaran, jadi tidak diubah.`;
  const akunAktif = await akun.ikutiStatus(rumahId, kondisiLama);
  if (akunAktif !== null) pesan += akunAktif ? ' Akun rumah ini diaktifkan.' : ' Akun rumah ini dinonaktifkan.';
  req.flash('success', pesan);
  res.redirect(`/admin/rumah/${rumahId}`);
});

r.post('/rumah/:id/verifikasi', requirePerm('rumah.kelola', 'impor.kelola'), async (req, res) => {
  const rumahId = id(req.params.id);
  const v = req.body.verifikasi === 'PERLU_VERIFIKASI' ? 'PERLU_VERIFIKASI' : 'OK';
  await prisma.rumah.update({ where: { id: rumahId }, data: { verifikasi: v, catatan: String(req.body.catatan ?? '').slice(0, 500) || null } });
  await audit(req, 'VERIFIKASI_RUMAH', 'Rumah', rumahId, { verifikasi: v });
  res.redirect(`/admin/rumah/${rumahId}`);
});

r.post('/rumah/:id/cabut-link', requirePerm('rumah.kelola'), async (req, res) => {
  const rumahId = id(req.params.id);
  await prisma.rumah.update({ where: { id: rumahId }, data: { tokenVersi: { increment: 1 } } });
  await audit(req, 'CABUT_LINK', 'Rumah', rumahId);
  req.flash('success', 'Link lama dicabut. Link baru sudah dibuat.');
  res.redirect(`/admin/rumah/${rumahId}`);
});

// Identitas rumah (blok/nomor) hanya Super Admin.
r.post('/rumah/:id/identitas', requireSuperAdmin, async (req, res) => {
  const rumahId = id(req.params.id);
  const b = z.object({ blok: z.string().trim().min(1).max(10), nomor: z.string().trim().min(1).max(10), aktif: z.string().optional() }).parse(req.body);
  const lama = await prisma.rumah.findUnique({ where: { id: rumahId }, include: { blok: true } });
  const blokKode = b.blok.toUpperCase(), nomor = b.nomor.toUpperCase();
  const blok = await prisma.blok.upsert({ where: { kode: blokKode }, update: {}, create: { kode: blokKode, urutan: blokKode.charCodeAt(0) } });
  await prisma.rumah.update({ where: { id: rumahId }, data: { blokId: blok.id, nomor, kode: blokKode + nomor, aktif: b.aktif === 'on' } });
  await audit(req, 'UBAH_IDENTITAS_RUMAH', 'Rumah', rumahId, { sebelum: lama.kode, sesudah: blokKode + nomor, aktif: b.aktif === 'on' });
  req.flash('success', 'Identitas rumah diperbarui.');
  res.redirect(`/admin/rumah/${rumahId}`);
});

module.exports = r;
