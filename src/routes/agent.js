import { Router } from 'express';
import { formRows } from '../catalog.js';
import { one, all, run, now } from '../db.js';
import { requireStaff } from '../auth.js';
import { upload, saveUploads } from '../upload.js';
import { searchKb } from '../kb.js';
import {
  createTicket, getTicket, listTickets, addComment, updateTicket, getConversation, getActivity, findOrCreateRequester,
  STATUSES, PRIORITIES, TYPES, SOURCES, AGENT_SOURCES, ticketNumber,
} from '../tickets.js';
import { RUNBOOKS, runsForTicket, automationMode } from '../runbooks.js';
import { chainFor } from '../approvals.js';
import { listAssets, listProblems, listChanges, getProblem } from '../itsm.js';
import { fullReport, dashboardData, parseRange, ticketsCsv, toCsv } from '../reports.js';
import { draftReply, aiEnabled } from '../chatbot.js';
import { scheduleForTeam, describeSchedule, isOpen } from '../businessHours.js';

const r = Router();
r.use('/agent', requireStaff);

const agents = () => all("SELECT id, name FROM users WHERE role IN ('agent','admin') AND active = 1 ORDER BY name");
const categories = () => all('SELECT * FROM categories ORDER BY name');
const teams = () => all('SELECT id, name FROM teams ORDER BY is_default DESC, name');

r.get('/agent', (req, res) => {
  const mine = listTickets({ assigneeId: req.user.id, status: 'open', sort: 'priority' }, { limit: 8 }).rows;
  const overdue = listTickets({ overdue: true, sort: 'due' }, { limit: 8 }).rows;
  const myCounts = one(`SELECT COUNT(*) open, SUM(priority IN ('Critical','High')) urgent FROM tickets
     WHERE assignee_id = ? AND status IN ('New','Open','In Progress','Pending')`, req.user.id);
  res.render('agent/dashboard', { title: 'Dashboard', d: dashboardData(), mine, overdue, myCounts, tv: req.query.tv === '1' });
});
r.get('/agent/dashboard/data', (req, res) => {
  res.set('Cache-Control', 'no-store').json(dashboardData());
});

const VIEWS = {
  mine: (u) => ({ assigneeId: u.id, status: 'open' }),
  myteam: (u) => ({ teamId: u.team_id || -1, status: 'open' }),
  unassigned: () => ({ assigneeId: 'none', status: 'open' }),
  open: () => ({ status: 'open' }),
  overdue: () => ({ overdue: true }),
  resolved: () => ({ status: 'Resolved' }),
  all: () => ({}),
};

r.get('/agent/tickets', (req, res) => {
  const view = VIEWS[req.query.view] ? req.query.view : 'open';
  const filters = { ...VIEWS[view](req.user) };
  for (const k of ['status', 'priority', 'source', 'type', 'q', 'sort']) if (req.query[k]) filters[k] = req.query[k];
  if (req.query.category) filters.categoryId = req.query.category;
  if (req.query.assignee) filters.assigneeId = req.query.assignee;
  if (req.query.team) filters.teamId = req.query.team;
  const page = Math.max(1, Number(req.query.page) || 1);
  const { total, rows } = listTickets(filters, { limit: 25, offset: (page - 1) * 25 });
  const counts = Object.fromEntries(Object.entries(VIEWS).map(([k, f]) => [k, listTickets(f(req.user), { limit: 0 }).total]));
  res.render('agent/queue', {
    title: 'Tickets', rows, total, page, pages: Math.max(1, Math.ceil(total / 25)), view, counts, query: req.query,
    agents: agents(), categories: categories(), teams: teams(), STATUSES, PRIORITIES, SOURCES, TYPES,
  });
});

r.post('/agent/tickets/bulk', (req, res) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  const changes = {};
  if (req.body.bulk_status) changes.status = req.body.bulk_status;
  if (req.body.bulk_assignee) changes.assignee_id = req.body.bulk_assignee === 'none' ? null : req.body.bulk_assignee;
  if (req.body.bulk_priority) changes.priority = req.body.bulk_priority;
  if (req.body.bulk_team) changes.team_id = req.body.bulk_team;
  for (const id of ids) updateTicket(id, changes, req.user.id);
  res.redirect(req.get('referer') || '/agent/tickets');
});

