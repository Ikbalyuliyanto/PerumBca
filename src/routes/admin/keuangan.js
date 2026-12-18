'use strict';
// Pembayaran, kuitansi, buku kas, pengeluaran, laporan.
const express = require('express');
const { dataKuitansi } = require('../../modules/keuangan/kuitansi');
const { z } = require('zod');
const prisma = require('../../lib/prisma');
const settings = require('../../lib/settings');
const { AppError, isPeriode, periodeNow, addPeriode, rupiah } = require('../../lib/util');
const { audit } = require('../../lib/audit');
const { requirePerm, requireSuperAdmin } = require('../../middleware/auth');
const { upload, saveFile } = require('../../middleware/upload');
const { verifyCsrf } = require('../../middleware/csrf');
const iuran = require('../../modules/iuran/service');
const bayar = require('../../modules/keuangan/pembayaran');
const ledger = require('../../modules/keuangan/ledger');
const pengeluaran = require('../../modules/keuangan/pengeluaran');
const wa = require('../../modules/wa/service');

const r = express.Router();
const num = (v) => Number(String(v ?? '').replace(/\D/g, ''));
const tgl = (v) => (v ? new Date(`${v}T12:00:00+07:00`) : undefined);

/** Alokasi manual dari form: alok[<tagihanItemId>] = nominal. */
function alokasiDariForm(body) {
  if (body.mode !== 'manual' || !body.alok) return null;
  return Object.entries(body.alok).map(([k, v]) => ({ tagihanItemId: Number(k), nominal: num(v) })).filter((a) => a.nominal > 0);
}

// ── Pembayaran ──
r.get('/pembayaran', requirePerm('pembayaran.lihat'), async (req, res) => {
  const { status, metode } = req.query;
  const list = await prisma.pembayaran.findMany({
    where: { ...(status ? { status } : {}), ...(metode ? { metode } : {}) },
    include: { rumah: true }, orderBy: { createdAt: 'desc' }, take: 300,
  });
  res.render('admin/pembayaran-list', { title: 'Pembayaran', list });
});

r.get('/pembayaran/baru', requirePerm('pembayaran.input'), async (req, res) => {
  const rumahList = await prisma.rumah.findMany({ where: { aktif: true }, orderBy: { kode: 'asc' }, include: { penghunian: { where: { selesai: null }, take: 1 } } });
  const rumahId = Number(req.query.rumah) || null;
  const tg = rumahId ? await iuran.tunggakanRumah(rumahId) : null;
  res.render('admin/pembayaran-form', { title: 'Input pembayaran tunai', rumahList, rumahId, tg, periodeDepan: addPeriode(periodeNow(), 1) });
});

r.post('/pembayaran', requirePerm('pembayaran.input'), async (req, res) => {
  const rumahId = Number(req.body.rumahId);
  if (!rumahId) throw new AppError('Pilih rumah.');
  const out = await bayar.bayarTunai({ rumahId, nominal: num(req.body.nominal), tanggal: tgl(req.body.tanggal), catatan: String(req.body.catatan || '').slice(0, 300) || null, alokasiManual: alokasiDariForm(req.body), userId: req.user.id });
  await audit(req, 'BAYAR_TUNAI', 'Pembayaran', out.pembayaran.id, { rumahId, nominal: out.pembayaran.nominal, alokasi: out.alokasi });
  await wa.antreKonfirmasi(out.pembayaran.id);
  req.flash('success', `Pembayaran ${out.pembayaran.nomor} tercatat.`);
  res.redirect(`/admin/pembayaran/${out.pembayaran.id}`);
});

