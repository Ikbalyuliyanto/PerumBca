'use strict';
// Ekspor/impor SEMUA data (database + file unggahan) untuk pindah server.
//
// Yang diunduh: ZIP berisi Excel (untuk dilihat, nomor WA disamarkan) + file .perumbca (terenkripsi, untuk impor).
// Impor menerima ZIP itu langsung atau .perumbca di dalamnya.
// Format .perumbca: MAGIC | salt(16) | iv(12) | AES-256-GCM( gzip( NDJSON ) ) | tag(16)
// Baris NDJSON: header, lalu baris data per tabel {t, r:[...]}, lalu file {f, b64}, terakhir {akhir:true}.
// Tidak ikut: sesi login, sesi WhatsApp, dan isi .env.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { once } = require('events');
const { pipeline } = require('stream');
const { pipeline: pipa } = require('stream/promises');
const { StringDecoder } = require('string_decoder');
const { promisify } = require('util');
const archiver = require('archiver');
const { Client } = require('pg');
const config = require('../../config');
const { AppError } = require('../../lib/util');
const { UPLOAD_DIR } = require('../../middleware/upload');
const excel = require('./excel');

const MAGIC = Buffer.from('PERUMBCA1\n');
const KEPALA = MAGIC.length + 16 + 12;
const TAG = 16;
const BATCH = 300;
const TANPA = ['_prisma_migrations', 'session'];
const KERJA = path.join(UPLOAD_DIR, '.pindah'); // satu volume dengan unggahan, tidak bisa diakses lewat web
const scrypt = promisify(crypto.scrypt);
const id = (s) => '"' + String(s).replace(/"/g, '""') + '"';

let sibuk = false;
async function sendiri(fn) {
  if (sibuk) throw new AppError('Ekspor/impor lain sedang berjalan. Tunggu sampai selesai.', 409);
  sibuk = true;
  try { return await fn(); } finally { sibuk = false; }
}

function fileKerja(akhiran) {
  fs.mkdirSync(KERJA, { recursive: true, mode: 0o700 });
  return path.join(KERJA, crypto.randomBytes(12).toString('hex') + akhiran);
}

async function denganKoneksi(fn) {
  const url = new URL(config.DATABASE_URL);
  for (const k of ['connection_limit', 'pool_timeout', 'schema', 'pgbouncer']) url.searchParams.delete(k);
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  try { return await fn(db); } finally { await db.end().catch(() => {}); }
}

const migrasi = async (db) => (await db.query('SELECT migration_name n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY 1')).rows.map((x) => x.n);

/** Tabel aplikasi, induk selalu sebelum anak (menurut foreign key). */
async function daftarTabel(db) {
  const kol = (await db.query("SELECT c.table_name t, c.column_name k FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name) WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE' ORDER BY 1, c.ordinal_position")).rows;
  const tabel = new Map();
  for (const x of kol) if (!TANPA.includes(x.t)) tabel.set(x.t, [...(tabel.get(x.t) || []), x.k]);
  const fk = (await db.query("SELECT a.relname anak, i.relname induk FROM pg_constraint c JOIN pg_class a ON a.oid = c.conrelid JOIN pg_class i ON i.oid = c.confrelid WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace AND c.conrelid <> c.confrelid")).rows;
  const urut = [], sudah = new Set();
  const masuk = (t) => {
    if (sudah.has(t) || !tabel.has(t)) return;
    sudah.add(t);
    for (const x of fk) if (x.anak === t) masuk(x.induk);
    urut.push(t);
  };
  for (const t of tabel.keys()) masuk(t);
  return urut.map((nama) => ({ nama, kolom: tabel.get(nama) }));
}

async function tulisEkspor(db, tujuan, sandi) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', await scrypt(sandi, salt, 32), iv);
  fs.writeFileSync(tujuan, Buffer.concat([MAGIC, salt, iv]), { mode: 0o600 });
  const gz = zlib.createGzip();
  const selesai = pipa(gz, cipher, fs.createWriteStream(tujuan, { flags: 'a' }));
  selesai.catch(() => {}); // ditangani di bawah
  const tulis = async (o) => { if (!gz.write(JSON.stringify(o) + '\n')) await Promise.race([once(gz, 'drain'), selesai]); };
  const ring = { tabel: {}, file: 0, fileHilang: 0 };
  try {
    // Satu snapshot: data tetap konsisten walaupun ada yang menginput saat ekspor.
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const tabel = await daftarTabel(db);
    await tulis({ header: 1, dibuat: new Date().toISOString(), migrasi: await migrasi(db), tabel });
    for (const t of tabel) {
      ring.tabel[t.nama] = 0;
      await db.query(`DECLARE c NO SCROLL CURSOR FOR SELECT to_jsonb(x) j FROM ${id(t.nama)} x ${t.kolom.includes('id') ? 'ORDER BY x."id"' : ''}`);
      for (;;) {
        const { rows } = await db.query(`FETCH ${BATCH} FROM c`);
        if (!rows.length) break;
        ring.tabel[t.nama] += rows.length;
        await tulis({ t: t.nama, r: rows.map((x) => x.j) });
      }
      await db.query('CLOSE c');
    }
    const berkas = (await db.query('SELECT DISTINCT path FROM "FileUpload"')).rows;
    for (const { path: p } of berkas) {
      const nama = path.basename(p);
      let isi;
      try { isi = await fs.promises.readFile(path.join(UPLOAD_DIR, nama)); } catch (e) { if (e.code !== 'ENOENT') throw e; ring.fileHilang++; continue; }
      await tulis({ f: nama, b64: isi.toString('base64') });
      ring.file++;
    }
    await tulis({ akhir: true });
    await db.query('COMMIT');
    gz.end();
    await selesai;
    await fs.promises.appendFile(tujuan, cipher.getAuthTag());
    return ring;
  } catch (e) {
    gz.destroy();
    await selesai.catch(() => {});
    await fs.promises.rm(tujuan, { force: true });
    throw e;
  }
}

