'use strict';
// Antrean WhatsApp dengan retry. Bila WhatsApp tertaut (Baileys, scan QR di Admin → WhatsApp)
// pesan terkirim otomatis; bila belum, pesan tetap antre & bisa dikirim manual via wa.me.
const prisma = require('../../lib/prisma');
const config = require('../../config');
const settings = require('../../lib/settings');
const { rupiah, periodeLabel, normWa } = require('../../lib/util');
const link = require('../warga/link');
const { tunggakanRumah } = require('../iuran/service');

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
async function enqueue({ tujuan, jenis, isi, rumahId = null, refKey = null }) {
  const no = normWa(tujuan);
  if (!no) return null;
  try {
    return await prisma.waPesan.create({ data: { tujuan: no, jenis, isi, rumahId, refKey } });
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

async function antreKonfirmasi(pembayaranId) {
  const p = await prisma.pembayaran.findUnique({ where: { id: pembayaranId } });
  if (!p) return null;
  const s = await settings.all();
  const { ph, vars } = await varsRumah(p.rumahId);
  if (!ph?.noWa) return null;
  const isi = settings.render(s.template_konfirmasi, { ...vars, nomor: p.nomor, nominal: rupiah(p.nominal) });
  return enqueue({ tujuan: ph.noWa, jenis: 'KONFIRMASI', isi, rumahId: p.rumahId, refKey: `konfirmasi:${p.id}` });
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
      await provider.send(m.tujuan, m.isi);
      await prisma.waPesan.update({ where: { id: m.id }, data: { status: 'TERKIRIM', sentAt: new Date(), percobaan: { increment: 1 }, error: null } });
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

const waMeUrl = (m) => `https://wa.me/${m.tujuan}?text=${encodeURIComponent(m.isi)}`;

module.exports = { initProvider, hubungkan, putuskan, status, kirimKeWarga, enqueue, antreTagihan, antrePengingat, antreKonfirmasi, prosesAntrean, waMeUrl };
