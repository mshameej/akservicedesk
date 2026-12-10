import { Router } from 'express';
import crypto from 'node:crypto';
import multer from 'multer';
import { one, all, run, now } from '../db.js';
import { requireAdmin, hashPassword } from '../auth.js';
import { processInboundEmail } from '../inbound.js';
import { mailStatus } from '../mailer.js';
import { aiEnabled } from '../chatbot.js';
import { entraEnabled } from '../entra.js';
import { config } from '../config.js';
import { ticketNumber } from '../tickets.js';
import { audit } from '../audit.js';
import { brand, saveBranding, saveLogo, removeLogo, brandingStatus } from '../branding.js';
import {
  WEEKDAYS, isValidTimezone, loadSchedule, isOpen, describeSchedule,
} from '../businessHours.js';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const timezones = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return []; } })();

const r = Router();
r.use('/admin', requireAdmin);

r.get('/admin', (req, res) => res.redirect('/admin/users'));

// ------------------------------------------------------------------ branding
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } }).single('logo');
const brandingPage = (res, extra = {}) => res.render('admin/branding', { title: 'Branding', b: brand(), status: brandingStatus(), flash: null, error: null, ...extra });

r.get('/admin/branding', (req, res) => brandingPage(res, { flash: req.query.flash || null }));
r.post('/admin/branding', (req, res) => {
  try {
    saveBranding(req.body);
    audit(req.user, 'branding.saved', null, null, req);
    res.redirect('/admin/branding?flash=Branding saved');
  } catch (e) { brandingPage(res.status(400), { error: e.message }); }
});
r.post('/admin/branding/logo', (req, res) => {
  logoUpload(req, res, (err) => {
    try {
      if (err) throw new Error(err.code === 'LIMIT_FILE_SIZE' ? 'The logo must be 2 MB or smaller.' : err.message);
      if (!req.file) throw new Error('Choose an image file to upload.');
      saveLogo(req.file.buffer);
      audit(req.user, 'branding.logo', null, `${req.file.size} bytes`, req);
      res.redirect('/admin/branding?flash=Logo updated');
    } catch (e) { brandingPage(res.status(400), { error: e.message }); }
  });
});
r.post('/admin/branding/logo/delete', (req, res) => { removeLogo(); res.redirect('/admin/branding?flash=Logo removed'); });

r.get('/admin/users', (req, res) => {
  const role = ['requester', 'agent', 'admin'].includes(req.query.role) ? req.query.role : null;
  const q = String(req.query.q || '');
  const rows = all(`SELECT u.*, (SELECT COUNT(*) FROM tickets t WHERE t.requester_id = u.id) tickets FROM users u
     WHERE u.is_system = 0 ${role ? 'AND role = ?' : ''} ${q ? 'AND (name LIKE ? OR email LIKE ?)' : ''} ORDER BY role != 'admin', role != 'agent', name LIMIT 500`,
  ...(role ? [role] : []), ...(q ? [`%${q}%`, `%${q}%`] : []));
  res.render('admin/users', { title: 'Users', rows, role, q, flash: req.query.flash || null, teams: all('SELECT id, name FROM teams ORDER BY name'),
    managerEmail: Object.fromEntries(all('SELECT u.id, m.email FROM users u JOIN users m ON m.id = u.manager_id').map((x) => [x.id, x.email])) });
});

// Managers approve their team's catalog requests; synced from Entra ID at sign-in, or set here by email.
const managerIdFor = (email) => {
  const e = String(email || '').trim().toLowerCase();
  return e ? one('SELECT id FROM users WHERE email = ? AND is_system = 0', e)?.id || null : null;
};

r.post('/admin/users', (req, res) => {
  const f = req.body;
  const email = String(f.email || '').trim().toLowerCase();
  if (!email.includes('@') || !f.name) return res.redirect('/admin/users?flash=Name+and+email+are+required');
  if (one('SELECT 1 FROM users WHERE email = ?', email)) return res.redirect('/admin/users?flash=Email+already+exists');
  const password = f.password || crypto.randomBytes(9).toString('base64url');
  const role = ['requester', 'agent', 'admin'].includes(f.role) ? f.role : 'requester';
  const team = f.team_id || (role !== 'requester' ? one('SELECT id FROM teams WHERE is_default = 1')?.id : null) || null;
  run('INSERT INTO users (name, email, password_hash, role, department, location, team_id, phone, manager_id, cab_member, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    String(f.name).trim(), email, hashPassword(password), role, f.department || '', String(f.location || '').trim() || null, team,
    String(f.phone || '').trim() || null, managerIdFor(f.manager_email), f.cab_member === 'on' && role !== 'requester' ? 1 : 0, now());
  audit(req.user, 'user.created', email, { role }, req);
  res.redirect(`/admin/users?flash=${encodeURIComponent(`User created. ${f.password ? '' : `Temporary password: ${password}`}`)}`);
});