/** Buat file ekspor terenkripsi. Pemanggil wajib menghapus `file` setelah dikirim. */
exports.ekspor = (sandi) => sendiri(() => denganKoneksi(async (db) => {
  const file = fileKerja('.perumbca');
  return { file, ringkasan: await tulisEkspor(db, file, sandi) };
}));

/** ZIP siap unduh: Excel yang bisa dibuka + data terenkripsi untuk impor. */
exports.eksporZip = async (sandi) => {
  const { file, ringkasan } = await exports.ekspor(sandi);
  const xlsx = fileKerja('.xlsx'), zip = fileKerja('.zip');
  try {
    await excel.tulis(xlsx);
    const z = archiver('zip', { store: true }); // isinya sudah terkompresi; impor membaca langsung dari dalam ZIP
    const selesai = pipa(z, fs.createWriteStream(zip, { mode: 0o600 }));
    z.file(xlsx, { name: '1-LIHAT-DATA.xlsx' });
    z.file(file, { name: '2-UNTUK-IMPOR.perumbca' });
    await Promise.all([z.finalize(), selesai]);
    return { file: zip, ringkasan };
  } catch (e) {
    await fs.promises.rm(zip, { force: true });
    throw e;
  } finally {
    for (const f of [file, xlsx]) await fs.promises.rm(f, { force: true });
  }
};