r.get('/pembayaran/:id', requirePerm('pembayaran.lihat'), async (req, res) => {
  const p = await prisma.pembayaran.findUnique({ where: { id: Number(req.params.id) || 0 }, include: { rumah: true, bukti: true, midtrans: true, alokasi: { include: { tagihanItem: { include: { tagihan: true } } } } } });
  if (!p) throw new AppError('Pembayaran tidak ditemukan', 404);
  const tg = p.status === 'MENUNGGU' ? await iuran.tunggakanRumah(p.rumahId) : null;
  const users = await prisma.user.findMany({ where: { id: { in: [p.dibuatOlehId, p.diverifikasiOlehId].filter(Boolean) } }, select: { id: true, nama: true } });
  res.render('admin/pembayaran-detail', { title: `Pembayaran ${p.nomor}`, p, tg, users: Object.fromEntries(users.map((x) => [x.id, x.nama])) });
});

r.post('/pembayaran/:id/setujui', requirePerm('pembayaran.verifikasi'), async (req, res) => {
  const pid = Number(req.params.id);
  const p = await prisma.pembayaran.findUnique({ where: { id: pid } });
  if (!p) throw new AppError('Tidak ditemukan', 404);
  if (p.metode === 'TRANSFER') await bayar.setujuiTransfer(pid, { userId: req.user.id, nominal: req.body.nominal ? num(req.body.nominal) : null, alokasiManual: alokasiDariForm(req.body) });
  else await prisma.$transaction((tx) => bayar.posting(tx, pid, { userId: req.user.id, alokasiManual: alokasiDariForm(req.body) }), bayar.TX_OPTS);
  await audit(req, 'VERIFIKASI_PEMBAYARAN', 'Pembayaran', pid, { setuju: true });
  await wa.antreKonfirmasi(pid);
  req.flash('success', 'Pembayaran disetujui dan diposting.');
  res.redirect(`/admin/pembayaran/${pid}`);
});

r.post('/pembayaran/:id/tolak', requirePerm('pembayaran.verifikasi'), async (req, res) => {
  const pid = Number(req.params.id);
  await bayar.tolakTransfer(pid, { userId: req.user.id, alasan: String(req.body.alasan || '').slice(0, 300) });
  await audit(req, 'VERIFIKASI_PEMBAYARAN', 'Pembayaran', pid, { setuju: false, alasan: req.body.alasan });
  req.flash('success', 'Pembayaran ditolak.');
  res.redirect(`/admin/pembayaran/${pid}`);
});

r.post('/pembayaran/:id/batal', requirePerm('pembayaran.koreksi'), async (req, res) => {
  const pid = Number(req.params.id);
  const out = await bayar.batalkan(pid, { userId: req.user.id, alasan: String(req.body.alasan || '').trim().slice(0, 300) });
  await audit(req, 'BATAL_PEMBAYARAN', 'Pembayaran', pid, { alasan: req.body.alasan, ...out });
  req.flash('success', 'Pembayaran dibatalkan dengan transaksi pembalik.');
  res.redirect(`/admin/pembayaran/${pid}`);
});

r.get('/kuitansi/:id', requirePerm('pembayaran.lihat'), async (req, res) => {
  const k = await dataKuitansi(req.params.id);
  if (!k) throw new AppError('Kuitansi hanya untuk pembayaran terposting.', 404);
  res.render('kuitansi', { title: `Kuitansi ${k.p.nomor}`, ...k, s: await settings.all() });
});

// ── Buku kas ──
function ledgerWhere(q) {
  const where = {};
  if (q.dana) where.danaId = Number(q.dana);
  if (q.jenis) where.jenis = q.jenis;
  if (q.arah) where.arah = q.arah;
  const dari = isPeriode(q.dari) ? new Date(`${q.dari}-01T00:00:00+07:00`) : null;
  const sampai = isPeriode(q.sampai) ? new Date(`${addPeriode(q.sampai, 1)}-01T00:00:00+07:00`) : null;
  if (dari || sampai) where.tanggal = { ...(dari ? { gte: dari } : {}), ...(sampai ? { lt: sampai } : {}) };
  return { where, dari, sampai };
}