r.post('/admin/users/:id', (req, res) => {
  const id = Number(req.params.id);
  const f = req.body;
  if (id === req.user.id && (f.role !== 'admin' || f.active !== 'on')) {
    return res.redirect('/admin/users?flash=You+cannot+remove+your+own+admin+access');
  }
  const before = one('SELECT * FROM users WHERE id = ?', id);
  const role = ['requester', 'agent', 'admin'].includes(f.role) ? f.role : 'requester';
  const mid = managerIdFor(f.manager_email);
  const managerId = mid && mid !== id ? mid : null;
  run('UPDATE users SET name=?, role=?, department=?, location=?, team_id=?, active=?, phone=?, manager_id=?, cab_member=? WHERE id=?', String(f.name || '').trim(),
    role, f.department || '', String(f.location || '').trim() || null,
    f.team_id || null, f.active === 'on' ? 1 : 0, String(f.phone || '').trim() || null, managerId, f.cab_member === 'on' && role !== 'requester' ? 1 : 0, id);
  const diff = ['role', 'active', 'team_id', 'manager_id', 'cab_member'].filter((k) => String(before?.[k] ?? '') !== String(({ role, active: f.active === 'on' ? 1 : 0, team_id: f.team_id || '', manager_id: managerId ?? '', cab_member: f.cab_member === 'on' && role !== 'requester' ? 1 : 0 })[k] ?? ''));
  audit(req.user, 'user.updated', before?.email, diff.length ? `changed ${diff.join(', ')}` : null, req);
  if (f.active !== 'on') run('DELETE FROM sessions WHERE user_id = ?', id);
  let flash = 'User updated';
  if (f.reset_password === 'on') {
    const pw = crypto.randomBytes(9).toString('base64url');
    run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(pw), id);
    run('DELETE FROM sessions WHERE user_id = ?', id);
    flash = `Password reset. Temporary password: ${pw}`;
    audit(req.user, 'user.password_reset', before?.email, null, req);
  }
  res.redirect(`/admin/users?flash=${encodeURIComponent(flash)}`);
});

r.get('/admin/settings', (req, res) => {
  res.render('admin/settings', {
    title: 'Settings',
    sla: all("SELECT * FROM sla_policies ORDER BY CASE priority WHEN 'Critical' THEN 0 WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END"),
    categories: all(`SELECT c.*, (SELECT COUNT(*) FROM tickets t WHERE t.category_id = c.id) n FROM categories c ORDER BY name`),
    agents: all("SELECT id, name FROM users WHERE role IN ('agent','admin') AND active = 1 ORDER BY name"),
    teams: all('SELECT id, name FROM teams ORDER BY name'),
    canned: all('SELECT * FROM canned_responses ORDER BY title'),
    status: { mail: mailStatus(), imap: config.imap.host ? `IMAP ${config.imap.user}@${config.imap.host} every ${config.imap.pollSeconds}s` : 'IMAP not configured', ai: aiEnabled ? `Claude (${config.ai.model})` : 'Rule-based (set ANTHROPIC_API_KEY to enable Claude)', webhook: !!config.inboundWebhookToken,
      sso: entraEnabled ? `Microsoft Entra ID${config.entra.ssoOnly ? ' only (password sign-in for admins at /login?local=1)' : ' + service desk passwords'}${config.entra.syncRoles ? ', roles from Entra app roles' : ''}` : 'Service desk passwords (set ENTRA_* variables for Microsoft sign-in)' },
    flash: req.query.flash || null,
  });
});

r.post('/admin/sla', (req, res) => {
  for (const p of ['Critical', 'High', 'Medium', 'Low']) {
    const resp = Math.max(1, Number(req.body[`${p}_response`]) || 0);
    const resl = Math.max(1, Number(req.body[`${p}_resolution`]) || 0);
    run('UPDATE sla_policies SET response_mins = ?, resolution_mins = ? WHERE priority = ?', Math.round(resp * 60), Math.round(resl * 60), p);
  }
  audit(req.user, 'sla.saved', null, null, req);
  res.redirect('/admin/settings?flash=SLA+targets+saved+(apply+to+new+tickets+and+priority+changes)');
});

r.post('/admin/categories', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name && !one('SELECT 1 FROM categories WHERE name = ?', name)) {
    run('INSERT INTO categories (name, description, default_assignee_id, team_id) VALUES (?,?,?,?)', name, req.body.description || '', req.body.default_assignee_id || null, req.body.team_id || null);
  }
  res.redirect('/admin/settings#categories');
});
r.post('/admin/categories/:id', (req, res) => {
  const id = Number(req.params.id);
  if (req.body.delete === '1') run('DELETE FROM categories WHERE id = ?', id);
  else run('UPDATE categories SET name=?, description=?, default_assignee_id=?, team_id=? WHERE id=?', String(req.body.name || '').trim(), req.body.description || '', req.body.default_assignee_id || null, req.body.team_id || null, id);
  res.redirect('/admin/settings#categories');
});

