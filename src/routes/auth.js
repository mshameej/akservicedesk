import { Router } from 'express';
import { one, run, now } from '../db.js';
import { audit } from '../audit.js';
import { config } from '../config.js';
import {
  createSession, destroySession, verifyPassword, hashPassword, requireLogin, isStaff,
} from '../auth.js';
import { entraEnabled, beginLogin, completeLogin } from '../entra.js';

const r = Router();

// Basic brute-force protection: max 10 failed logins per IP+email per 15 minutes.
const failures = new Map();
const tooMany = (key) => {
  const f = failures.get(key);
  return f && f.count >= 10 && Date.now() - f.first < 15 * 60000;
};
const fail = (key) => {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > 15 * 60000) failures.set(key, { count: 1, first: Date.now() });
  else f.count++;
};

const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : null);
const home = (u) => (isStaff(u) ? '/agent' : '/portal');

r.get('/', (req, res) => res.redirect(req.user ? home(req.user) : '/login'));

// With ENTRA_SSO_ONLY=true the password form is hidden; /login?local=1 keeps a break-glass
// password sign-in for administrators.
const showPassword = (req) => !(entraEnabled && config.entra.ssoOnly) || req.query.local === '1' || req.body?.local === '1';
const loginView = (req, extra = {}) => ({
  title: 'Sign in', next: safeNext(req.query.next || req.body?.next), error: null, email: '',
  entraEnabled, showPassword: showPassword(req), local: req.query.local === '1' || req.body?.local === '1',
  allowRegister: config.allowSelfRegistration && !(entraEnabled && config.entra.ssoOnly), ...extra,
});

r.get('/login', (req, res) => {
  if (req.user) return res.redirect(home(req.user));
  res.render('login', loginView(req, { error: req.query.error ? String(req.query.error).slice(0, 200) : null }));
});

r.get('/auth/entra/login', (req, res) => {
  if (!entraEnabled) return res.redirect('/login');
  const { url, state } = beginLogin(safeNext(req.query.next));
  res.cookie('sd_oidc', state, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge: 10 * 60 * 1000, path: '/auth/entra' });
  res.redirect(url);
});

r.get('/auth/entra/callback', async (req, res) => {
  if (!entraEnabled) return res.redirect('/login');
  const cookieState = (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === 'sd_oidc')?.[1];
  res.clearCookie('sd_oidc', { path: '/auth/entra' });
  if (req.query.error) {
    const msg = req.query.error === 'access_denied' ? 'Sign-in was cancelled.' : 'Microsoft sign-in failed. Please try again.';
    console.error('[entra] authorize error:', req.query.error, req.query.error_description);
    return res.redirect(`/login?error=${encodeURIComponent(msg)}`);
  }
  try {
    const saved = String(req.query.state || '');
    const nextRow = saved ? one('SELECT next FROM oidc_states WHERE state = ?', saved) : null;
    const u = await completeLogin({ code: String(req.query.code || ''), state: saved, cookieState: cookieState ? decodeURIComponent(cookieState) : null });
    createSession(res, u.id);
    audit(u, 'auth.login', null, 'Microsoft Entra ID', req);
    res.redirect(safeNext(nextRow?.next) || home(u));
  } catch (err) {
    console.error('[entra] sign-in failed:', err.message);
    audit('entra', 'auth.login_failed', null, err.message, req);
    res.redirect(`/login?error=${encodeURIComponent(err.message)}`);
  }
});

