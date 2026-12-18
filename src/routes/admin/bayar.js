'use strict';
// Alur sederhana: Bayar Iuran (semua / pilih) dan master Jenis Iuran.
const express = require('express');
const { z } = require('zod');
const prisma = require('../../lib/prisma');
const settings = require('../../lib/settings');
const { AppError, isPeriode, periodeNow, addPeriode, rupiah } = require('../../lib/util');
const { audit } = require('../../lib/audit');
const { requirePerm } = require('../../middleware/auth');
const iuran = require('../../modules/iuran/service');
const ledger = require('../../modules/keuangan/ledger');
const cepat = require('../../modules/keuangan/bayarCepat');
const wa = require('../../modules/wa/service');

const r = express.Router();
const metodeDari = (b) => (b.metode === 'TRANSFER' ? 'TRANSFER' : 'TUNAI'); // default tunai
const tgl = (v) => (v ? new Date(`${v}T12:00:00+07:00`) : undefined);

// ── Daftar bayar per bulan ──
r.get('/bayar', requirePerm('pembayaran.input'), async (req, res) => {
  const periode = isPeriode(req.query.periode) ? req.query.periode : periodeNow();
  const q = String(req.query.q || '').trim().toLowerCase();
  const filter = req.query.f || '';
  const data = await cepat.ringkasanBulan(periode);
  let list = data.rumah;
  if (q) list = list.filter((x) => x.kode.toLowerCase().includes(q) || x.nama.toLowerCase().includes(q));
  if (filter === 'belum') list = list.filter((x) => !x.bebas && x.sisa > 0);
  if (filter === 'lunas') list = list.filter((x) => !x.bebas && x.sisa === 0);
  const ring = {
    total: data.rumah.filter((x) => !x.bebas).length,
    lunas: data.rumah.filter((x) => !x.bebas && x.sisa === 0).length,
    sisa: data.rumah.reduce((s, x) => s + (x.bebas ? 0 : x.sisa), 0),
  };
  res.render('admin/bayar', { title: 'Bayar Iuran', periode, jenis: data.jenis, list, ring, bayarCeklis: (await settings.get('bayar_ceklis')) === 'true', prev: addPeriode(periode, -1), next: addPeriode(periode, 1) });
});

// Bayar semua jenis iuran untuk satu atau banyak rumah sekaligus.
r.post('/bayar/semua', requirePerm('pembayaran.input'), async (req, res) => {
  if ((await settings.get('bayar_ceklis')) !== 'true') throw new AppError('Fitur bayar berdasarkan ceklis sedang nonaktif. Aktifkan dulu di Pengaturan.', 403);
  const periode = String(req.body.periode || '');
  const ids = [].concat(req.body.rumah || []).map(Number).filter(Boolean);
  if (!ids.length) throw new AppError('Pilih minimal satu rumah.');
  let n = 0, total = 0;
  for (const id of ids) {
    const out = await cepat.bayarPilihan(id, [{ periode, kode: null }], { userId: req.user.id, tanggal: tgl(req.body.tanggal), metode: metodeDari(req.body) });
    if (out) { n++; total += out.pembayaran.nominal; await wa.antreKonfirmasi(out.pembayaran.id); }
  }
  await audit(req, 'BAYAR_SEMUA', 'Pembayaran', periode, { rumah: ids, n, total });
  req.flash('success', n ? `${n} rumah lunas untuk ${periode}, total ${rupiah(total)}.` : 'Semua yang dipilih sudah lunas.');
  res.redirect(`/admin/bayar?periode=${periode}`);
});

// ── Bayar pilihan per rumah (centang bulan × jenis) ──
r.get('/bayar/:id', requirePerm('pembayaran.input'), async (req, res) => {
  const rumah = await prisma.rumah.findUnique({ where: { id: Number(req.params.id) || 0 }, include: { penghunian: { where: { selesai: null }, take: 1 } } });
  if (!rumah) throw new AppError('Rumah tidak ditemukan', 404);
  const tahun = Number(req.query.tahun) || Number(periodeNow().slice(0, 4));
  const { jenis, grid } = await cepat.gridTahun(rumah.id, tahun);
  res.render('admin/bayar-rumah', { title: `Bayar ${rumah.kode}`, rumah, tahun, jenis, grid });
});