/** Letak data .perumbca di dalam file: seluruh file, atau isi ZIP hasil eksporZip. */
async function letakData(fh, size, salah) {
  const baca = async (pos, n) => { const b = Buffer.alloc(n); const { bytesRead } = await fh.read(b, 0, n, pos); if (bytesRead !== n) throw salah(); return b; };
  if ((await baca(0, 4)).readUInt32LE(0) !== 0x04034b50) return { mulai: 0, panjang: size };
  const ekor = await baca(Math.max(0, size - 65557), Math.min(size, 65557));
  const e = ekor.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (e < 0 || e + 22 > ekor.length) throw salah();
  const panjangPusat = ekor.readUInt32LE(e + 12);
  if (panjangPusat > 1024 * 1024) throw salah();
  const pusat = await baca(ekor.readUInt32LE(e + 16), panjangPusat);
  for (let p = 0; p + 46 <= pusat.length && pusat.readUInt32LE(p) === 0x02014b50;) {
    const nNama = pusat.readUInt16LE(p + 28);
    if (pusat.toString('utf8', p + 46, p + 46 + nNama).endsWith('.perumbca')) {
      if (pusat.readUInt16LE(p + 10) !== 0) throw new AppError('ZIP ini sudah dibuat ulang. Buka ZIP-nya, lalu pilih file 2-UNTUK-IMPOR.perumbca di dalamnya.');
      const lokal = pusat.readUInt32LE(p + 42), h = await baca(lokal, 30);
      return { mulai: lokal + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), panjang: pusat.readUInt32LE(p + 20) };
    }
    p += 46 + nNama + pusat.readUInt16LE(p + 30) + pusat.readUInt16LE(p + 32);
  }
  if (pusat.includes('xl/workbook.xml')) throw new AppError('File Excel hanya untuk dilihat. Untuk impor, pilih file ZIP hasil unduhan.');
  throw salah();
}

async function bukaFile(file, sandi) {
  const { size: ukuran } = await fs.promises.stat(file);
  const salah = () => new AppError('File ini bukan hasil ekspor aplikasi iuran, atau tidak lengkap.');
  if (ukuran < KEPALA + TAG + 1) throw salah();
  const fh = await fs.promises.open(file);
  const kepala = Buffer.alloc(KEPALA), tag = Buffer.alloc(TAG);
  let mulai, size;
  try {
    ({ mulai, panjang: size } = await letakData(fh, ukuran, salah));
    if (size < KEPALA + TAG + 1 || mulai + size > ukuran) throw salah();
    await fh.read(kepala, 0, KEPALA, mulai); await fh.read(tag, 0, TAG, mulai + size - TAG);
  } finally { await fh.close(); }
  if (!kepala.subarray(0, MAGIC.length).equals(MAGIC)) throw salah();
  const kunci = await scrypt(sandi, kepala.subarray(MAGIC.length, MAGIC.length + 16), 32);
  const buka = () => crypto.createDecipheriv('aes-256-gcm', kunci, kepala.subarray(MAGIC.length + 16)).setAuthTag(tag);
  const baca = () => fs.createReadStream(file, { start: mulai + KEPALA, end: mulai + size - TAG - 1 });
  // Putaran pertama hanya memastikan password benar & file utuh, sebelum satu data pun disentuh.
  try {
    const d = buka();
    for await (const c of baca()) d.update(c);
    d.final();
  } catch { throw new AppError('Password file salah, atau filenya rusak / tidak lengkap.'); }
  return async function* baris() {
    const gz = zlib.createGunzip();
    pipeline(baca(), buka(), gz, () => {}); // error diteruskan ke gz → terlempar di for-await
    const dec = new StringDecoder('utf8');
    let sisa = [];
    for await (const c of gz) {
      const bagian = dec.write(c).split('\n');
      for (let i = 0; i < bagian.length - 1; i++) { sisa.push(bagian[i]); yield JSON.parse(sisa.join('')); sisa = []; }
      sisa.push(bagian[bagian.length - 1]);
    }
  };
}

/**
 * Ganti SEMUA data server ini dengan isi file. Satu transaksi: gagal di tengah = data lama utuh.
 * Bila server sudah berisi data rumah, data lamanya diekspor dulu (password sama).
 */
