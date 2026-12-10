import { Router } from 'express';
import path from 'node:path';
import { one, all, run } from '../db.js';
import { config } from '../config.js';
import { requireLogin, isStaff } from '../auth.js';
import { upload, saveUploads } from '../upload.js';
import { searchKb } from '../kb.js';
import { knownLocations, routeTeam, scheduleForTeam, describeSchedule, isOpen } from '../businessHours.js';
import {
  createTicket, getTicket, listTickets, addComment, getConversation, updateTicket, setSatisfaction, PRIORITIES, TYPES,
} from '../tickets.js';
import { chainFor } from '../approvals.js';
import { formRows } from '../catalog.js';
import { getRunbook } from '../runbooks.js';
import { activeIncidents } from '../chatbot.js';

const r = Router();
r.use('/portal', requireLogin);

const canView = (user, t) => t && (isStaff(user) || t.requester_id === user.id);

r.get('/portal', (req, res) => {
  const recent = listTickets({ requesterId: req.user.id }, { limit: 5 }).rows;
  const counts = one(`SELECT SUM(status IN ('New','Open','In Progress','Pending')) open,
      SUM(status = 'Resolved') resolved FROM tickets WHERE requester_id = ?`, req.user.id);
  const popular = all('SELECT id, title FROM kb_articles WHERE published = 1 ORDER BY views DESC LIMIT 6');
  const categories = all(`SELECT c.*, (SELECT COUNT(*) FROM kb_articles a WHERE a.category_id = c.id AND a.published = 1) articles
     FROM categories c ORDER BY name`);
  const teamId = routeTeam(req.user.location, null);
  const sched = scheduleForTeam(teamId);
  const support = sched ? { text: describeSchedule(sched), open: isOpen(sched) } : null;
  res.render('portal/home', { title: 'Help Centre', recent, counts, popular, categories, support, incidents: activeIncidents(),
    catalog: all('SELECT id, name, icon FROM catalog_items WHERE active = 1 ORDER BY sort, name LIMIT 6') });
});

r.get('/portal/new', (req, res) => {
  const categories = all('SELECT * FROM categories ORDER BY name');
  res.render('portal/new', {
    title: 'Submit a request', categories, PRIORITIES, TYPES, error: null, locations: knownLocations(),
    form: { category_id: req.query.category || '', type: req.query.type || 'Incident', priority: 'Medium' },
  });
});

r.post('/portal/new', upload.array('files', 5), (req, res) => {
  const form = req.body;
  if (!String(form.subject || '').trim() || !String(form.description || '').trim()) {
    const categories = all('SELECT * FROM categories ORDER BY name');
    return res.status(400).render('portal/new', {
      title: 'Submit a request', categories, PRIORITIES, TYPES, form, locations: knownLocations(), error: 'Please give your request a subject and a description.',
    });
  }
  // The requester's office decides which regional team (and business hours) handle the request.
  if (typeof form.location === 'string') {
    const loc = form.location.trim().slice(0, 100) || null;
    if (loc !== (req.user.location || null)) run('UPDATE users SET location = ? WHERE id = ?', loc, req.user.id);
  }
  // Requesters may not self-select Critical; it is reserved for agents to set.
  const priority = form.priority === 'Critical' && !isStaff(req.user) ? 'High' : form.priority;
  const t = createTicket({
    subject: form.subject, description: form.description, priority, type: form.type,
    categoryId: form.category_id || null, requesterId: req.user.id, source: 'portal',
  });
  saveUploads(req.files, t.id);
  res.redirect(`/portal/tickets/${t.id}?created=1`);
});

r.get('/portal/tickets', (req, res) => {
  const filter = req.query.filter === 'closed' ? 'closed' : req.query.filter === 'all' ? 'all' : 'open';
  const status = filter === 'open' ? 'open' : null;
  let { rows } = listTickets({ requesterId: req.user.id, status, q: req.query.q }, { limit: 200 });
  if (filter === 'closed') rows = rows.filter((t) => ['Resolved', 'Closed'].includes(t.status));
  res.render('portal/tickets', { title: 'My requests', rows, filter, q: req.query.q || '' });
});

