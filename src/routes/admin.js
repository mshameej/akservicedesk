import { Router } from 'express';
import crypto from 'node:crypto';
import { one, all, run, now } from '../db.js';
import { requireAdmin, hashPassword } from '../auth.js';
import { processInboundEmail } from '../inbound.js';
import { mailStatus } from '../mailer.js';
import { aiEnabled } from '../chatbot.js';
import { config } from '../config.js';
import { ticketNumber } from '../tickets.js';

const r = Router();
r.use('/admin', requireAdmin);

r.get('/admin', (req, res) => res.redirect('/admin/users'));

r.get('/admin/users', (req, res) => {
  const role = ['requester', 'agent', 'admin'].includes(req.query.role) ? req.query.role : null;
  const q = String(req.query.q || '');
  const rows = all(`SELECT u.*, (SELECT COUNT(*) FROM tickets t WHERE t.requester_id = u.id) tickets FROM users u
     WHERE 1=1 ${role ? 'AND role = ?' : ''} ${q ? 'AND (name LIKE ? OR email LIKE ?)' : ''} ORDER BY role != 'admin', role != 'agent', name LIMIT 500`,
  ...(role ? [role] : []), ...(q ? [`%${q}%`, `%${q}%`] : []));
  res.render('admin/users', { title: 'Users', rows, role, q, flash: req.query.flash || null });
});

r.post('/admin/users', (req, res) => {
  const f = req.body;
  const email = String(f.email || '').trim().toLowerCase();
  if (!email.includes('@') || !f.name) return res.redirect('/admin/users?flash=Name+and+email+are+required');
  if (one('SELECT 1 FROM users WHERE email = ?', email)) return res.redirect('/admin/users?flash=Email+already+exists');
  const password = f.password || crypto.randomBytes(9).toString('base64url');
  run('INSERT INTO users (name, email, password_hash, role, department, created_at) VALUES (?,?,?,?,?,?)',
    String(f.name).trim(), email, hashPassword(password), ['requester', 'agent', 'admin'].includes(f.role) ? f.role : 'requester', f.department || '', now());
  res.redirect(`/admin/users?flash=${encodeURIComponent(`User created. ${f.password ? '' : `Temporary password: ${password}`}`)}`);
});

r.post('/admin/users/:id', (req, res) => {
  const id = Number(req.params.id);
  const f = req.body;
  if (id === req.user.id && (f.role !== 'admin' || f.active !== 'on')) {
    return res.redirect('/admin/users?flash=You+cannot+remove+your+own+admin+access');
  }
  run('UPDATE users SET name=?, role=?, department=?, active=? WHERE id=?', String(f.name || '').trim(),
    ['requester', 'agent', 'admin'].includes(f.role) ? f.role : 'requester', f.department || '', f.active === 'on' ? 1 : 0, id);
  if (f.active !== 'on') run('DELETE FROM sessions WHERE user_id = ?', id);
  let flash = 'User updated';
  if (f.reset_password === 'on') {
    const pw = crypto.randomBytes(9).toString('base64url');
    run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(pw), id);
    run('DELETE FROM sessions WHERE user_id = ?', id);
    flash = `Password reset. Temporary password: ${pw}`;
  }
  res.redirect(`/admin/users?flash=${encodeURIComponent(flash)}`);
});

r.get('/admin/settings', (req, res) => {
  res.render('admin/settings', {
    title: 'Settings',
    sla: all("SELECT * FROM sla_policies ORDER BY CASE priority WHEN 'Critical' THEN 0 WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END"),
    categories: all(`SELECT c.*, (SELECT COUNT(*) FROM tickets t WHERE t.category_id = c.id) n FROM categories c ORDER BY name`),
    agents: all("SELECT id, name FROM users WHERE role IN ('agent','admin') AND active = 1 ORDER BY name"),
    canned: all('SELECT * FROM canned_responses ORDER BY title'),
    status: { mail: mailStatus(), imap: config.imap.host ? `IMAP ${config.imap.user}@${config.imap.host} every ${config.imap.pollSeconds}s` : 'IMAP not configured', ai: aiEnabled ? `Claude (${config.ai.model})` : 'Rule-based (set ANTHROPIC_API_KEY to enable Claude)', webhook: !!config.inboundWebhookToken },
    flash: req.query.flash || null,
  });
});

r.post('/admin/sla', (req, res) => {
  for (const p of ['Critical', 'High', 'Medium', 'Low']) {
    const resp = Math.max(1, Number(req.body[`${p}_response`]) || 0);
    const resl = Math.max(1, Number(req.body[`${p}_resolution`]) || 0);
    run('UPDATE sla_policies SET response_mins = ?, resolution_mins = ? WHERE priority = ?', Math.round(resp * 60), Math.round(resl * 60), p);
  }
  res.redirect('/admin/settings?flash=SLA+targets+saved+(apply+to+new+tickets+and+priority+changes)');
});

r.post('/admin/categories', (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name && !one('SELECT 1 FROM categories WHERE name = ?', name)) {
    run('INSERT INTO categories (name, description, default_assignee_id) VALUES (?,?,?)', name, req.body.description || '', req.body.default_assignee_id || null);
  }
  res.redirect('/admin/settings#categories');
});
r.post('/admin/categories/:id', (req, res) => {
  const id = Number(req.params.id);
  if (req.body.delete === '1') run('DELETE FROM categories WHERE id = ?', id);
  else run('UPDATE categories SET name=?, description=?, default_assignee_id=? WHERE id=?', String(req.body.name || '').trim(), req.body.description || '', req.body.default_assignee_id || null, id);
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

export default r;