const BATAS_KAS = 500;
r.get('/ledger', requirePerm('ledger.lihat'), async (req, res) => {
  const { where } = ledgerWhere(req.query);
  const [saldo, entries, dana, adaSaldoAwal] = await Promise.all([
    ledger.saldoDana(),
    prisma.ledgerEntry.findMany({ where, include: { dana: true }, orderBy: [{ tanggal: 'desc' }, { id: 'desc' }], take: BATAS_KAS }),
    prisma.dana.findMany({ orderBy: { id: 'asc' } }),
    prisma.ledgerEntry.findMany({ where: { jenis: 'SALDO_AWAL' }, select: { danaId: true } }),
  ]);
  // Satu pembayaran iuran terpecah ke beberapa dana: tampilkan sebagai satu baris.
  const baris = [], perBayar = new Map();
  for (const e of entries) {
    const kunci = ['IURAN', 'PEMBALIK'].includes(e.jenis) && e.sumberTipe === 'PEMBAYARAN' ? `${e.sumberId}|${e.jenis}|${e.arah}` : null;
    const g = kunci && perBayar.get(kunci);
    if (g) { g.nominal += e.nominal; g.bagian.push(e); continue; }
    const b = { ...e, bagian: [e] };
    if (kunci) perBayar.set(kunci, b);
    baris.push(b);
  }
  if (entries.length === BATAS_KAS) baris.pop(); // baris terakhir bisa terpotong batas
  const bayar = new Map((await prisma.pembayaran.findMany({ where: { id: { in: [...perBayar.values()].map((b) => b.sumberId) } }, select: { id: true, nomor: true, metode: true, rumah: { select: { kode: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: 'desc' }, select: { nama: true } } } } } })).map((p) => [p.id, p]));
  for (const b of baris) if (b.sumberTipe === 'PENGELUARAN') b.teks = String(b.keterangan || '').replace(/^PGL[^ ]* /, ''); // nomor cukup di judul sel
  for (const b of perBayar.values()) {
    const p = bayar.get(b.sumberId);
    if (p) b.teks = `${b.jenis === 'PEMBALIK' ? 'Batal iuran' : 'Iuran'} ${p.rumah.kode}${p.rumah.penghunian[0] ? ' ' + p.rumah.penghunian[0].nama : ''}`;
  }
  // Dana nonaktif disembunyikan, kecuali masih ada saldonya.
  const tampil = new Set(saldo.filter((d) => d.aktif || d.saldo).map((d) => d.id));
  res.render('admin/ledger', { title: 'Buku kas', saldo: saldo.filter((d) => tampil.has(d.id)), entries: baris, terpotong: entries.length === BATAS_KAS, dana: dana.filter((d) => tampil.has(d.id)), sudahSaldoAwal: new Set(adaSaldoAwal.map((x) => x.danaId)) });
});

r.post('/ledger/saldo-awal', requirePerm('ledger.saldo_awal'), async (req, res) => {
  const danaId = req.body.danaId === 'AWAL' ? (await ledger.danaSaldoAwal()).id : Number(req.body.danaId);
  const e = await ledger.setSaldoAwal({ danaId, nominal: num(req.body.nominal), tanggal: tgl(req.body.tanggal), userId: req.user.id, keterangan: req.body.keterangan });
  await audit(req, 'SALDO_AWAL', 'LedgerEntry', e.id, { danaId: e.danaId, nominal: e.nominal });
  req.flash('success', `Deposit awal ${rupiah(e.nominal)} dicatat.`);
  res.redirect('/admin/ledger');
});

r.post('/ledger/pindah', requirePerm('ledger.saldo_awal'), async (req, res) => {
  const e = await ledger.pindahDana({ dariId: Number(req.body.dariId), keId: Number(req.body.keId), nominal: num(req.body.nominal), tanggal: tgl(req.body.tanggal), keterangan: String(req.body.keterangan || '').trim().slice(0, 200), userId: req.user.id });
  await audit(req, 'PINDAH_DANA', 'LedgerEntry', e.id, { dariId: req.body.dariId, keId: req.body.keId, nominal: e.nominal });
  req.flash('success', `Rp${e.nominal.toLocaleString('id-ID')} dipindahkan.`);
  res.redirect('/admin/ledger');
});

