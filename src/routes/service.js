// Employee-facing additions: service catalog, approvals inbox, one-time secrets, installable app (PWA).
import { Router } from 'express';
import { one, all } from '../db.js';
import { requireLogin } from '../auth.js';
import { brand } from '../branding.js';
import { listItems, getItem, readAnswers, submitRequest, formRows, APPROVAL_RULES } from '../catalog.js';
import { pendingFor, decideByToken, describeApproval, chainFor } from '../approvals.js';
import { revealSecret, getRunbook } from '../runbooks.js';
import { saveSubscription, removeSubscription, vapidPublicKey } from '../push.js';
import { getTicket } from '../tickets.js';
import { audit } from '../audit.js';

const r = Router();

// ---------------------------------------------------------------- catalog
r.get('/portal/catalog', requireLogin, (req, res) => {
  res.render('portal/catalog', { title: 'Service catalog', items: listItems(), APPROVAL_RULES });
});

const itemPage = (res, item, extra = {}) => res.render('portal/catalog-item', {
  title: item.name, item, APPROVAL_RULES, errors: [], form: {}, runbook: item.runbook ? getRunbook(item.runbook) : null, ...extra,
});

r.get('/portal/catalog/:id', requireLogin, (req, res) => {
  const item = getItem(Number(req.params.id));
  if (!item || !item.active) return res.status(404).render('error', { title: 'Not found', message: 'That catalog item does not exist.' });
  itemPage(res, item);
});

r.post('/portal/catalog/:id', requireLogin, (req, res) => {
  const item = getItem(Number(req.params.id));
  if (!item || !item.active) return res.status(404).render('error', { title: 'Not found', message: 'That catalog item does not exist.' });
  const { answers, errors } = readAnswers(item, req.body);
  if (errors.length) return itemPage(res.status(400), item, { errors, form: req.body });
  const requester = one('SELECT * FROM users WHERE id = ?', req.user.id);
  const t = submitRequest(item, requester, answers, { source: 'catalog', note: String(req.body.note || '').trim().slice(0, 2000) });
  res.redirect(`/portal/tickets/${t.id}?created=1`);
});

// ---------------------------------------------------------------- approvals
r.get('/approvals', requireLogin, (req, res) => {
  const pending = pendingFor(req.user.id);
  const decided = all(`SELECT * FROM approvals WHERE approver_id = ? AND status IN ('approved','rejected') ORDER BY decided_at DESC LIMIT 20`, req.user.id)
    .map((a) => ({ ...a, ...describeApproval(a) }));
  res.render('portal/approvals', { title: 'Approvals', pending, decided, flash: req.query.flash || null });
});

r.get('/approvals/:token', requireLogin, (req, res) => {
  const a = one('SELECT * FROM approvals WHERE token = ?', String(req.params.token));
  if (!a || (a.approver_id !== req.user.id && req.user.role !== 'admin')) {
    return res.status(404).render('error', { title: 'Not found', message: 'This approval does not exist or is not addressed to you.' });
  }
  const d = describeApproval(a);
  const kind = a.ticket_id ? 'ticket' : a.change_id ? 'change' : 'run';
  const chain = chainFor(kind, a.ticket_id || a.change_id || a.run_id);
  const formData = d.ticket ? formRows(d.ticket) : null;
  const item = d.ticket?.catalog_item_id ? getItem(d.ticket.catalog_item_id) : null;
  const run = a.run_id ? one('SELECT * FROM runs WHERE id = ?', a.run_id) : null;
  res.render('portal/approval', { title: 'Approval', a, d, chain, formData, item, run, runbook: run ? getRunbook(run.runbook) : null, mine: a.approver_id === req.user.id });
});

r.post('/approvals/:token', requireLogin, (req, res) => {
  const decision = req.body.decision === 'approved' ? 'approved' : req.body.decision === 'rejected' ? 'rejected' : null;
  if (decision === 'rejected' && !String(req.body.comment || '').trim()) {
    return res.redirect(`/approvals/${encodeURIComponent(req.params.token)}?error=reason`);
  }
  const result = decideByToken(req.params.token, decision, req.user, String(req.body.comment || '').slice(0, 2000), 'web');
  res.redirect(`/approvals?flash=${encodeURIComponent(result.ok ? `${result.decision === 'approved' ? 'Approved' : 'Rejected'}: ${result.label}` : result.error)}`);
});

// ---------------------------------------------------------------- one-time secret (temporary password)
r.post('/portal/tickets/:id/reveal/:runId', requireLogin, (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!t || t.requester_id !== req.user.id) return res.status(404).end();
  const secret = revealSecret(Number(req.params.runId), req.user);
  res.set('Cache-Control', 'no-store');
  res.render('portal/secret', { title: 'One-time value', t, secret });
});

// ---------------------------------------------------------------- PWA
r.get('/manifest.webmanifest', (req, res) => {
  const b = brand();
  res.type('application/manifest+json').set('Cache-Control', 'public, max-age=3600').send(JSON.stringify({
    name: `${b.name} · ${b.company}`, short_name: b.name.slice(0, 12), description: `${b.company} ${b.tagline || 'IT Service Desk'}`,
    start_url: '/portal?source=app', scope: '/', display: 'standalone', background_color: '#ffffff', theme_color: b.accent,
    icons: [
      { src: '/app-icon/192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/app-icon/512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
    shortcuts: [
      { name: 'Report a problem', url: '/portal/new?type=Incident' },
      { name: 'My requests', url: '/portal/tickets' },
      { name: 'Approvals', url: '/approvals' },
    ],
  }));
});

r.get('/sw.js', (req, res) => {
  // Served from the root so the worker controls the whole site.
  res.type('application/javascript').set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' })
    .sendFile('sw.js', { root: new URL('../../public/js/', import.meta.url).pathname });
});

r.get('/offline', (req, res) => res.render('offline', { title: 'Offline' }));

r.get('/api/push/key', requireLogin, (req, res) => res.json({ key: vapidPublicKey() }));
r.post('/api/push/subscribe', requireLogin, (req, res) => {
  try {
    saveSubscription(req.user.id, req.body);
    audit(req.user, 'push.subscribed', null, new URL(req.body.endpoint).host, req);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
r.post('/api/push/unsubscribe', requireLogin, (req, res) => {
  if (req.body?.endpoint) removeSubscription(req.user.id, String(req.body.endpoint));
  res.json({ ok: true });
});

export default r;
