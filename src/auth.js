import crypto from 'node:crypto';
import { one, run, now } from './db.js';
import { config } from './config.js';

const SESSION_DAYS = 7;
const COOKIE = 'sd_session';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored) return false;
  const [, salt, hash] = stored.split('$');
  const test = crypto.scryptSync(password, salt, 64);
  const ref = Buffer.from(hash, 'hex');
  return ref.length === test.length && crypto.timingSafeEqual(ref, test);
}

export function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)', token, userId, expires.toISOString());
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: config.secureCookies, expires,
  });
}

export function destroySession(req, res) {
  const token = readCookie(req, COOKIE);
  if (token) run('DELETE FROM sessions WHERE token = ?', token);
  res.clearCookie(COOKIE);
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// Express middleware: attaches req.user (or null) and exposes it to views.
export function loadUser(req, res, next) {
  const token = readCookie(req, COOKIE);
  req.user = null;
  if (token) {
    const row = one(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ? AND u.active = 1`, token, now());
    if (row) {
      row.has_password = !!row.password_hash;
      delete row.password_hash;
      req.user = row;
      req.sessionToken = token;
    }
  }
  res.locals.user = req.user;
  next();
}

export const isStaff = (u) => !!u && (u.role === 'agent' || u.role === 'admin');

export function requireLogin(req, res, next) {
  if (req.user) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not signed in' });
  res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
}

export function requireStaff(req, res, next) {
  if (!req.user) return requireLogin(req, res, next);
  if (isStaff(req.user)) return next();
  res.status(403).render('error', { title: 'Access denied', message: 'This area is for service desk staff only.' });
}

export function requireAdmin(req, res, next) {
  if (!req.user) return requireLogin(req, res, next);
  if (req.user.role === 'admin') return next();
  res.status(403).render('error', { title: 'Access denied', message: 'Administrator access is required.' });
}

// CSRF defence: session cookie is SameSite=Lax, and every state-changing request
// must come from our own origin (checked via Origin/Referer).
export function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.startsWith('/inbound/')) return next(); // token-authenticated webhook
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return next(); // non-browser clients (curl) carry no cookies cross-site
  try {
    const o = new URL(origin);
    if (o.host === req.headers.host) return next();
  } catch { /* fall through */ }
  res.status(403).send('Cross-origin request blocked');
}