r.post('/bayar/:id', requirePerm('pembayaran.input'), async (req, res) => {
  const rumahId = Number(req.params.id);
  const picks = [].concat(req.body.p || []).map((v) => { const [periode, kode] = String(v).split('|'); return { periode, kode }; });
  const out = await cepat.bayarPilihan(rumahId, picks, { userId: req.user.id, tanggal: tgl(req.body.tanggal), metode: metodeDari(req.body), catatan: String(req.body.catatan || '').slice(0, 300) || null });
  if (!out) { req.flash('info', 'Iuran yang dipilih sudah lunas.'); return res.redirect(req.get('referer') || '/admin/bayar'); }
  await audit(req, 'BAYAR_PILIHAN', 'Pembayaran', out.pembayaran.id, { picks });
  await wa.antreKonfirmasi(out.pembayaran.id);
  req.flash('success', `Tersimpan ${out.pembayaran.nomor}: ${rupiah(out.pembayaran.nominal)}.`);
  if (req.body.kembali === 'daftar') return res.redirect(`/admin/bayar?periode=${picks[0]?.periode || ''}`);
  res.redirect(`/admin/bayar/${rumahId}?tahun=${req.body.tahun || ''}`);
});

// ── Master jenis iuran (Tambah / Ubah / Hapus) ──
// Di balik layar tiap perubahan = versi kebijakan baru mulai bulan yang dipilih, jadi tagihan lama tidak berubah.
const kodeDari = (nama) => nama.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 20) || "IURAN";