r.post('/ledger/manual', requirePerm('ledger.saldo_awal'), async (req, res) => {
  const e = await ledger.entriManual({ danaId: Number(req.body.danaId), arah: req.body.arah, nominal: num(req.body.nominal), tanggal: tgl(req.body.tanggal), keterangan: String(req.body.keterangan || '').trim().slice(0, 300), userId: req.user.id });
  await audit(req, 'ENTRI_MANUAL', 'LedgerEntry', e.id, { arah: e.arah, nominal: e.nominal, keterangan: e.keterangan });
  req.flash('success', 'Entri buku kas dicatat.');
  res.redirect('/admin/ledger');
});

r.post('/ledger/:id/koreksi', requireSuperAdmin, async (req, res) => {
  const e = await ledger.koreksi(Number(req.params.id), { userId: req.user.id, alasan: String(req.body.alasan || '').trim().slice(0, 300) });
  await audit(req, 'KOREKSI_LEDGER', 'LedgerEntry', req.params.id, { pembalik: e.id, alasan: req.body.alasan });
  req.flash('success', `Entri pembalik #${e.id} dibuat.`);
  res.redirect('/admin/ledger');
});

// ── Pengeluaran ──
r.get('/pengeluaran', requirePerm('pengeluaran.lihat'), async (req, res) => {
  const [list, dana, saldo] = await Promise.all([
    prisma.pengeluaran.findMany({ where: req.query.status ? { status: req.query.status } : {}, orderBy: { createdAt: 'desc' }, take: 200, include: { rincian: { orderBy: { urutan: 'asc' } }, tambahan: { select: { id: true, nomor: true, nominal: true, status: true } }, induk: { select: { id: true, nomor: true, kategori: true } } } }),
    prisma.dana.findMany({ where: { aktif: true } }),
    ledger.saldoDana(),
  ]);
  const users = await prisma.user.findMany({ select: { id: true, nama: true } });
  res.render('admin/pengeluaran', { title: 'Pengeluaran', list, dana, saldo, danaMap: Object.fromEntries(saldo.map((d) => [d.id, d])), userMap: Object.fromEntries(users.map((x) => [x.id, x.nama])) });
});

// Cetak satu pengeluaran beserta rincian & tambahannya.
r.get("/pengeluaran/:id/cetak", requirePerm("pengeluaran.lihat"), async (req, res) => {
  const inc = { rincian: { orderBy: { urutan: "asc" } } };
  const p0 = await prisma.pengeluaran.findUnique({ where: { id: Number(req.params.id) } });
  if (!p0) throw new AppError("Pengeluaran tidak ditemukan.", 404);
  const p = await prisma.pengeluaran.findUnique({ where: { id: p0.indukId || p0.id }, include: { ...inc, tambahan: { where: { status: { notIn: ["CANCELLED", "REJECTED"] } }, include: inc, orderBy: { createdAt: "asc" } } } });
  const ids = [p, ...p.tambahan].flatMap((x) => [x.dibuatOlehId, x.disetujuiOlehId]).filter(Boolean);
  const [users, dana, nama] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, nama: true } }),
    prisma.dana.findUnique({ where: { id: p.danaId } }),
    require("../../lib/settings").get("nama_perumahan"),
  ]);
  let warga = [];
  if (req.query.warga === "1") {
    const rumah = await prisma.rumah.findMany({ where: { aktif: true }, include: { blok: true, penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: "desc" } } } });
    warga = rumah.filter((x) => x.penghunian[0]).sort((a, b) => a.blok.kode.localeCompare(b.blok.kode) || a.nomor.localeCompare(b.nomor, "id", { numeric: true }))
      .map((x) => ({ kode: x.kode, nama: x.penghunian[0].nama }));
  }
  res.render("admin/pengeluaran-cetak", { title: `Pengeluaran ${p.nomor}`, p, dana, namaPerumahan: nama, warga, denganWarga: req.query.warga === "1", userMap: Object.fromEntries(users.map((x) => [x.id, x.nama])) });
});

