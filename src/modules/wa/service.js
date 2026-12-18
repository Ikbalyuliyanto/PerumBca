'use strict';
// Antrean WhatsApp dengan retry. Bila WhatsApp tertaut (Baileys, scan QR di Admin → WhatsApp)
// pesan terkirim otomatis; bila belum, pesan tetap antre & bisa dikirim manual via wa.me.
const prisma = require('../../lib/prisma');
const config = require('../../config');
const settings = require('../../lib/settings');
const { rupiah, periodeLabel, normWa } = require('../../lib/util');
const link = require('../warga/link');
const { tunggakanRumah } = require('../iuran/service');
const fs = require('fs');
const path = require('path');
const LAMPIRAN_DIR = path.resolve(config.UPLOAD_DIR, '..', 'wa-lampiran');

const MAX_TRY = 5;
const provider = require("./baileys");

/** Saat start: sambung otomatis bila sesi tersimpan (pernah scan) atau WA_PROVIDER=baileys. */
async function initProvider() {
  if (config.WA_PROVIDER === "baileys" || provider.punyaSesi()) await provider.start();
}
const hubungkan = () => provider.start();
const putuskan = () => provider.logout();
const status = () => provider.status();

/** Masukkan pesan ke antrean. refKey mencegah pesan ganda (mis. "tagihan:12:2026-12"). */
async function enqueue({ tujuan, jenis, isi, rumahId = null, refKey = null, gambar = null }) {
  const no = normWa(tujuan);
  if (!no) return null;
  let lampiran = null;
  if (gambar) {
    fs.mkdirSync(LAMPIRAN_DIR, { recursive: true });
    lampiran = path.join(LAMPIRAN_DIR, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.png`);
    fs.writeFileSync(lampiran, gambar);
  }
  try {
    return await prisma.waPesan.create({ data: { tujuan: no, jenis, isi, rumahId, refKey, lampiran } });
  } catch (e) {
    if (e.code === 'P2002') return null; // sudah pernah diantrekan
    throw e;
  }
}

async function penghuniAktif(rumahId) {
  return prisma.penghunian.findFirst({ where: { rumahId, selesai: null }, orderBy: { mulai: 'desc' } });
}

async function varsRumah(rumahId) {
  const rumah = await prisma.rumah.findUnique({ where: { id: rumahId } });
  const ph = await penghuniAktif(rumahId);
  const tg = await tunggakanRumah(rumahId);
  return { rumah, ph, vars: { nama: ph?.nama || 'Bapak/Ibu', rumah: rumah.kode, tunggakan: rupiah(tg.total), link: link.urlFor(rumah) } };
}

async function antreTagihan(rumahId, periode, total) {
  const s = await settings.all();
  const { ph, vars } = await varsRumah(rumahId);
  if (!ph?.noWa) return null;
  const isi = settings.render(s.template_tagihan, { ...vars, periode: periodeLabel(periode), nominal: rupiah(total) });
  return enqueue({ tujuan: ph.noWa, jenis: 'TAGIHAN', isi, rumahId, refKey: `tagihan:${rumahId}:${periode}` });
}

async function antrePengingat(rumahId, kunci) {
  const s = await settings.all();
  const { ph, vars } = await varsRumah(rumahId);
  if (!ph?.noWa) return null;
  const isi = settings.render(s.template_pengingat, vars);
  return enqueue({ tujuan: ph.noWa, jenis: 'PENGINGAT', isi, rumahId, refKey: `pengingat:${rumahId}:${kunci}` });
}

/** Dipanggil setelah pembayaran diposting: kirim kuitansi WA otomatis. */
async function antreKonfirmasi(pembayaranId) {
  let k;
  try { k = await pesanKuitansi(pembayaranId); } catch { return null; }
  const m = await enqueue({ tujuan: k.ph.noWa, jenis: 'KONFIRMASI', isi: k.isi, rumahId: k.p.rumahId, refKey: `konfirmasi:${k.p.id}` });
  if (m && provider.status().connected) setImmediate(() => prosesAntrean().catch(() => {}));
  return m;
}

/** Proses antrean (dipanggil job tiap menit). */
let sibuk = false;
async function prosesAntrean(limit = 10) {
  if (!provider.status().connected || sibuk) return { sent: 0, skipped: true };
  sibuk = true;
  try { return await kirimAntrean(limit); } finally { sibuk = false; }
}

async function kirimAntrean(limit) {
  const list = await prisma.waPesan.findMany({ where: { status: 'ANTRI', nextRetryAt: { lte: new Date() } }, orderBy: { id: 'asc' }, take: limit });
  let sent = 0;
  for (const m of list) {
    try {
      const gambar = m.lampiran && fs.existsSync(m.lampiran) ? fs.readFileSync(m.lampiran) : null;
      await provider.send(m.tujuan, m.isi, gambar);
      await prisma.waPesan.update({ where: { id: m.id }, data: { status: 'TERKIRIM', sentAt: new Date(), percobaan: { increment: 1 }, error: null } });
      if (m.lampiran) fs.rmSync(m.lampiran, { force: true }); // gambar sekali pakai
      sent++;
      await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500)); // jeda anti-spam
    } catch (e) {
      const n = m.percobaan + 1;
      await prisma.waPesan.update({
        where: { id: m.id },
        data: { percobaan: n, error: String(e.message || e).slice(0, 500), status: n >= MAX_TRY ? 'GAGAL' : 'ANTRI', nextRetryAt: new Date(Date.now() + 2 ** n * 60_000) },
      });
    }
  }
  return { sent };
}

/**
 * Antrekan pesan bebas ke warga. target: semua | nunggak | blok | rumah.
 * Variabel isi: {nama} {rumah} {tunggakan} {link}. Rumah tanpa nomor WA dilewati.
 */
async function kirimKeWarga({ target, blokId, rumahId, isi }) {
  const where = { aktif: true };
  if (target === "blok") where.blokId = Number(blokId) || 0;
  if (target === "rumah") where.id = Number(rumahId) || 0;
  const rumah = await prisma.rumah.findMany({ where, include: { penghunian: { where: { selesai: null }, take: 1, orderBy: { mulai: "desc" } } } });
  let tung = null;
  if (target === "nunggak" || isi.includes("{tunggakan}")) {
    const rows = await prisma.$queryRaw`SELECT "rumahId", SUM(total - terbayar)::int AS sisa FROM "Tagihan" WHERE status IN ('BELUM','SEBAGIAN') GROUP BY "rumahId"`;
    tung = new Map(rows.map((r) => [r.rumahId, r.sisa]));
  }
  const batch = Date.now().toString(36);
  let antre = 0, tanpaWa = 0;
  for (const r of rumah) {
    if (target === "nunggak" && !tung.get(r.id)) continue;
    const ph = r.penghunian[0];
    if (!ph?.noWa) { tanpaWa++; continue; }
    const teks = settings.render(isi, { nama: ph.nama || "Bapak/Ibu", rumah: r.kode, tunggakan: rupiah(tung?.get(r.id) || 0), link: link.urlFor(r) });
    if (await enqueue({ tujuan: ph.noWa, jenis: "PENGUMUMAN", isi: teks, rumahId: r.id, refKey: `umum:${batch}:${r.id}` })) antre++;
  }
  return { antre, tanpaWa };
}

/** Kirim pesan teks tagihan + link rincian ke WA penghuni: semua tunggakan, atau satu bulan (tagihanId). */
const GARIS = '━━━━━━━━━━━━━━━━';
const tglLabel = (d) => new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
const kepala = async (judul, rumah, nama) => {
  const perum = (await settings.get('nama_perumahan')) || 'Perumahan';
  return `*${judul}*\n_${perum}_\n${GARIS}\n🏠 Rumah : *${rumah.kode}*\n👤 Nama  : ${nama}\n${GARIS}`;
};
/** Baris per bulan, dengan rincian komponen bila lebih dari satu. */
const rincianBulan = (bulan) => bulan.map((m) => {
  const head = `📅 *${periodeLabel(m.periode)}* — ${rupiah(m.jumlah)}`;
  return m.items.length > 1 ? head + '\n' + m.items.map((i) => `     ▫️ ${i.nama}: ${rupiah(i.nominal)}`).join('\n') : head;
});

async function pesanTagihan(rumahId, tagihanId = null) {
  const { AppError } = require('../../lib/util');
  const { rumah, ph, vars } = await varsRumah(rumahId);
  if (!ph?.noWa) throw new AppError('Penghuni rumah ini belum punya nomor WhatsApp.');
  let tg = await tunggakanRumah(rumahId);
  let list = tg.list;
  if (tagihanId) {
    list = list.filter((t) => t.id === Number(tagihanId));
    if (!list.length) throw new AppError('Tagihan itu sudah lunas atau tidak ditemukan.');
  }
  const total = list.reduce((a, t) => a + t.total - t.terbayar, 0);
  if (total <= 0) throw new AppError('Rumah ini tidak punya tunggakan.');
  const items = await prisma.tagihanItem.findMany({ where: { tagihanId: { in: list.map((t) => t.id) } }, orderBy: { urutan: 'asc' } });
  const bulan = list.slice(0, 24).map((t) => ({ periode: t.periode, jumlah: t.total - t.terbayar,
    items: items.filter((i) => i.tagihanId === t.id && i.nominal > i.terbayar).map((i) => ({ nama: i.nama, nominal: i.nominal - i.terbayar })) }));
  const lain = list.length > 24 ? `\n…dan ${list.length - 24} bulan lainnya` : '';
  const isi = `${await kepala('TAGIHAN IURAN', rumah, vars.nama)}\n\nAssalamualaikum, berikut iuran yang *belum dibayar*:\n\n${rincianBulan(bulan).join('\n')}${lain}\n${GARIS}\n💰 *TOTAL : ${rupiah(total)}*\n${GARIS}\n\n🔗 Rincian & cara bayar:\n${vars.link}\n\n_Mohon abaikan bila sudah membayar._\nTerima kasih 🙏`;
  return { ph, rumah, isi };
}

async function pesanKuitansi(pembayaranId) {
  const { AppError } = require('../../lib/util');
  const p = await prisma.pembayaran.findFirst({ where: { id: Number(pembayaranId) || 0, status: 'DIPOSTING' },
    include: { alokasi: { include: { tagihanItem: { include: { tagihan: true } } } } } });
  if (!p) throw new AppError('Pembayaran tidak ditemukan atau belum diposting.', 404);
  const { rumah, ph, vars } = await varsRumah(p.rumahId);
  if (!ph?.noWa) throw new AppError('Penghuni rumah ini belum punya nomor WhatsApp.');
  const per = new Map();
  for (const a of p.alokasi) {
    const k = a.tagihanItem.tagihan.periode;
    if (!per.has(k)) per.set(k, { periode: k, jumlah: 0, items: [] });
    const m = per.get(k); m.jumlah += a.nominal; m.items.push({ nama: a.tagihanItem.nama, nominal: a.nominal });
  }
  const bulan = [...per.values()].sort((x, y) => x.periode.localeCompare(y.periode));
  const tg = await tunggakanRumah(p.rumahId);
  const akhir = await prisma.tagihan.findFirst({ where: { rumahId: p.rumahId, status: 'LUNAS' }, orderBy: { periode: 'desc' } });
  const status = tg.total <= 0 ? `✅ Iuran *LUNAS*${akhir ? ' s.d. ' + periodeLabel(akhir.periode) : ''}` : `⚠️ Sisa tunggakan: *${rupiah(tg.total)}*`;
  const metode = p.metode === 'TUNAI' ? 'Tunai' : p.metode === 'TRANSFER' ? 'Transfer' : p.metode;
  const isi = `${await kepala('KUITANSI PEMBAYARAN', rumah, vars.nama)}\n🧾 No.     : ${p.nomor}\n🗓️ Tanggal : ${tglLabel(p.tanggal)}\n💳 Cara    : ${metode}\n\nAssalamualaikum, pembayaran berikut *sudah kami terima*:\n\n${rincianBulan(bulan).join('\n') || '-'}\n${GARIS}\n💰 *DIBAYAR : ${rupiah(p.nominal)}*\n${GARIS}\n${status}\n\n🔗 Lihat / cetak kuitansi:\n${vars.link}/kuitansi/${p.id}\n\nTerima kasih 🙏`;
  return { p, ph, isi };
}

/** Kirim pesan teks tagihan + link. */
async function kirimTagihan(rumahId, tagihanId = null) {
  const { ph, isi } = await pesanTagihan(rumahId, tagihanId);
  return { jenis: 'TAGIHAN', pesan: await enqueue({ tujuan: ph.noWa, jenis: 'TAGIHAN', isi, rumahId }) };
}

/** Kirim pesan teks kuitansi satu pembayaran + link untuk melihat/cetak kuitansi di web. */
async function kirimKuitansi(pembayaranId) {
  const { p, ph, isi } = await pesanKuitansi(pembayaranId);
  return { jenis: 'KUITANSI', pesan: await enqueue({ tujuan: ph.noWa, jenis: 'KUITANSI', isi, rumahId: p.rumahId }) };
}

const waMeUrl = (m) => `https://wa.me/${m.tujuan}?text=${encodeURIComponent(m.isi)}`;

module.exports = { kirimTagihan, kirimKuitansi, initProvider, hubungkan, putuskan, status, kirimKeWarga, enqueue, antreTagihan, antrePengingat, antreKonfirmasi, prosesAntrean, waMeUrl };