async function simpanVersi(mulai, ubah, userId) {
  if (!isPeriode(mulai)) throw new AppError("Bulan berlaku tidak valid.");
  const dasar = await prisma.kebijakan.findFirst({ where: { berlakuMulai: { lte: mulai } }, orderBy: { berlakuMulai: "desc" }, include: { komponen: { orderBy: { urutan: "asc" } } } });
  const salin = (keb) => (keb ? keb.komponen.filter((k) => k.aktif) : []).map((k) => ({ kode: k.kode, nama: k.nama, nominal: k.nominal, danaId: k.danaId, aktif: true }));
  const cek = (komponen) => {
    if (!komponen.length) throw new AppError("Minimal harus ada satu jenis iuran.");
    if (new Set(komponen.map((k) => k.kode)).size !== komponen.length) throw new AppError("Nama jenis iuran sudah ada.");
    return komponen;
  };
  const komponen = cek(ubah(salin(dasar)));
  // Jadwal perubahan sesudahnya ikut diperbarui, supaya perubahan ini tidak hilang di bulan-bulan berikutnya.
  const nanti = await prisma.kebijakan.findMany({ where: { berlakuMulai: { gt: mulai } }, orderBy: { berlakuMulai: "asc" }, include: { komponen: { orderBy: { urutan: "asc" } }, _count: { select: { tagihan: true } } } });
  const ikut = nanti.map((v) => { let k = salin(v); try { k = cek(ubah(k)); } catch (e) { if (!(e instanceof AppError)) throw e; } return { v, k }; });
  const semua = [{ mulai, k: komponen }, ...ikut.map((x) => ({ mulai: x.v.berlakuMulai, k: x.k }))];
  // Tagihan yang sudah dibuat mulai bulan itu & belum dibayar → dihapus lalu dibuat ulang dengan iuran baru.
  // Tagihan yang sudah (sebagian) dibayar TIDAK diubah nominalnya; hanya iuran yang dihapus & belum dibayar dilepas.
  // Yang sudah dibebaskan atau diatur manual (tombol Atur) adalah keputusan pengurus: tidak dihapus & tidak dibuat ulang.
  const tagihanMulai = await prisma.tagihan.findMany({ where: { periode: { gte: mulai } }, select: { status: true, sumber: true, id: true, rumahId: true, periode: true, terbayar: true, _count: { select: { items: { where: { alokasi: { some: { pembayaran: { status: { in: ["DIPOSTING", "MENUNGGU"] } } } } } } } } } });
  const dibayar = (t) => t.terbayar > 0 || t._count.items > 0;
  const tagihanDibayar = tagihanMulai.filter(dibayar);
  const tagihanLama = tagihanMulai.filter((t) => !dibayar(t) && t.status !== "DIBATALKAN" && t.sumber !== "MANUAL");
  const kodeDipakai = (p) => new Set((semua.filter((x) => x.mulai <= p).at(-1) || { k: komponen }).k.map((k) => k.kode));
  await prisma.$transaction(async (tx) => {
    if (tagihanLama.length) {
      // Pembayaran yang sudah DIBATALKAN masih menyimpan alokasi lama ke tagihan ini. Catat dulu peruntukannya
      // di catatan pembayaran (supaya riwayat tetap terbaca), lalu lepas alokasinya agar tagihan bisa dibuat ulang.
      const ids = tagihanLama.map((t) => t.id);
      const sisa = await tx.alokasiPembayaran.findMany({ where: { tagihanItem: { tagihanId: { in: ids } } }, include: { pembayaran: true, tagihanItem: { include: { tagihan: true } } } });
      const aktif = sisa.find((a) => a.pembayaran.status !== "DIBATALKAN" && a.pembayaran.status !== "DITOLAK");
      if (aktif) throw new AppError(`Tagihan ${aktif.tagihanItem.tagihan.periode} masih terkait pembayaran ${aktif.pembayaran.nomor}. Selesaikan dulu pembayaran itu.`);
      const perBayar = new Map();
      for (const a of sisa) perBayar.set(a.pembayaranId, [...(perBayar.get(a.pembayaranId) || []), `${a.tagihanItem.nama} ${a.tagihanItem.tagihan.periode}`]);
      for (const [pid, isi] of perBayar) {
        const p = sisa.find((a) => a.pembayaranId === pid).pembayaran;
        await tx.pembayaran.update({ where: { id: pid }, data: { catatan: `${p.catatan ? p.catatan + " · " : ""}Dulu untuk: ${[...new Set(isi)].join(", ")}`.slice(0, 1000) } });
      }
      if (sisa.length) await tx.alokasiPembayaran.deleteMany({ where: { id: { in: sisa.map((a) => a.id) } } });
      await tx.tagihan.deleteMany({ where: { id: { in: ids } } });
    }
    // Tagihan yang sudah dibayar: lepas iuran yang dihapus dan belum dibayar sama sekali, lalu hitung ulang total/status.
    for (const t of tagihanDibayar) {
      const pakai = kodeDipakai(t.periode);
      const items = await tx.tagihanItem.findMany({ where: { tagihanId: t.id }, include: { alokasi: { include: { pembayaran: true } } } });
      const lepas = items.filter((i) => !pakai.has(i.kodeKomponen) && i.terbayar === 0 && i.alokasi.every((a) => ["DIBATALKAN", "DITOLAK"].includes(a.pembayaran.status)));
      if (!lepas.length) continue;
      for (const i of lepas) {
        for (const a of i.alokasi) await tx.pembayaran.update({ where: { id: a.pembayaranId }, data: { catatan: `${a.pembayaran.catatan ? a.pembayaran.catatan + " · " : ""}Dulu untuk: ${i.nama} ${t.periode}`.slice(0, 1000) } });
        await tx.alokasiPembayaran.deleteMany({ where: { tagihanItemId: i.id } });
        await tx.tagihanItem.delete({ where: { id: i.id } });
      }
      const tetap = items.filter((i) => !lepas.includes(i));
      const total = tetap.reduce((a, i) => a + i.nominal, 0), terbayar = tetap.reduce((a, i) => a + i.terbayar, 0);
      await tx.tagihan.update({ where: { id: t.id }, data: { total, terbayar, status: terbayar >= total ? "LUNAS" : terbayar > 0 ? "SEBAGIAN" : "BELUM" } });
    }
    for (const x of semua) {
      await tx.kebijakan.deleteMany({ where: { berlakuMulai: x.mulai } });
      await tx.kebijakan.create({ data: { nama: `Jenis iuran ${x.mulai}`, berlakuMulai: x.mulai, createdById: userId, komponen: { create: x.k.map((k, i) => ({ ...k, urutan: i })) } } });
    }
  });
  // Buat ulang tagihan yang tadi dihapus, memakai iuran baru.
  const perPeriode = new Map();
  for (const t of tagihanLama) perPeriode.set(t.periode, [...(perPeriode.get(t.periode) || []), t.rumahId]);
  for (const [p, rumahIds] of perPeriode) await iuran.generateTagihan(p, { rumahIds });
  return { komponen, dipertahankan: tagihanDibayar.length };
}

