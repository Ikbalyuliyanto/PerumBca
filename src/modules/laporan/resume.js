// Resume bulanan kas: per bulan → saldo awal, pemasukan per dana, daftar pengeluaran, saldo akhir.
// Semua dana digabung (kas perumahan). Pindah antar dana diabaikan (uangnya tetap di kas).
// Pembalik mengurangi baris asalnya (pemasukan/pengeluaran) supaya total tetap sama dengan buku kas.
const prisma = require('../../lib/prisma');
const { addPeriode } = require('../../lib/util');

const awalBulan = (p) => new Date(`${p}-01T00:00:00+07:00`);
const jam0 = (t) => new Date(`${t}T00:00:00+07:00`);
const besok = (t) => { const x = new Date(`${t}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

/** dari/sampai: "YYYY-MM" (bulan penuh) atau "YYYY-MM-DD" (bulan pertama/terakhir dipotong sesuai tanggal). */
async function data(dari, sampai) {
  const dariP = dari.slice(0, 7), sampaiP = sampai.slice(0, 7);
  const awal = dari.length > 7 ? jam0(dari) : awalBulan(dariP);
  const akhir = sampai.length > 7 ? jam0(besok(sampai)) : awalBulan(addPeriode(sampaiP, 1));
  const [[{ s }], entries, dana] = await Promise.all([
    prisma.$queryRaw`SELECT COALESCE(SUM(CASE WHEN arah = 'MASUK' THEN nominal ELSE -nominal END), 0)::bigint AS s FROM "LedgerEntry" WHERE tanggal < ${awal}`,
    prisma.ledgerEntry.findMany({ where: { tanggal: { gte: awal, lt: akhir } }, orderBy: [{ tanggal: 'asc' }, { id: 'asc' }] }),
    prisma.dana.findMany(),
  ]);
  const namaDana = new Map(dana.map((d) => [d.id, d.nama]));
  // Entri asal dari pembalik (bisa di bulan sebelumnya) — perlu tahu arah aslinya.
  const asalIds = entries.filter((e) => e.membalikId).map((e) => e.membalikId);
  const asal = new Map((await prisma.ledgerEntry.findMany({ where: { id: { in: asalIds } } })).map((e) => [e.id, e]));
  const pIds = [...new Set(entries.filter((e) => e.sumberTipe === 'PENGELUARAN' && e.sumberId).map((e) => e.sumberId))];
  const pengeluaran = new Map((await prisma.pengeluaran.findMany({ where: { id: { in: pIds } } })).map((p) => [p.id, p]));

  const bulan = [];
  let saldo = Number(s);
  for (let p = dariP; p <= sampaiP; p = addPeriode(p, 1)) {
    const mulai = new Date(Math.max(awalBulan(p), awal)), selesai = new Date(Math.min(awalBulan(addPeriode(p, 1)), akhir));
    const masuk = new Map(); // label → nominal
    const keluar = [];
    for (const e of entries) {
      if (e.tanggal < mulai || e.tanggal >= selesai || e.sumberTipe === 'PINDAH') continue;
      const sumber = e.membalikId ? asal.get(e.membalikId) : e;
      const tanda = e.membalikId ? -1 : 1;
      if ((sumber?.arah || e.arah) === 'MASUK') {
        const label = sumber?.jenis === 'SALDO_AWAL' ? 'Saldo awal (input)' : namaDana.get(e.danaId) || 'Lainnya';
        masuk.set(label, (masuk.get(label) || 0) + tanda * e.nominal);
      } else {
        const pg = e.sumberTipe === 'PENGELUARAN' ? pengeluaran.get(e.sumberId) : null;
        const nama = pg ? pg.alasan : (sumber?.keterangan || e.keterangan || 'Pengeluaran');
        keluar.push({ nama: (tanda < 0 ? 'Batal: ' : '') + nama, tanggal: e.tanggal, nominal: tanda * e.nominal });
      }
    }
    const pemasukan = [...masuk].map(([nama, nominal]) => ({ nama, nominal })).filter((x) => x.nominal);
    const totalMasuk = pemasukan.reduce((a, x) => a + x.nominal, 0);
    const totalKeluar = keluar.reduce((a, x) => a + x.nominal, 0);
    const b = { periode: p, saldoAwal: saldo, pemasukan, jumlah: saldo + totalMasuk, keluar, totalKeluar };
    b.saldoAkhir = b.jumlah - totalKeluar;
    saldo = b.saldoAkhir;
    bulan.push(b);
  }
  return bulan;
}

module.exports = { data };