r.post('/admin/canned', (req, res) => {
  if (req.body.delete) run('DELETE FROM canned_responses WHERE id = ?', Number(req.body.delete));
  else if (req.body.title && req.body.body) run('INSERT INTO canned_responses (title, body) VALUES (?,?)', req.body.title, req.body.body);
  res.redirect('/admin/settings#canned');
});

r.get('/admin/email', (req, res) => {
  const rows = all(`SELECT e.*, t.id tid FROM email_log e LEFT JOIN tickets t ON t.id = e.ticket_id ORDER BY e.id DESC LIMIT 200`);
  res.render('admin/email', { title: 'Email log', rows, result: req.query.result || null });
});

// Simulate an inbound email (useful before IMAP is configured, and for training).
r.post('/admin/email/simulate', (req, res) => {
  const result = processInboundEmail({
    from: req.body.from, fromName: req.body.from_name, subject: req.body.subject, text: req.body.text,
    messageId: `<sim-${Date.now()}@servicedesk.local>`, headers: {},
  });
  res.redirect(`/admin/email?result=${encodeURIComponent(`${result.action}${result.ticketId ? ` (${ticketNumber(result.ticketId)})` : ''}`)}`);
});

// ------------------------------------------------------- business hours
r.get('/admin/hours', (req, res) => {
  const schedules = all('SELECT * FROM schedules ORDER BY id').map((row) => {
    const sch = loadSchedule(row.id);
    return {
      ...row, days: sch.days, summary: describeSchedule(sch), open: isOpen(sch),
      holidays: all('SELECT * FROM holidays WHERE schedule_id = ? ORDER BY date', row.id),
      teams: all('SELECT name FROM teams WHERE schedule_id = ?', row.id).map((t) => t.name),
    };
  });
  res.render('admin/hours', { title: 'Business hours', schedules, WEEKDAYS, timezones, flash: req.query.flash || null, error: req.query.error || null });
});

function readSchedule(body) {
  const name = String(body.name || '').trim();
  const timezone = String(body.timezone || '').trim();
  const days = [].concat(body.days || []).map(Number).filter((d) => d >= 0 && d <= 6);
  const start = String(body.start_time || ''); const end = String(body.end_time || '');
  if (!name) return { error: 'Give the calendar a name.' };
  if (!isValidTimezone(timezone)) return { error: `Unknown time zone "${timezone}".` };
  if (!days.length) return { error: 'Choose at least one working day.' };
  if (!TIME.test(start) || !TIME.test(end) || end <= start) return { error: 'Working hours must be HH:MM, with the end after the start (use 00:00–24:00 for all day).' };
  return { name, timezone, work_days: [...new Set(days)].sort().join(','), start, end };
}

r.post('/admin/hours', (req, res) => {
  const v = readSchedule(req.body);
  if (v.error) return res.redirect(`/admin/hours?error=${encodeURIComponent(v.error)}`);
  if (one('SELECT 1 FROM schedules WHERE name = ?', v.name)) return res.redirect('/admin/hours?error=A+calendar+with+that+name+exists');
  run('INSERT INTO schedules (name, timezone, work_days, start_time, end_time) VALUES (?,?,?,?,?)', v.name, v.timezone, v.work_days, v.start, v.end);
  audit(req.user, 'hours.created', v.name, null, req);
  res.redirect('/admin/hours?flash=Calendar+created');
});

r.post('/admin/hours/:id', (req, res) => {
  const id = Number(req.params.id);
  if (req.body.delete === '1') {
    const users = all('SELECT name FROM teams WHERE schedule_id = ?', id);
    if (users.length) return res.redirect(`/admin/hours?error=${encodeURIComponent(`In use by ${users.map((t) => t.name).join(', ')}. Move those teams to another calendar first.`)}`);
    run('DELETE FROM schedules WHERE id = ?', id);
    return res.redirect('/admin/hours?flash=Calendar+deleted');
  }
  const v = readSchedule(req.body);
  if (v.error) return res.redirect(`/admin/hours?error=${encodeURIComponent(v.error)}`);
  run('UPDATE schedules SET name=?, timezone=?, work_days=?, start_time=?, end_time=? WHERE id=?', v.name, v.timezone, v.work_days, v.start, v.end, id);
  audit(req.user, 'hours.updated', v.name, `${v.work_days} ${v.start}-${v.end} ${v.timezone}`, req);
  res.redirect('/admin/hours?flash=Calendar+saved+(applies+to+new+tickets+and+to+tickets+whose+priority+or+team+changes)');
});