const iuranSchema = z.object({ nama: z.string().trim().min(2, "Nama minimal 2 huruf").max(60), nominal: z.string(), danaId: z.string(), mulai: z.string() });
const angka = (s) => { const n = Number(String(s || "").replace(/\D/g, "")); if (!Number.isInteger(n) || n < 0) throw new AppError("Nominal tidak valid."); return n; };

r.get("/jenis-iuran", requirePerm("kebijakan.lihat"), async (req, res) => {
  const [keb, dana, terjadwal] = await Promise.all([
    iuran.kebijakanBerlaku(periodeNow()),
    prisma.dana.findMany({ where: { aktif: true }, orderBy: { id: "asc" } }),
    prisma.kebijakan.findMany({ where: { berlakuMulai: { gt: periodeNow() } }, orderBy: { berlakuMulai: "asc" }, include: { komponen: { where: { aktif: true }, orderBy: { urutan: "asc" }, include: { dana: true } } } }),
  ]);
  const awal = await settings.get("mulai_pembukuan");
  const bulanIni = isPeriode(awal) && awal > periodeNow() ? awal : periodeNow();
  const nonaktif = await prisma.dana.findMany({ where: { aktif: false }, orderBy: { id: "asc" }, include: { _count: { select: { ledger: true, komponen: true } } } });
  const saldo = Object.fromEntries((await ledger.saldoDana()).map((d) => [d.id, d.saldo]));
  res.render("admin/jenis-iuran", { title: "Jenis Iuran", list: keb ? keb.komponen : [], dana, terjadwal, bulanIni, nonaktif, saldo });
});

r.post("/jenis-iuran/tambah", requirePerm("kebijakan.kelola"), async (req, res) => {
  const b = iuranSchema.parse(req.body);
  const baru = { kode: kodeDari(b.nama), nama: b.nama, nominal: angka(b.nominal), danaId: await danaDari(b.danaId, b.nama), aktif: true };
  const v = await simpanVersi(b.mulai, (k) => [...k, baru], req.user.id);
  await audit(req, "JENIS_IURAN_TAMBAH", "Kebijakan", b.mulai, baru);
  req.flash("success", `${b.nama} ditambahkan, berlaku mulai ${b.mulai}.${v.dipertahankan ? ` ${v.dipertahankan} tagihan yang sudah dibayar tidak diubah.` : ""}`);
  res.redirect("/admin/jenis-iuran");
});

