'use strict';
// Link pribadi anggota ronda: /ronda/<payload>.<hmac>. Dicabut dengan menaikkan RondaAnggota.tokenVersi.
const crypto = require('crypto');
const config = require('../../config');
const prisma = require('../../lib/prisma');

const KEY = crypto.createHash('sha256').update('ronda-link:' + config.SESSION_SECRET).digest();
const sign = (payload) => crypto.createHmac('sha256', KEY).update(payload).digest('base64url').slice(0, 32);

exports.tokenFor = (a) => {
  const payload = Buffer.from(`${a.id}:${a.tokenVersi}`).toString('base64url');
  return `${payload}.${sign(payload)}`;
};

exports.urlFor = (a) => `${config.APP_URL.replace(/\/$/, '')}/ronda/${exports.tokenFor(a)}`;

exports.resolve = async (token) => {
  if (typeof token !== 'string' || token.length > 120) return null;
  const [payload, mac] = token.split('.');
  if (!payload || !mac) return null;
  const expect = sign(payload);
  if (mac.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  const [id, versi] = Buffer.from(payload, 'base64url').toString().split(':').map(Number);
  if (!Number.isInteger(id)) return null;
  const a = await prisma.rondaAnggota.findUnique({ where: { id } });
  if (!a || a.tokenVersi !== versi || !a.aktif) return null;
  return a;
};