r.post('/pengeluaran', requirePerm('pengeluaran.ajukan'), upload.single('lampiran'), verifyCsrf, async (req, res) => {
  const b = z.object({ danaId: z.coerce.number().int().positive(), kategori: z.string().trim().min(2).max(60), alasan: z.string().trim().min(3).max(500) }).parse(req.body);
  const f = await saveFile(req.file, { userId: req.user.id });
  const rn = [].concat(req.body.r_nama || []), rv = [].concat(req.body.r_nominal || []);
  const rincian = rn.map((nama, i) => ({ nama, nominal: String(rv[i] || "").trim() ? num(rv[i]) : 0 }));
  const p = await pengeluaran.buat({ ...b, rincian, nominal: rincian.some((x) => x.nominal > 0) ? 0 : num(req.body.nominal), lampiranFileId: f?.id || null, ajukan: req.body.ajukan === '1', userId: req.user.id });
  await audit(req, 'PENGELUARAN_BARU', 'Pengeluaran', p.id, { ...b, nominal: p.nominal, status: p.status });
  req.flash('success', `Pengeluaran ${p.nomor} disimpan (${p.status}).`);
  res.redirect('/admin/pengeluaran');
});

r.post("/pengeluaran/:id/tambahan", requirePerm("pengeluaran.ajukan"), async (req, res) => {
  const rn = [].concat(req.body.r_nama || []), rv = [].concat(req.body.r_nominal || []);
  const rincian = rn.map((nama, i) => ({ nama, nominal: num(rv[i]) }));
  if (!rincian.some((x) => String(x.nama).trim() && x.nominal > 0)) throw new AppError("Isi minimal satu rincian tambahan.");
  const alasan = z.string().trim().min(3, "Alasan tambahan minimal 3 huruf").max(500).parse(req.body.alasan);
  const p = await pengeluaran.ajukanTambahan(Number(req.params.id), { alasan, rincian, userId: req.user.id });
  await audit(req, "PENGELUARAN_TAMBAHAN", "Pengeluaran", p.id, { induk: req.params.id, nominal: p.nominal });
  req.flash("success", `Tambahan ${p.nomor} (${rupiah(p.nominal)}) diajukan ke Ketua RT.`);
  res.redirect("/admin/pengeluaran");
});

r.post("/pengeluaran/:id/rincian", requirePerm("pengeluaran.ajukan"), async (req, res) => {
  await pengeluaran.tambahRincian(Number(req.params.id), { nama: req.body.nama, nominal: num(req.body.nominal) });
  await audit(req, "PENGELUARAN_RINCIAN_TAMBAH", "Pengeluaran", req.params.id, { nama: req.body.nama });
  req.flash("success", "Rincian ditambahkan.");
  res.redirect("/admin/pengeluaran#detail-" + Number(req.params.id));
});

r.post("/pengeluaran/:id/rincian/:rid/hapus", requirePerm("pengeluaran.ajukan"), async (req, res) => {
  await pengeluaran.hapusRincian(Number(req.params.id), Number(req.params.rid));
  await audit(req, "PENGELUARAN_RINCIAN_HAPUS", "Pengeluaran", req.params.id, { rincianId: req.params.rid });
  req.flash("success", "Rincian dihapus.");
  res.redirect("/admin/pengeluaran#detail-" + Number(req.params.id));
});

r.post('/pengeluaran/:id/ajukan', requirePerm('pengeluaran.ajukan'), async (req, res) => {
  await pengeluaran.ajukan(Number(req.params.id), req.user.id);
  await audit(req, 'PENGELUARAN_AJUKAN', 'Pengeluaran', req.params.id);
  res.redirect('/admin/pengeluaran');
});

