'use strict';
// Provider Baileys (gratis, tanpa browser). Dinyalakan dari Admin → WhatsApp (scan QR di halaman),
// atau otomatis saat start bila sesi tersimpan / WA_PROVIDER=baileys.
const fs = require('fs');
const path = require('path');
const config = require('../../config');

const AUTH = path.resolve(config.WA_AUTH_DIR);
let sock = null;
let state = 'OFF'; // OFF | CONNECTING | QR | OPEN
let lastQr = null;
let info = 'Belum terhubung';
let nomor = null;
let wantOn = false;
let retryTimer = null;

// Pesan terkirim disimpan sebentar: bila HP penerima gagal mendekripsi, ia minta kirim ulang lewat
// getMessage. Tanpa ini pesan tertahan di "Waiting for this message" (Menunggu pesan ini).
const TERKIRIM = new Map();
const MAKS_SIMPAN = 500;
function simpanTerkirim(m) {
  if (!m?.key?.id || !m.message) return;
  TERKIRIM.set(m.key.id, m.message);
  if (TERKIRIM.size > MAKS_SIMPAN) TERKIRIM.delete(TERKIRIM.keys().next().value);
}

const punyaSesi = () => fs.existsSync(path.join(AUTH, 'creds.json'));

async function start() {
  if (sock && state !== 'OFF') return;
  wantOn = true;
  let baileys;
  try { baileys = require('baileys'); } catch { info = 'Paket baileys tidak terpasang'; return; }
  const makeWASocket = baileys.default || baileys.makeWASocket;
  const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = baileys;
  fs.mkdirSync(AUTH, { recursive: true });
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* pakai default */ }
  const silent = { level: 'silent', child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
  state = 'CONNECTING'; info = 'Menyambung…';
  const keys = makeCacheableSignalKeyStore ? makeCacheableSignalKeyStore(auth.keys, silent) : auth.keys;
  const s = makeWASocket({
    auth: { creds: auth.creds, keys }, version, logger: silent,
    getMessage: async (key) => TERKIRIM.get(key.id), printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false, browser: ['Iuran Perumahan', 'Chrome', '1.0'],
  });
  sock = s;
  s.ev.on('creds.update', saveCreds);
  s.ev.on('connection.update', (u) => {
    if (sock !== s) return; // socket lama
    if (u.qr) { lastQr = u.qr; state = 'QR'; info = 'Scan QR dari HP: WhatsApp → Perangkat tertaut → Tautkan perangkat'; }
    if (u.connection === 'open') {
      state = 'OPEN'; lastQr = null; nomor = s.user?.id?.split(':')[0] || null;
      info = `Terhubung sebagai ${nomor || '?'}`; console.log('[wa]', info);
    }
    if (u.connection === 'close') {
      sock = null; lastQr = null;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        state = 'OFF'; nomor = null; info = 'Sesi WhatsApp dilepas dari HP. Klik Hubungkan untuk scan ulang.';
        fs.rmSync(AUTH, { recursive: true, force: true });
        return;
      }
      if (!wantOn) { state = 'OFF'; info = 'Belum terhubung'; return; }
      state = 'CONNECTING'; info = `Terputus (${code ?? '?'}), menyambung ulang…`;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => start().catch((e) => console.error('[wa] restart gagal', e.message)), 5000);
    }
  });
}

/** Putuskan & hapus sesi (perlu scan ulang). */
async function logout() {
  wantOn = false; clearTimeout(retryTimer);
  const s = sock; sock = null;
  try { if (s) await s.logout(); } catch { /* abaikan */ }
  try { s?.end?.(); } catch { /* abaikan */ }
  fs.rmSync(AUTH, { recursive: true, force: true });
  state = 'OFF'; lastQr = null; nomor = null; info = 'Belum terhubung';
}

/** Kirim teks, atau foto (gambar = Buffer PNG/JPG) dengan teks sebagai keterangan. */
async function send(no, text, gambar = null) {
  if (!sock || state !== 'OPEN') throw new Error('WhatsApp belum terhubung');
  const jid = `${no}@s.whatsapp.net`;
  const [r] = await sock.onWhatsApp(jid);
  if (!r?.exists) throw new Error('Nomor tidak terdaftar di WhatsApp');
  const m = await sock.sendMessage(r.jid, gambar ? { image: gambar, caption: text } : { text });
  simpanTerkirim(m);
}

module.exports = { start, logout, send, punyaSesi, status: () => ({ state, connected: state === 'OPEN', info, qr: lastQr, nomor }) };
