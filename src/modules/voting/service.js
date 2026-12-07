'use strict';
// Voting warga: satu rumah satu suara. Pilihan boleh diganti sampai voting ditutup.
const prisma = require('../../lib/prisma');
const { AppError, waktu } = require('../../lib/util');
const akun = require('../warga/akun');
const link = require('../warga/link');
const wa = require('../wa/service');
const config = require('../../config');

const terbuka = (v) => v.status === 'DIBUKA' && v.selesai > new Date();
/** Status tampilan; lewat batas waktu = ditutup walau belum ditutup manual. */
exports.statusTampil = (v) => (v.status === 'DIBATALKAN' ? 'DIBATALKAN' : terbuka(v) ? 'DIBUKA' : 'DITUTUP');

/** Rumah yang berhak memilih: berpenghuni dan tidak kosong. */
exports.pemilih = async () => (await akun.daftarRumah()).filter((x) => x.ph && x.kondisi !== 'KOSONG');

exports.buat = async ({ judul, keterangan, selesai, wajib, rahasia, opsi, userId }) => {
  const daftar = opsi.map((x) => String(x).trim().slice(0, 100)).filter(Boolean);
  if (daftar.length < 2) throw new AppError('Isi minimal dua pilihan.');
  if (new Set(daftar.map((x) => x.toLowerCase())).size !== daftar.length) throw new AppError('Ada pilihan yang sama.');
  if (!(selesai > new Date())) throw new AppError('Batas memilih harus setelah sekarang.');
  return prisma.voting.create({ data: { judul, keterangan: keterangan || null, selesai, wajib, rahasia, createdById: userId, opsi: { create: daftar.map((nama, urutan) => ({ nama, urutan })) } } });
};

/** Simpan suara satu rumah. Pengurus hanya boleh mencatatkan rumah yang belum memilih. */
exports.pilih = async (votingId, rumahId, opsiId, { pengurusId = null } = {}) => {
  if (!(await exports.pemilih()).some((x) => x.id === rumahId)) throw new AppError('Rumah ini tidak terdaftar sebagai pemilih.');
  return prisma.$transaction(async (tx) => {
    // Kunci baris voting supaya suara tidak menyelip saat voting sedang ditutup.
    await tx.$queryRaw`SELECT id FROM "Voting" WHERE id = ${votingId} FOR SHARE`;
    const v = await tx.voting.findUnique({ where: { id: votingId }, include: { opsi: true } });
    if (!v) throw new AppError('Voting tidak ditemukan.', 404);
    if (!terbuka(v)) throw new AppError('Voting sudah ditutup.');
    if (!v.opsi.some((o) => o.id === opsiId)) throw new AppError('Pilih salah satu pilihan yang ada.');
    if (pengurusId) {
      const { count } = await tx.votingSuara.createMany({ data: [{ votingId, rumahId, opsiId, dicatatOlehId: pengurusId }], skipDuplicates: true });
      if (!count) throw new AppError('Rumah ini sudah memilih.');
      return v;
    }
    await tx.votingSuara.upsert({ where: { votingId_rumahId: { votingId, rumahId } }, update: { opsiId, dicatatOlehId: null }, create: { votingId, rumahId, opsiId } });
    return v;
  });
};

exports.ubahStatus = async (id, status) => {
  const { count } = await prisma.voting.updateMany({ where: { id, status: 'DIBUKA', selesai: { gt: new Date() } }, data: { status } });
  if (!count) throw new AppError('Voting ini sudah ditutup atau dibatalkan.');
};

/** Hapus permanen hanya bila belum ada suara; kalau sudah ada, dibatalkan supaya riwayatnya tetap ada. */
exports.hapus = async (id) => {
  const v = await prisma.voting.findUnique({ where: { id }, include: { _count: { select: { suara: true } } } });
  if (!v) throw new AppError('Voting tidak ditemukan.', 404);
  if (v._count.suara) throw new AppError('Sudah ada yang memilih, jadi tidak bisa dihapus. Batalkan saja votingnya.');
  await prisma.voting.delete({ where: { id } });
  return v;
};