r.post("/jenis-iuran/:kode/ubah", requirePerm("kebijakan.kelola"), async (req, res) => {
  const b = iuranSchema.parse(req.body);
  const kode = String(req.params.kode);
  const danaBaru = await danaDari(b.danaId, b.nama);
  // Hanya ganti nama (nominal & dana sama): cukup ganti label, tagihan tidak perlu dibuat ulang,
  // jadi tetap bisa walaupun sudah ada yang dibayar.
  const kini = await prisma.kebijakan.findFirst({ where: { berlakuMulai: { lte: b.mulai } }, orderBy: { berlakuMulai: "desc" }, include: { komponen: { where: { kode } } } });
  const kompKini = kini?.komponen[0];
  if (kompKini && kompKini.nominal === angka(b.nominal) && kompKini.danaId === danaBaru) {
    if (kompKini.nama !== b.nama) {
      await prisma.$transaction([
        prisma.komponenIuran.updateMany({ where: { kode, kebijakan: { berlakuMulai: { gte: kini.berlakuMulai } } }, data: { nama: b.nama } }),
        prisma.tagihanItem.updateMany({ where: { kodeKomponen: kode, tagihan: { periode: { gte: b.mulai } } }, data: { nama: b.nama } }),
      ]);
    }
    await audit(req, "JENIS_IURAN_UBAH", "Kebijakan", b.mulai, { kode, ...b, hanyaNama: true });
    req.flash("success", `Nama iuran diganti menjadi ${b.nama}.`);
    return res.redirect("/admin/jenis-iuran");
  }
  const v = await simpanVersi(b.mulai, (k) => {
    return k.map((x) => (x.kode === kode ? { ...x, nama: b.nama, nominal: angka(b.nominal), danaId: danaBaru } : x));
  }, req.user.id);
  await audit(req, "JENIS_IURAN_UBAH", "Kebijakan", b.mulai, { kode, ...b });
  req.flash("success", `${b.nama} diubah, berlaku mulai ${b.mulai}.${v.dipertahankan ? ` ${v.dipertahankan} tagihan yang sudah dibayar tidak diubah.` : ""}`);
  res.redirect("/admin/jenis-iuran");
});

r.post("/jenis-iuran/:kode/hapus", requirePerm("kebijakan.kelola"), async (req, res) => {
  const mulai = String(req.body.mulai || "");
  const kode = String(req.params.kode);
  const v = await simpanVersi(mulai, (k) => {
    return k.filter((x) => x.kode !== kode);
  }, req.user.id);
  await audit(req, "JENIS_IURAN_HAPUS", "Kebijakan", mulai, { kode });
  req.flash("success", `Jenis iuran dihapus mulai ${mulai}. Tagihan sebelumnya tidak berubah.${v.dipertahankan ? ` ${v.dipertahankan} tagihan yang sudah dibayar tidak diubah.` : ""}`);
  res.redirect("/admin/jenis-iuran");
});


// Batalkan perubahan terjadwal (mis. salah pilih bulan). Hanya bila tagihannya belum dibuat.
r.post("/jenis-iuran/jadwal/:mulai/batal", requirePerm("kebijakan.kelola"), async (req, res) => {
  const mulai = String(req.params.mulai);
  const v = await prisma.kebijakan.findUnique({ where: { berlakuMulai: mulai }, include: { _count: { select: { tagihan: true } } } });
  if (!v) throw new AppError("Jadwal tidak ditemukan.", 404);
  if (v._count.tagihan > 0 || mulai <= periodeNow()) throw new AppError(`Perubahan ${mulai} sudah berjalan, tidak bisa dibatalkan. Ubah lewat tombol Ubah dengan bulan berikutnya.`);
  await prisma.kebijakan.delete({ where: { id: v.id } });
  await audit(req, "JENIS_IURAN_BATAL", "Kebijakan", mulai, {});
  req.flash("success", `Perubahan mulai ${mulai} dibatalkan.`);
  res.redirect("/admin/jenis-iuran");
});

// ── Dana (tempat uang masuk) dikelola di halaman yang sama ──
async function danaDari(danaId, namaIuran) {
  if (danaId !== "BARU") return Number(danaId);
  const nama = `Dana ${namaIuran}`;
  let kode = kodeDari(namaIuran);
  if (await prisma.dana.findUnique({ where: { kode } })) kode = (kode.slice(0, 15) + "_" + Date.now().toString(36).slice(-4)).toUpperCase();
  return (await prisma.dana.create({ data: { kode, nama } })).id;
}