r.post('/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const key = `${req.ip}|${email}`;
  const next = safeNext(req.body.next);
  if (!showPassword(req)) return res.redirect('/login');
  if (tooMany(key)) {
    return res.status(429).render('login', loginView(req, { email, error: 'Too many attempts. Please wait 15 minutes and try again.' }));
  }
  const u = one('SELECT * FROM users WHERE email = ? AND active = 1', email);
  if (!u || !verifyPassword(String(req.body.password || ''), u.password_hash)) {
    fail(key);
    audit(email || 'unknown', 'auth.login_failed', email, 'password', req);
    return res.status(401).render('login', loginView(req, { email, error: 'Incorrect email or password.' }));
  }
  if (entraEnabled && config.entra.ssoOnly && u.role !== 'admin') {
    return res.status(403).render('login', loginView(req, { email, error: 'Please use “Sign in with Microsoft”.' }));
  }
  failures.delete(key);
  createSession(res, u.id);
  audit(u, 'auth.login', null, 'password', req);
  res.redirect(next || home(u));
});

r.post('/logout', (req, res) => {
  destroySession(req, res);
  res.redirect('/login');
});

const registrationOpen = () => config.allowSelfRegistration && !(entraEnabled && config.entra.ssoOnly);

r.get('/register', (req, res) => {
  if (!registrationOpen()) return res.redirect('/login');
  res.render('register', { title: 'Create account', error: null, form: {} });
});

r.post('/register', (req, res) => {
  if (!registrationOpen()) return res.redirect('/login');
  const form = {
    name: String(req.body.name || '').trim(), email: String(req.body.email || '').trim().toLowerCase(),
    department: String(req.body.department || '').trim(),
  };
  const password = String(req.body.password || '');
  let error = null;
  if (!form.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email)) error = 'Please enter your name and a valid email address.';
  else if (password.length < 8) error = 'Password must be at least 8 characters.';
  else if (process.env.ALLOWED_EMAIL_DOMAINS
    && !process.env.ALLOWED_EMAIL_DOMAINS.split(',').map((d) => d.trim().toLowerCase()).includes(form.email.split('@')[1])) {
    error = 'Please register with your company email address.';
  }
  const existing = !error && one('SELECT * FROM users WHERE email = ?', form.email);
  if (existing && existing.password_hash) error = 'An account with this email already exists. Please sign in.';
  if (error) return res.status(400).render('register', { title: 'Create account', error, form });

  let id;
  if (existing) {
    // Account auto-created from an inbound email: let the person claim it.
    run('UPDATE users SET name = ?, department = ?, password_hash = ? WHERE id = ?', form.name, form.department, hashPassword(password), existing.id);
    id = existing.id;
  } else {
    id = Number(run('INSERT INTO users (name, email, password_hash, role, department, created_at) VALUES (?,?,?,?,?,?)',
      form.name, form.email, hashPassword(password), 'requester', form.department, now()).lastInsertRowid);
  }
  createSession(res, id);
  res.redirect('/portal');
});

r.get('/profile', requireLogin, (req, res) => res.render('profile', { title: 'My profile', msg: null, error: null }));

r.post('/profile', requireLogin, (req, res) => {
  const name = String(req.body.name || '').trim() || req.user.name;
  run('UPDATE users SET name = ?, department = ?, phone = ?, location = ? WHERE id = ?', name, String(req.body.department || ''),
    String(req.body.phone || ''), String(req.body.location || '').trim() || null, req.user.id);
  let error = null;
  let msg = 'Profile updated.';
  if (req.body.new_password) {
    const u = one('SELECT password_hash FROM users WHERE id = ?', req.user.id);
    if (!verifyPassword(String(req.body.current_password || ''), u.password_hash)) { error = 'Current password is incorrect.'; msg = null; }
    else if (String(req.body.new_password).length < 8) { error = 'New password must be at least 8 characters.'; msg = null; }
    else {
      run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(req.body.new_password)), req.user.id);
      run('DELETE FROM sessions WHERE user_id = ? AND token != ?', req.user.id, req.sessionToken);
      msg = 'Profile and password updated.';
    }
  }
  res.locals.user = { ...req.user, ...one('SELECT name, department, phone, location FROM users WHERE id = ?', req.user.id) };
  res.render('profile', { title: 'My profile', msg, error });
});

export default r;