r.get('/agent/tickets/new', (req, res) => {
  res.render('agent/new', { title: 'New ticket', agents: agents(), categories: categories(), teams: teams(), PRIORITIES, TYPES, SOURCES: AGENT_SOURCES, error: null, form: { priority: 'Medium', type: 'Incident', source: 'phone' } });
});

r.post('/agent/tickets/new', upload.array('files', 5), (req, res) => {
  const f = req.body;
  const email = String(f.requester_email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(email) || !String(f.subject || '').trim()) {
    return res.status(400).render('agent/new', { title: 'New ticket', agents: agents(), categories: categories(), teams: teams(), PRIORITIES, TYPES, SOURCES: AGENT_SOURCES, error: 'Requester email and subject are required.', form: f });
  }
  const requester = findOrCreateRequester(email, f.requester_name);
  const t = createTicket({
    subject: f.subject, description: f.description, priority: f.priority, type: f.type, categoryId: f.category_id || null,
    requesterId: requester.id, assigneeId: f.assignee_id || null, teamId: f.team_id || null, source: AGENT_SOURCES.includes(f.source) ? f.source : 'agent', actorId: req.user.id,
  }, { notify: f.notify === 'on' });
  saveUploads(req.files, t.id);
  res.redirect(`/agent/tickets/${t.id}`);
});

r.get('/agent/tickets/:id', (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!t) return res.status(404).render('error', { title: 'Not found', message: 'Ticket not found.' });
  const convo = getConversation(t.id, { includeInternal: true });
  const activity = getActivity(t.id);
  const requesterTickets = listTickets({ requesterId: t.requester_id }, { limit: 6 }).rows.filter((x) => x.id !== t.id);
  const suggestions = searchKb(`${t.subject} ${t.description}`, { limit: 3 });
  const canned = all('SELECT * FROM canned_responses ORDER BY title');
  const sched = scheduleForTeam(t.team_id);
  const problem = t.problem_id ? getProblem(t.problem_id) : null;
  res.render('agent/ticket', {
    title: `${t.number} · ${t.subject}`, t, ...convo, activity, requesterTickets, suggestions, canned, aiEnabled,
    agents: agents(), categories: categories(), teams: teams(), STATUSES, PRIORITIES, TYPES,
    hours: { text: describeSchedule(sched), open: isOpen(sched) },
    triage: t.triage ? JSON.parse(t.triage) : null, formData: formRows(t),
    approvals: chainFor('ticket', t.id), runs: runsForTicket(t.id), RUNBOOKS, automationMode: automationMode(),
    devices: listAssets({ userId: t.requester_id }), problem, problems: listProblems('open'), changes: listChanges({ status: 'open' }),
    flash: req.query.flash || null, isAdmin: req.user.role === 'admin',
  });
});

r.post('/agent/tickets/:id', (req, res) => {
  const id = Number(req.params.id);
  const { status, priority, type, category_id: categoryId, assignee_id: assigneeId, team_id: teamId } = req.body;
  updateTicket(id, { status, priority, type, category_id: categoryId, team_id: teamId, assignee_id: assigneeId }, req.user.id);
  res.redirect(`/agent/tickets/${id}`);
});

r.post('/agent/tickets/:id/assign-me', (req, res) => {
  const id = Number(req.params.id);
  const t = getTicket(id);
  updateTicket(id, { assignee_id: req.user.id, ...(t?.status === 'New' ? { status: 'Open' } : {}) }, req.user.id);
  res.redirect(`/agent/tickets/${id}`);
});