exports.impor = (file, sandi) => sendiri(async () => {
  const baris = await bukaFile(file, sandi);
  return denganKoneksi(async (db) => {
    let cadangan = null;
    const staging = fileKerja('');
    const cekHeader = async (h) => {
      if (!h?.header) throw new AppError('Isi file ekspor tidak dikenali.');
      const sini = await migrasi(db);
      // File dari versi lebih lama boleh (tabel barunya kosong); dari versi lebih baru tidak.
      if (!Array.isArray(h.migrasi) || !h.migrasi.length || h.migrasi.length > sini.length || h.migrasi.some((m, i) => m !== sini[i])) throw new AppError('Versi aplikasi di server ini lebih lama dari file ekspornya. Perbarui dulu aplikasi di server ini.');
    };
    for await (const x of baris()) { await cekHeader(x); break; }
    if ((await db.query('SELECT 1 FROM "Rumah" LIMIT 1')).rowCount) {
      const nama = path.join(KERJA, `sebelum-impor-${new Date().toISOString().replace(/[:.]/g, '-')}.perumbca`);
      await tulisEkspor(db, nama, sandi);
      cadangan = path.basename(nama);
    }
    fs.mkdirSync(staging, { mode: 0o700 });
    const ring = { tabel: {}, file: 0, cadangan, dibuat: null };
    try {
      await db.query('BEGIN');
      await db.query("SET LOCAL lock_timeout = '15s'");
      const tabel = await daftarTabel(db);
      const peta = new Map(tabel.map((t) => [t.nama, t]));
      const kolomFile = new Map();
      await db.query(`TRUNCATE ${[...peta.keys(), 'session'].map(id).join(', ')} RESTART IDENTITY`);
      let lengkap = false;
      for await (const x of baris()) {
        if (x.header) { ring.dibuat = x.dibuat; for (const t of x.tabel) kolomFile.set(t.nama, t.kolom); continue; }
        if (x.akhir) { lengkap = true; continue; }
        if (x.t) {
          const t = peta.get(x.t);
          if (!t) throw new AppError(`Tabel ${x.t} tidak dikenal di server ini.`);
          const kol = (kolomFile.get(x.t) || []).filter((k) => t.kolom.includes(k)).map(id).join(', ');
          await db.query(`INSERT INTO ${id(x.t)} (${kol}) SELECT ${kol} FROM jsonb_populate_recordset(NULL::${id(x.t)}, $1::jsonb)`, [JSON.stringify(x.r)]);
          ring.tabel[x.t] = (ring.tabel[x.t] || 0) + x.r.length;
          continue;
        }
        if (x.f) {
          if (!/^[a-zA-Z0-9_-]+(\.[a-z0-9]+)?$/.test(x.f)) throw new AppError('Nama file unggahan di dalam ekspor tidak valid.');
          await fs.promises.writeFile(path.join(staging, x.f), Buffer.from(x.b64, 'base64'));
          ring.file++;
        }
      }
      if (!lengkap) throw new AppError('File ekspor tidak lengkap.');
      if (!(await db.query('SELECT 1 FROM "User" WHERE "isSuperAdmin" AND aktif LIMIT 1')).rowCount) throw new AppError('File ekspor tidak punya akun Super Admin aktif, jadi dibatalkan.');
      // Nomor urut id dilanjutkan dari data terakhir.
      for (const t of tabel) {
        if (!t.kolom.includes('id')) continue;
        const s = (await db.query('SELECT pg_get_serial_sequence($1, $2) s', [id(t.nama), 'id'])).rows[0].s;
        if (s) await db.query(`SELECT setval($1, GREATEST((SELECT COALESCE(MAX(id), 0) FROM ${id(t.nama)}), 1), EXISTS (SELECT 1 FROM ${id(t.nama)}))`, [s]);
      }
      // Antrean WA milik server lama jangan terkirim dua kali dari server ini.
      await db.query(`UPDATE "WaPesan" SET status = 'GAGAL', error = 'Tidak dikirim: antrean dari server lama' WHERE status = 'ANTRI'`);
      await db.query(`INSERT INTO "AuditLog" (aksi, entitas, data) VALUES ('DATA_IMPOR', 'Sistem', $1::jsonb)`, [JSON.stringify(ring)]);
      for (const f of await fs.promises.readdir(staging)) await fs.promises.rename(path.join(staging, f), path.join(UPLOAD_DIR, f));
      await db.query('COMMIT');
      return ring;
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      if (cadangan) await fs.promises.rm(path.join(KERJA, cadangan), { force: true }); // data lama utuh, cadangan tidak perlu
      throw e;
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  });
});
exports.fileKerja = fileKerja;