r.post('/admin/hours/:id/holidays', (req, res) => {
  const id = Number(req.params.id);
  const date = String(req.body.date || '');
  const until = String(req.body.until || '') || date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(until) || until < date) return res.redirect('/admin/hours?error=Choose+a+valid+date+range');
  // A range (e.g. a multi-day public holiday) is stored as one row per day.
  let n = 0;
  for (let d = new Date(`${date}T00:00:00Z`); d <= new Date(`${until}T00:00:00Z`) && n < 60; d = new Date(d.getTime() + 864e5), n++) {
    run('INSERT OR REPLACE INTO holidays (schedule_id, date, name) VALUES (?,?,?)', id, d.toISOString().slice(0, 10), String(req.body.name || '').trim() || 'Holiday');
  }
  res.redirect(`/admin/hours?flash=${n}+holiday+day(s)+added#cal-${id}`);
});

r.post('/admin/holidays/:id/delete', (req, res) => {
  run('DELETE FROM holidays WHERE id = ?', Number(req.params.id));
  res.redirect('/admin/hours?flash=Holiday+removed');
});

// ---------------------------------------------------------------- teams
r.get('/admin/teams', (req, res) => {
  const agents = all("SELECT id, name, team_id, role FROM users WHERE role IN ('agent','admin') AND active = 1 ORDER BY name");
  const teams = all(`SELECT t.*, s.name AS schedule_name,
      (SELECT COUNT(*) FROM tickets k WHERE k.team_id = t.id AND k.status IN ('New','Open','In Progress','Pending')) AS open_tickets
      FROM teams t LEFT JOIN schedules s ON s.id = t.schedule_id ORDER BY t.is_default DESC, t.name`).map((t) => {
    const sch = loadSchedule(t.schedule_id);
    return { ...t, hours: describeSchedule(sch), open: isOpen(sch), members: agents.filter((a) => a.team_id === t.id) };
  });
  const locationsInUse = all("SELECT location, COUNT(*) n FROM users WHERE location IS NOT NULL AND location != '' GROUP BY location ORDER BY n DESC LIMIT 50");
  res.render('admin/teams', {
    title: 'Teams', teams, agents, schedules: all('SELECT id, name FROM schedules ORDER BY name'), locationsInUse,
    flash: req.query.flash || null, error: req.query.error || null,
  });
});

const cleanLocations = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean).join(', ');

r.post('/admin/teams', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name || one('SELECT 1 FROM teams WHERE name = ?', name)) return res.redirect('/admin/teams?error=Enter+a+unique+team+name');
  run('INSERT INTO teams (name, description, schedule_id, locations) VALUES (?,?,?,?)', name, req.body.description || '', req.body.schedule_id || null, cleanLocations(req.body.locations));
  res.redirect('/admin/teams?flash=Team+created.+Now+add+its+members');
});

r.post('/admin/teams/:id', (req, res) => {
  const id = Number(req.params.id);
  const team = one('SELECT * FROM teams WHERE id = ?', id);
  if (!team) return res.redirect('/admin/teams');
  if (req.body.delete === '1') {
    if (team.is_default) return res.redirect('/admin/teams?error=Make+another+team+the+default+before+deleting+this+one');
    const def = one('SELECT id FROM teams WHERE is_default = 1');
    run('UPDATE tickets SET team_id = ? WHERE team_id = ?', def?.id ?? null, id);
    run('UPDATE users SET team_id = ? WHERE team_id = ?', def?.id ?? null, id);
    run('DELETE FROM teams WHERE id = ?', id);
    return res.redirect('/admin/teams?flash=Team+deleted;+its+tickets+and+members+moved+to+the+default+team');
  }
  run('UPDATE teams SET name=?, description=?, schedule_id=?, locations=? WHERE id=?',
    String(req.body.name || team.name).trim(), req.body.description || '', req.body.schedule_id || null, cleanLocations(req.body.locations), id);
  if (req.body.is_default === 'on' && !team.is_default) {
    run('UPDATE teams SET is_default = 0'); run('UPDATE teams SET is_default = 1 WHERE id = ?', id);
  }
  // Membership: each agent belongs to one team.
  const members = [].concat(req.body.members || []).map(Number);
  const def = one('SELECT id FROM teams WHERE is_default = 1');
  for (const a of all("SELECT id, team_id FROM users WHERE role IN ('agent','admin')")) {
    if (members.includes(a.id) && a.team_id !== id) run('UPDATE users SET team_id = ? WHERE id = ?', id, a.id);
    if (!members.includes(a.id) && a.team_id === id) run('UPDATE users SET team_id = ? WHERE id = ?', def && def.id !== id ? def.id : null, a.id);
  }
  audit(req.user, 'team.updated', team.name, null, req);
  res.redirect(`/admin/teams?flash=Team+saved#team-${id}`);
});

export default r;