r.post('/agent/tickets/:id/reply', upload.array('files', 5), (req, res) => {
  const id = Number(req.params.id);
  const body = String(req.body.body || '').trim();
  if (body) {
    const cid = addComment({ ticketId: id, authorId: req.user.id, body, isInternal: req.body.internal === 'on', source: 'agent' });
    saveUploads(req.files, id, cid);
  }
  if (req.body.then_status) updateTicket(id, { status: req.body.then_status }, req.user.id);
  res.redirect(`/agent/tickets/${id}#latest`);
});

r.post('/agent/tickets/:id/ai-draft', async (req, res) => {
  const t = getTicket(Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'Not found' });
  try {
    const { comments } = getConversation(t.id, { includeInternal: true });
    res.json(await draftReply(t, comments));
  } catch (e) {
    res.status(503).json({ error: e.message });
  }
});

// ---------------------------------------------------------------- reports
r.get('/agent/reports', (req, res) => {
  const range = parseRange(req.query);
  res.render('agent/reports', { title: 'Reports', range, days: req.query.from ? null : String(req.query.days || 30) });
});
r.get('/agent/reports/data', (req, res) => res.json(fullReport(req.query)));
r.get('/agent/reports/tickets.csv', (req, res) => {
  const range = parseRange(req.query);
  const rows = ticketsCsv(range).map(({ id, ...rest }) => ({ ticket: ticketNumber(id), ...rest }));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tickets_${range.from}_${range.to}.csv"`);
  res.send(`﻿${toCsv(rows)}`);
});
r.get('/agent/reports/agents.csv', (req, res) => {
  const report = fullReport(req.query);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="agent_performance_${report.range.from}_${report.range.to}.csv"`);
  res.send(`﻿${toCsv(report.agents.map(({ id, ...a }) => a))}`);
});

// ---------------------------------------------------------- knowledge base
r.get('/agent/kb', (req, res) => {
  const rows = all(`SELECT k.id, k.title, k.published, k.views, k.helpful, k.updated_at, c.name category
     FROM kb_articles k LEFT JOIN categories c ON c.id = k.category_id ORDER BY k.updated_at DESC`);
  res.render('agent/kb', { title: 'Knowledge base', rows });
});
r.get('/agent/kb/new', (req, res) => {
  let a = { title: '', body: '', tags: '', published: 1, category_id: null };
  if (req.query.from_ticket) {
    const t = getTicket(Number(req.query.from_ticket));
    if (t) {
      const last = all(`SELECT body FROM comments WHERE ticket_id = ? AND is_internal = 0 AND author_id != ? ORDER BY created_at DESC LIMIT 1`, t.id, t.requester_id)[0];
      a = { ...a, title: t.subject, category_id: t.category_id, body: `## Problem\n${t.description}\n\n## Solution\n${last?.body || ''}` };
    }
  }
  res.render('agent/kb-edit', { title: 'New article', a, categories: categories() });
});
r.get('/agent/kb/:id/edit', (req, res) => {
  const a = one('SELECT * FROM kb_articles WHERE id = ?', Number(req.params.id));
  if (!a) return res.status(404).render('error', { title: 'Not found', message: 'Article not found.' });
  res.render('agent/kb-edit', { title: 'Edit article', a, categories: categories() });
});
r.post(['/agent/kb', '/agent/kb/:id'], (req, res) => {
  const f = req.body;
  const vals = [String(f.title || '').trim() || 'Untitled', String(f.body || ''), f.category_id || null, String(f.tags || ''), f.published === 'on' ? 1 : 0, now()];
  if (req.params.id) {
    run('UPDATE kb_articles SET title=?, body=?, category_id=?, tags=?, published=?, updated_at=? WHERE id=?', ...vals, Number(req.params.id));
  } else {
    run('INSERT INTO kb_articles (title, body, category_id, tags, published, updated_at, author_id, created_at) VALUES (?,?,?,?,?,?,?,?)', ...vals, req.user.id, now());
  }
  res.redirect('/agent/kb');
});
r.post('/agent/kb/:id/delete', (req, res) => {
  run('DELETE FROM kb_articles WHERE id = ?', Number(req.params.id));
  res.redirect('/agent/kb');
});

export default r;
