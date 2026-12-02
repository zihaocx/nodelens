'use strict';
/* NodeLens · 认证：scrypt 密码 + 会话 Cookie */
const crypto = require('node:crypto');
const { userQ, sessQ } = require('./db');

const SESSION_TTL = 7 * 86400;          // 7 天
const COOKIE = 'nodelens_sid';

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const calc = crypto.scryptSync(password, salt, hash.length / 2);
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), calc);
  } catch { return false; }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  sessQ.ins.run(sha256(token), userId, now, now + SESSION_TTL);
  return { token, maxAge: SESSION_TTL };
}

function destroySession(token) {
  if (token) sessQ.del.run(sha256(token));
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** 从请求里取当前用户；无效会话返回 null */
function currentUser(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = sessQ.get.get(sha256(token));
  if (!row) return null;
  if (row.expires_at * 1000 < Date.now()) { destroySession(token); return null; }
  return { id: row.user_id, username: row.username, role: row.role, token };
}

function setSessionCookie(res, token, maxAge) {
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function ensureAdmin(username, password) {
  const { c } = userQ.count.get();
  if (c > 0) return null;
  userQ.ins.run(username, hashPassword(password), 'admin', Math.floor(Date.now() / 1000));
  return { username, password };
}

function newNodeToken() {
  return 'nl_' + crypto.randomBytes(24).toString('base64url');
}

module.exports = {
  hashPassword, verifyPassword, createSession, destroySession, currentUser,
  setSessionCookie, clearSessionCookie, ensureAdmin, newNodeToken, COOKIE,
};