r.post("/jenis-iuran/dana", requirePerm("kebijakan.kelola"), async (req, res) => {
  const nama = z.string().trim().min(2, "Nama dana minimal 2 huruf").max(60).parse(req.body.nama);
  let kode = kodeDari(nama);
  if (await prisma.dana.findUnique({ where: { kode } })) kode = (kode.slice(0, 15) + "_" + Date.now().toString(36).slice(-4)).toUpperCase();
  const d = await prisma.dana.create({ data: { kode, nama } });
  await audit(req, "DANA_BARU", "Dana", d.id, { nama });
  req.flash("success", `${nama} ditambahkan.`);
  res.redirect("/admin/jenis-iuran");
});

r.post("/jenis-iuran/dana/:id/ubah", requirePerm("kebijakan.kelola"), async (req, res) => {
  const nama = z.string().trim().min(2, "Nama dana minimal 2 huruf").max(60).parse(req.body.nama);
  const d = await prisma.dana.update({ where: { id: Number(req.params.id) }, data: { nama, publik: req.body.publik === "on" } });
  await audit(req, "DANA_UBAH", "Dana", d.id, { nama, publik: d.publik });
  req.flash("success", `Dana diubah menjadi ${nama}.`);
  res.redirect("/admin/jenis-iuran");
});

r.post("/jenis-iuran/dana/:id/aktifkan", requirePerm("kebijakan.kelola"), async (req, res) => {
  const d = await prisma.dana.update({ where: { id: Number(req.params.id) }, data: { aktif: true } });
  await audit(req, "DANA_AKTIFKAN", "Dana", d.id, { nama: d.nama });
  req.flash("success", `${d.nama} diaktifkan lagi.`);
  res.redirect("/admin/jenis-iuran");
});

r.post("/jenis-iuran/dana/:id/hapus", requirePerm("kebijakan.kelola"), async (req, res) => {
  const id = Number(req.params.id);
  const d = await prisma.dana.findUnique({ where: { id }, include: { _count: { select: { ledger: true } } } });
  if (!d) throw new AppError("Dana tidak ditemukan.", 404);
  const dipakai = await prisma.komponenIuran.count({ where: { danaId: id, aktif: true, kebijakan: { berlakuMulai: { gte: periodeNow() } } } })
    || (await iuran.kebijakanBerlaku(periodeNow()))?.komponen.some((k) => k.danaId === id);
  if (dipakai) throw new AppError(`${d.nama} masih dipakai jenis iuran. Pindahkan iurannya ke dana lain dulu.`);
  const kompLama = await prisma.komponenIuran.count({ where: { danaId: id } });
  const saldoNya = (await ledger.saldoDana()).find((x) => x.id === id)?.saldo || 0;
  if (saldoNya) throw new AppError(`${d.nama} masih punya saldo ${rupiah(saldoNya)}. Pindahkan dulu lewat Buku Kas → Pindah dana.`);
  const dipakaiLain = (await prisma.pengeluaran.count({ where: { danaId: id } })) || (await prisma.tagihanItem.count({ where: { danaId: id } }));
  if (d._count.ledger || kompLama || dipakaiLain) {
    await prisma.dana.update({ where: { id }, data: { aktif: false } });
    req.flash("success", `${d.nama} dinonaktifkan. Karena punya riwayat transaksi/iuran lama, dana disimpan di daftar "Dana nonaktif" supaya laporan lama tetap benar.`);
  } else {
    await prisma.dana.delete({ where: { id } });
    req.flash("success", `${d.nama} dihapus permanen.`);
  }
  await audit(req, "DANA_HAPUS", "Dana", id, { nama: d.nama });
  res.redirect("/admin/jenis-iuran");
});

module.exports = r;