r.post('/pengeluaran/:id/putuskan', requirePerm('pengeluaran.setujui'), async (req, res) => {
  const setuju = req.body.aksi === 'setuju';
  await pengeluaran.putuskan(Number(req.params.id), { userId: req.user.id, setuju, alasan: String(req.body.alasan || '').slice(0, 300) });
  await audit(req, setuju ? 'PENGELUARAN_SETUJU' : 'PENGELUARAN_TOLAK', 'Pengeluaran', req.params.id, { alasan: req.body.alasan });
  req.flash('success', setuju ? 'Pengeluaran disetujui.' : 'Pengeluaran ditolak.');
  res.redirect('/admin/pengeluaran');
});

r.post('/pengeluaran/:id/bayar', requirePerm('pengeluaran.bayar'), upload.single('bukti'), verifyCsrf, async (req, res) => {
  const f = await saveFile(req.file, { userId: req.user.id });
  const talanganDanaId = Number(req.body.talanganDanaId) || null;
  await pengeluaran.bayar(Number(req.params.id), { userId: req.user.id, buktiFileId: f?.id, tanggal: tgl(req.body.tanggal), talanganDanaId });
  await audit(req, 'PENGELUARAN_BAYAR', 'Pengeluaran', req.params.id, { bukti: f?.id, talanganDanaId });
  req.flash('success', 'Pengeluaran dibayar & tercatat di buku kas.');
  res.redirect('/admin/pengeluaran');
});

r.post('/pengeluaran/:id/batal', requirePerm('pengeluaran.ajukan'), async (req, res) => {
  await pengeluaran.batal(Number(req.params.id));
  await audit(req, 'PENGELUARAN_BATAL', 'Pengeluaran', req.params.id);
  res.redirect('/admin/pengeluaran');
});

