'use strict';
// Kelola password Super Admin dari terminal server (cadangan bila WhatsApp tidak tersambung).
//   node scripts/superadmin.js ganti   → ganti password biasa (yang bisa diganti juga dari aplikasi)
//   node scripts/superadmin.js tetap   → atur password permanen (disimpan sebagai hash di .env)
// Di Docker STB: docker exec -it perumbca-app node scripts/superadmin.js ganti
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const password = require('../src/lib/password');

/** Minta input tanpa menampilkan ketikan. */
function tanya(label) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.startsWith(label)) rl.output.write(s); };
    rl.question(label, (v) => { rl.close(); process.stdout.write('\n'); resolve(v); });
  });
}

async function mintaPassword() {
  const a = await tanya('Password baru: ');
  if (!password.validateStrength(a)) throw new Error('Password minimal 6 karakter.');
  if ((await tanya('Ulangi password: ')) !== a) throw new Error('Password tidak sama.');
  return a;
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'ganti') {
    const prisma = require('../src/lib/prisma');
    const su = await prisma.user.findFirst({ where: { isSuperAdmin: true }, orderBy: { id: 'asc' } });
    if (!su) throw new Error('Akun Super Admin tidak ditemukan.');
    await prisma.user.update({ where: { id: su.id }, data: { passwordHash: await password.hash(await mintaPassword()), aktif: true } });
    console.log(`Password biasa akun ${su.username} sudah diganti.`);
    await prisma.$disconnect();
  } else if (mode === 'tetap') {
    const hash = await password.hash(await mintaPassword());
    const file = path.join(__dirname, '..', '.env');
    let isi = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const baris = `SUPERADMIN_PASSWORD_TETAP_HASH='${hash}'`;
    isi = /^SUPERADMIN_PASSWORD_TETAP_HASH=.*$/m.test(isi) ? isi.replace(/^SUPERADMIN_PASSWORD_TETAP_HASH=.*$/m, baris) : `${isi.replace(/\n?$/, '\n')}${baris}\n`;
    fs.writeFileSync(file, isi);
    console.log('Password permanen tersimpan di .env. Restart aplikasi agar berlaku.');
  } else {
    console.log('Pakai: node scripts/superadmin.js ganti | tetap');
    process.exitCode = 1;
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