/** Jumlah suara tiap pilihan + pemenang (kosong bila belum ada suara; lebih dari satu bila seri). */
exports.hitung = async (v) => {
  const n = new Map((await prisma.votingSuara.groupBy({ by: ['opsiId'], where: { votingId: v.id }, _count: true })).map((x) => [x.opsiId, x._count]));
  const total = [...n.values()].reduce((a, b) => a + b, 0);
  const maks = Math.max(0, ...n.values());
  const opsi = v.opsi.map((o) => { const s = n.get(o.id) || 0; return { id: o.id, nama: o.nama, suara: s, persen: total ? Math.round((s / total) * 100) : 0, unggul: maks > 0 && s === maks }; });
  return { opsi, total, pemenang: opsi.filter((o) => o.unggul).map((o) => o.nama) };
};

/** Voting untuk halaman satu rumah: yang terbuka, dan hasil yang batasnya belum lewat 30 hari. */
exports.untukRumah = async (rumahId) => {
  const sejak = new Date(Date.now() - 30 * 864e5);
  const list = await prisma.voting.findMany({ where: { status: { not: 'DIBATALKAN' }, selesai: { gte: sejak } }, orderBy: { selesai: 'asc' }, include: { opsi: { orderBy: { urutan: 'asc' } }, suara: { where: { rumahId } } } });
  if (!list.length) return [];
  const berhak = (await exports.pemilih()).some((x) => x.id === rumahId);
  const out = [];
  for (const v of list) {
    const buka = terbuka(v);
    if (buka && !berhak) continue;
    out.push({ ...v, buka, pilihan: v.suara[0]?.opsiId || null, hasil: buka ? null : await exports.hitung(v) }); // hasil baru tampil setelah ditutup
  }
  return out.sort((a, b) => b.buka - a.buka || Boolean(a.pilihan) - Boolean(b.pilihan));
};

/** Link pribadi satu rumah langsung ke voting ini (tanpa login). */
const linkRumah = (id, rumah) => `${link.urlFor(rumah)}/voting/${id}`;
exports.linkRumah = linkRumah;
/** Link umum untuk grup WA: warga masuk dengan akun rumahnya dulu. */
exports.linkGrup = (id) => `${config.APP_URL.replace(/\/$/, '')}/voting/${id}`;

/** Kirim link memilih lewat WA ke rumah yang belum memilih (paling banyak sekali sehari per rumah). */
exports.kirimLink = async (id) => {
  const v = await prisma.voting.findUnique({ where: { id }, include: { suara: { select: { rumahId: true } } } });
  if (!v || !terbuka(v)) throw new AppError('Voting sudah ditutup.');
  const sudah = new Set(v.suara.map((x) => x.rumahId));
  const belum = (await exports.pemilih()).filter((x) => !sudah.has(x.id));
  const rumah = new Map((await prisma.rumah.findMany({ where: { id: { in: belum.map((x) => x.id) } } })).map((x) => [x.id, x]));
  const hari = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  let antre = 0;
  for (const x of belum) {
    if (!x.ph.noWa) continue;
    const isi = `Assalamualaikum ${x.ph.nama} (blok ${x.kode}),\n\nMohon ikut memilih: *${v.judul}*\nBatas: ${waktu(v.selesai)}\n\nPilih lewat link ini:\n${linkRumah(id, rumah.get(x.id))}\n\nLink ini khusus untuk rumah Anda, jangan dibagikan.`;
    if (await wa.enqueue({ tujuan: x.ph.noWa, jenis: 'VOTING', isi, rumahId: x.id, refKey: `voting:${id}:${x.id}:${hari}` })) antre++;
  }
  if (antre) wa.prosesAntrean(50).catch((e) => console.error('[voting] kirim WA', e.message)); // langsung, tidak menunggu job tiap menit
  return { belum: belum.length, antre, tanpaWa: belum.filter((x) => !x.ph.noWa).length };
};