r.get('/portal/tickets/:id', (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!canView(req.user, t)) return res.status(404).render('error', { title: 'Not found', message: 'That request does not exist or you do not have access to it.' });
  const convo = getConversation(t.id);
  const approvals = chainFor('ticket', t.id);
  const runs = all('SELECT id, runbook, status, secret IS NOT NULL has_secret, secret_expires, finished_at FROM runs WHERE ticket_id = ? ORDER BY id DESC', t.id)
    .map((x) => ({ ...x, name: getRunbook(x.runbook)?.name || x.runbook }));
  const formData = formRows(t);
  res.render('portal/ticket', { title: `${t.number} · ${t.subject}`, t, ...convo, created: !!req.query.created, approvals, runs, formData,
    mine: t.requester_id === req.user.id });
});

r.post('/portal/tickets/:id/reply', upload.array('files', 5), (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!canView(req.user, t)) return res.status(404).end();
  const body = String(req.body.body || '').trim();
  if (body || req.files?.length) {
    const cid = addComment({ ticketId: t.id, authorId: req.user.id, body: body || '(attachment)', source: 'portal' });
    saveUploads(req.files, t.id, cid);
  }
  res.redirect(`/portal/tickets/${t.id}#latest`);
});

r.post('/portal/tickets/:id/close', (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!canView(req.user, t)) return res.status(404).end();
  if (!['Resolved', 'Closed'].includes(t.status)) {
    addComment({ ticketId: t.id, authorId: req.user.id, body: 'Requester confirmed this can be closed.', source: 'portal' }, { notify: false });
    updateTicket(t.id, { status: 'Resolved' }, req.user.id, { notify: false });
  }
  res.redirect(`/portal/tickets/${t.id}#feedback`);
});

r.post('/portal/tickets/:id/feedback', (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!t || t.requester_id !== req.user.id) return res.status(404).end();
  const rating = Number(req.body.rating);
  if (rating >= 1 && rating <= 5 && ['Resolved', 'Closed'].includes(t.status)) {
    setSatisfaction(t.id, rating, String(req.body.comment || '').slice(0, 2000));
  }
  res.redirect(`/portal/tickets/${t.id}?thanks=1#feedback`);
});

// Knowledge base
r.get('/portal/kb', (req, res) => {
  const q = String(req.query.q || '');
  const categories = all('SELECT * FROM categories ORDER BY name');
  const cat = Number(req.query.category) || null;
  const results = q ? searchKb(q, { limit: 20 })
    : all(`SELECT k.id, k.title, substr(k.body,1,220) excerpt, c.name category FROM kb_articles k
           LEFT JOIN categories c ON c.id = k.category_id WHERE k.published = 1 ${cat ? 'AND k.category_id = ?' : ''}
           ORDER BY c.name, k.title`, ...(cat ? [cat] : []));
  res.render('portal/kb', { title: 'Knowledge base', q, results, categories, cat });
});

r.get('/portal/kb/:id', (req, res) => {
  const a = one(`SELECT k.*, c.name category FROM kb_articles k LEFT JOIN categories c ON c.id = k.category_id
                 WHERE k.id = ? ${isStaff(req.user) ? '' : 'AND k.published = 1'}`, Number(req.params.id));
  if (!a) return res.status(404).render('error', { title: 'Not found', message: 'Article not found.' });
  run('UPDATE kb_articles SET views = views + 1 WHERE id = ?', a.id);
  const related = all('SELECT id, title FROM kb_articles WHERE category_id = ? AND id != ? AND published = 1 LIMIT 5', a.category_id, a.id);
  res.render('portal/article', { title: a.title, a, related, voted: !!req.query.voted });
});

r.post('/portal/kb/:id/helpful', (req, res) => {
  run('UPDATE kb_articles SET helpful = helpful + 1 WHERE id = ?', Number(req.params.id));
  res.redirect(`/portal/kb/${Number(req.params.id)}?voted=1`);
});

// Attachments (requester of the ticket or staff only)
r.get('/attachments/:id', requireLogin, (req, res) => {
  const a = one('SELECT * FROM attachments WHERE id = ?', Number(req.params.id));
  const t = a && getTicket(a.ticket_id);
  if (!a || !canView(req.user, t)) return res.status(404).send('Not found');
  if (a.comment_id && !isStaff(req.user)) {
    const c = one('SELECT is_internal FROM comments WHERE id = ?', a.comment_id);
    if (c?.is_internal) return res.status(404).send('Not found');
  }
  res.download(path.resolve(config.dataDir, 'uploads', a.stored_name), a.filename, { headers: { 'X-Content-Type-Options': 'nosniff' } });
});

export default r;