// ── Laporan tahunan (cetak / simpan PDF / unduh Excel) ──
r.get("/laporan/tahunan", requirePerm("laporan.lihat"), async (req, res) => {
  // Periode: dari/sampai (YYYY-MM-DD), atau ?tahun=YYYY (1 Jan – 31 Des). Default: tanggal 1 bulan lalu s.d. hari ini.
  const q = req.query;
  const isTgl = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !isNaN(new Date(`${v}T12:00:00Z`));
  const hariIni = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  let dari, sampai;
  if (/^\d{4}$/.test(String(q.tahun || "")) && !isTgl(q.dari)) { dari = `${q.tahun}-01-01`; sampai = `${q.tahun}-12-31`; }
  else { dari = isTgl(q.dari) ? q.dari : `${addPeriode(hariIni.slice(0, 7), -1)}-01`; sampai = isTgl(q.sampai) ? q.sampai : hariIni; }
  if (dari > sampai) [dari, sampai] = [sampai, dari];
  // Bagian yang dicentang; tidak ada centang = semua.
  const SEMUA = ["kas", "resume", "iuran", "pengeluaran", "tunggakan"];
  const bagian = [].concat(q.bagian || []).filter((b) => SEMUA.includes(b));
  const pilih = bagian.length ? bagian : SEMUA;
  const lap = require("../../modules/laporan/tahunan");
  const [d, resume] = await Promise.all([
    lap.data({ dari, sampai }),
    pilih.includes("resume") ? require("../../modules/laporan/resume").data(dari, sampai) : [],
  ]);
  const nama = await require("../../lib/settings").get("nama_perumahan");
  if (q.format === "xlsx") {
    const buf = await lap.excel(d, nama, pilih, resume);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="laporan-${dari}_${sampai}${bagian.length ? "-" + bagian.join("-") : ""}.xlsx"`);
    await audit(req, "LAPORAN_UNDUH", "Laporan", `${dari}_${sampai}`, { bagian: pilih });
    return res.send(Buffer.from(buf));
  }
  res.render("admin/laporan-tahunan", { title: "Laporan", d, resume, namaPerumahan: nama, dari, sampai, pilih, bagian });
});

// Resume bulanan kini bagian dari laporan (centang "Resume per bulan"); alamat lama tetap jalan.
r.get('/laporan/resume', requirePerm('laporan.lihat'), (req, res) => {
  const p = periodeNow();
  res.redirect(`/admin/laporan/tahunan?dari=${addPeriode(p, -1)}-01&sampai=${new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)}&bagian=resume`);
});

// ── Laporan ──
r.get('/laporan',requirePerm('laporan.lihat'), async (req, res) => {
  const q = req.query;
  const dariP = isPeriode(q.dari) ? q.dari : `${periodeNow().slice(0, 4)}-01`;
  const sampaiP = isPeriode(q.sampai) ? q.sampai : periodeNow();
  const { where } = ledgerWhere({ ...q, dari: dariP, sampai: sampaiP });
  const awal = new Date(`${dariP}-01T00:00:00+07:00`);
  const [dana, saldoAwal, entries, tagihanRekap, bloks] = await Promise.all([
    prisma.dana.findMany({ orderBy: { id: 'asc' } }),
    ledger.saldoDana(prisma, { sampai: awal }),
    prisma.ledgerEntry.findMany({ where, include: { dana: true }, orderBy: [{ tanggal: 'asc' }, { id: 'asc' }] }),
    prisma.tagihan.findMany({
      where: { periode: { gte: dariP, lte: sampaiP }, status: { not: 'DIBATALKAN' }, ...(q.blok ? { rumah: { blok: { kode: q.blok } } } : {}), ...(q.rumah ? { rumah: { kode: q.rumah.toUpperCase() } } : {}) },
      include: { rumah: true }, orderBy: [{ rumah: { kode: 'asc' } }, { periode: 'asc' }],
    }),
    prisma.blok.findMany({ orderBy: { kode: 'asc' } }),
  ]);
  // Rekap per dana untuk periode
  const rekap = dana.map((d) => {
    const e = entries.filter((x) => x.danaId === d.id);
    const masuk = e.filter((x) => x.arah === 'MASUK').reduce((s, x) => s + x.nominal, 0);
    const keluar = e.filter((x) => x.arah === 'KELUAR').reduce((s, x) => s + x.nominal, 0);
    const sa = saldoAwal.find((x) => x.id === d.id)?.saldo || 0;
    return { ...d, saldoAwal: sa, masuk, keluar, saldoAkhir: sa + masuk - keluar };
  });
  // Rekap tagihan per rumah
  const perRumah = new Map();
  for (const t of tagihanRekap) {
    const x = perRumah.get(t.rumahId) || { kode: t.rumah.kode, total: 0, terbayar: 0, bulan: 0, belum: 0 };
    x.total += t.total; x.terbayar += t.terbayar; x.bulan++; if (t.status !== 'LUNAS') x.belum++;
    perRumah.set(t.rumahId, x);
  }
  const rumahRekap = [...perRumah.values()].sort((a, b) => a.kode.localeCompare(b.kode, "id", { numeric: true }));

  if (q.format === 'csv') {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['tanggal', 'dana', 'arah', 'nominal', 'jenis', 'keterangan'].join(',')];
    for (const e of entries) lines.push([e.tanggal.toISOString().slice(0, 10), e.dana.kode, e.arah, e.nominal, e.jenis, e.keterangan].map(esc).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="buku-kas-${dariP}-${sampaiP}.csv"`);
    return res.send('﻿' + lines.join('\n'));
  }
  const pakai = (d) => d.aktif || entries.some((e) => e.danaId === d.id);
  res.render('admin/laporan', { title: 'Laporan keuangan', namaPerumahan: await require('../../lib/settings').get('nama_perumahan'), dariP, sampaiP, rekap: rekap.filter((d) => pakai(d) || d.saldoAwal), entries, rumahRekap, dana: dana.filter(pakai), bloks });
});

module.exports = r;
