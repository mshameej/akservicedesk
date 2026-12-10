// Agent console additions: problems, changes, assets, monitoring alerts, KPIs, approvals
// and the ticket-side actions (automation, triage, problem/change/asset links, major incidents).
import { Router } from 'express';
import { one, all, run, getSetting, setSetting } from '../db.js';
import { requireStaff } from '../auth.js';
import { config } from '../config.js';
import { audit } from '../audit.js';
import { getTicket, updateTicket, logActivity, listTickets, ticketNumber, parseTicketNumber, PRIORITIES } from '../tickets.js';
import { RUNBOOKS, getRunbook, startRun, automationMode } from '../runbooks.js';
import { triageTicket } from '../triage.js';
import { digitalKpis, KPI_DEFS } from '../reports.js';
import {
  PROBLEM_STATUSES, CHANGE_STATUSES, CHANGE_TYPES, RISKS, ASSET_TYPES, ASSET_STATUSES,
  getProblem, listProblems, saveProblem, resolveLinkedIncidents, getChange, listChanges, saveChange, submitChange, setChangeStatus,
  changeApprovals, overlappingChanges, cabMembers, getAsset, listAssets, saveAsset, syncIntune, itsmActivity, itsmLog, recentAlerts,
  problemNumber, changeNumber,
} from '../itsm.js';
import { graphEnabled } from '../graph.js';

const r = Router();
r.use(['/agent/problems', '/agent/changes', '/agent/assets', '/agent/alerts', '/agent/kpis', '/agent/runs'], requireStaff);

const agents = () => all("SELECT id, name FROM users WHERE role IN ('agent','admin') AND active = 1 ORDER BY name");
const categories = () => all('SELECT id, name FROM categories ORDER BY name');
const notFound = (res, what) => res.status(404).render('error', { title: 'Not found', message: `${what} not found.` });
const back = (req, fallback) => req.get('referer') || fallback;

// ------------------------------------------------------------------ problems
r.get('/agent/problems', (req, res) => {
  const status = req.query.status || 'open';
  res.render('agent/problems', { title: 'Problems', rows: listProblems(status === 'all' ? null : status), status, PROBLEM_STATUSES });
});
r.get('/agent/problems/new', (req, res) => {
  const from = req.query.from_ticket ? getTicket(Number(req.query.from_ticket)) : null;
  res.render('agent/problem-edit', {
    title: 'New problem', p: { title: from?.subject || '', description: from ? `Raised from ${from.number}.\n\n${from.description}` : '', priority: from?.priority || 'Medium', category_id: from?.category_id || null, status: 'Open' },
    fromTicket: from, agents: agents(), categories: categories(), PROBLEM_STATUSES, PRIORITIES, error: null,
  });
});
r.post('/agent/problems', (req, res) => {
  try {
    const id = saveProblem(null, req.body, req.user);
    if (req.body.from_ticket) {
      updateTicket(Number(req.body.from_ticket), { problem_id: id }, req.user.id, { notify: false });
    }
    audit(req.user, 'problem.created', problemNumber(id), null, req);
    res.redirect(`/agent/problems/${id}`);
  } catch (e) {
    res.status(400).render('agent/problem-edit', { title: 'New problem', p: req.body, fromTicket: null, agents: agents(), categories: categories(), PROBLEM_STATUSES, PRIORITIES, error: e.message });
  }
});
r.get('/agent/problems/:id', (req, res) => {
  const p = getProblem(Number(req.params.id));
  if (!p) return notFound(res, 'Problem');
  const incidents = all('SELECT id FROM tickets WHERE problem_id = ? ORDER BY created_at DESC', p.id).map((t) => getTicket(t.id));
  const changes = all('SELECT id, title, status FROM changes WHERE problem_id = ?', p.id).map((c) => ({ ...c, number: changeNumber(c.id) }));
  res.render('agent/problem', { title: `${p.number} · ${p.title}`, p, incidents, changes, activity: itsmActivity('problem', p.id), agents: agents(), categories: categories(), PROBLEM_STATUSES, PRIORITIES, flash: req.query.flash || null, error: null });
});
r.post('/agent/problems/:id', (req, res) => {
  const id = Number(req.params.id);
  try {
    saveProblem(id, req.body, req.user);
    let flash = 'Problem saved';
    if (req.body.resolve_incidents === 'on' && ['Resolved', 'Closed'].includes(req.body.status)) {
      flash = `Problem saved; ${resolveLinkedIncidents(id, req.user, req.body.incident_message)} linked incident(s) resolved`;
    }
    audit(req.user, 'problem.updated', problemNumber(id), req.body.status, req);
    res.redirect(`/agent/problems/${id}?flash=${encodeURIComponent(flash)}`);
  } catch (e) { res.redirect(`/agent/problems/${id}?flash=${encodeURIComponent(e.message)}`); }
});
r.post('/agent/problems/:id/link', (req, res) => {
  const id = Number(req.params.id);
  const raw = String(req.body.ticket || '').trim();
  const tid = parseTicketNumber(raw) ?? parseTicketNumber(`${config.ticketPrefix}-${raw.replace(/\D/g, '')}`);
  const t = tid > 0 ? getTicket(tid) : null;
  if (t) { updateTicket(t.id, { problem_id: id }, req.user.id, { notify: false }); itsmLog('problem', id, req.user.id, 'linked', t.number); }
  res.redirect(`/agent/problems/${id}?flash=${encodeURIComponent(t ? `${t.number} linked` : 'Ticket not found')}`);
});

// ------------------------------------------------------------------ changes
r.get('/agent/changes', (req, res) => {
  const status = req.query.status || 'open';
  res.render('agent/changes', {
    title: 'Changes', rows: listChanges({ status: status === 'all' ? null : status }), upcoming: listChanges({ upcoming: true }).slice(0, 8), status, CHANGE_STATUSES,
  });
});
const changeForm = (res, c, extra = {}) => res.render('agent/change-edit', {
  title: c.id ? `Edit ${changeNumber(c.id)}` : 'New change', c, agents: agents(), problems: listProblems('open'), CHANGE_TYPES, RISKS, error: null, ...extra,
});
r.get('/agent/changes/new', (req, res) => changeForm(res, { change_type: 'Normal', risk: 'Medium', problem_id: Number(req.query.problem) || null, title: '' }));
r.post('/agent/changes', (req, res) => {
  try {
    const id = saveChange(null, req.body, req.user);
    audit(req.user, 'change.created', changeNumber(id), null, req);
    res.redirect(`/agent/changes/${id}`);
  } catch (e) { changeForm(res.status(400), req.body, { error: e.message }); }
});
r.get('/agent/changes/:id', (req, res) => {
  const c = getChange(Number(req.params.id));
  if (!c) return notFound(res, 'Change');
  const tickets = all('SELECT id FROM tickets WHERE change_id = ?', c.id).map((t) => getTicket(t.id));
  res.render('agent/change', {
    title: `${c.number} · ${c.title}`, c, approvals: changeApprovals(c.id), conflicts: overlappingChanges(c), tickets, cab: cabMembers(),
    problem: c.problem_id ? getProblem(c.problem_id) : null, activity: itsmActivity('change', c.id), flash: req.query.flash || null,
  });
});
r.get('/agent/changes/:id/edit', (req, res) => {
  const c = getChange(Number(req.params.id));
  if (!c) return notFound(res, 'Change');
  changeForm(res, c);
});
r.post('/agent/changes/:id', (req, res) => {
  const id = Number(req.params.id);
  try {
    saveChange(id, req.body, req.user);
    res.redirect(`/agent/changes/${id}?flash=Change+saved`);
  } catch (e) { changeForm(res.status(400), { ...req.body, id }, { error: e.message }); }
});
const NEXT = {
  submit: null, schedule: ['Approved', 'Scheduled'], start: ['Scheduled', 'In Progress'], implemented: ['In Progress', 'Implemented'],
  failed: ['In Progress', 'Failed'], close: ['Implemented|Failed', 'Closed'], cancel: ['Draft|Rejected|Approved|Scheduled|Awaiting CAB', 'Cancelled'],
};
r.post('/agent/changes/:id/action', (req, res) => {
  const id = Number(req.params.id);
  const c = getChange(id);
  if (!c) return notFound(res, 'Change');
  const action = String(req.body.action || '');
  try {
    if (action === 'submit') {
      const result = submitChange(id, req.user);
      return res.redirect(`/agent/changes/${id}?flash=${result === 'approved' ? 'Standard+change+approved' : 'Submitted+to+the+CAB'}`);
    }
    const step = NEXT[action];
    if (!step || !step[0].split('|').includes(c.status)) throw new Error(`Cannot ${action} a change that is ${c.status}.`);
    if (['close', 'implemented', 'failed'].includes(action) && req.body.outcome) {
      run('UPDATE changes SET outcome = ? WHERE id = ?', String(req.body.outcome).slice(0, 2000), id);
    }
    setChangeStatus(id, step[1], req.user, req.body.outcome ? String(req.body.outcome).slice(0, 200) : null);
    if (action === 'cancel') run("UPDATE approvals SET status = 'cancelled' WHERE change_id = ? AND status IN ('pending','waiting')", id);
    res.redirect(`/agent/changes/${id}?flash=${encodeURIComponent(`Change ${step[1].toLowerCase()}`)}`);
  } catch (e) { res.redirect(`/agent/changes/${id}?flash=${encodeURIComponent(e.message)}`); }
});

// ------------------------------------------------------------------ assets
r.get('/agent/assets', (req, res) => {
  const f = { q: String(req.query.q || ''), type: req.query.type || '', status: req.query.status || '' };
  const counts = one(`SELECT COUNT(*) n, SUM(source = 'intune') intune, SUM(compliance = 'noncompliant') noncompliant,
    SUM(user_id IS NULL AND status = 'In use') unassigned, SUM(warranty_end IS NOT NULL AND warranty_end < date('now','+60 days') AND status != 'Retired') warranty FROM assets`);
  res.render('agent/assets', { title: 'Assets', rows: listAssets(f), f, counts, ASSET_TYPES, ASSET_STATUSES, graphEnabled, lastSync: getSetting('intune.last_sync'), flash: req.query.flash || null });
});
const assetForm = (res, a, extra = {}) => res.render('agent/asset-edit', { title: a.id ? `Edit ${a.name}` : 'New asset', a, ASSET_TYPES, ASSET_STATUSES, error: null, ...extra });
r.get('/agent/assets/new', (req, res) => assetForm(res, { asset_type: 'Laptop', status: 'In stock' }));
r.post('/agent/assets', (req, res) => {
  try { res.redirect(`/agent/assets/${saveAsset(null, req.body, req.user)}`); } catch (e) { assetForm(res.status(400), req.body, { error: e.message }); }
});
r.post('/agent/assets/sync', async (req, res) => {
  try {
    const s = await syncIntune(req.user);
    setSetting('intune.last_sync', new Date().toISOString());
    res.redirect(`/agent/assets?flash=${encodeURIComponent(`Intune sync: ${s.created} new, ${s.updated} updated`)}`);
  } catch (e) { res.redirect(`/agent/assets?flash=${encodeURIComponent(`Intune sync failed: ${e.message}`)}`); }
});
r.get('/agent/assets/:id', (req, res) => {
  const a = getAsset(Number(req.params.id));
  if (!a) return notFound(res, 'Asset');
  const tickets = all('SELECT id FROM tickets WHERE asset_id = ? ORDER BY created_at DESC LIMIT 20', a.id).map((t) => getTicket(t.id));
  res.render('agent/asset', { title: a.name, a, tickets, activity: itsmActivity('asset', a.id) });
});
r.get('/agent/assets/:id/edit', (req, res) => {
  const a = getAsset(Number(req.params.id));
  if (!a) return notFound(res, 'Asset');
  assetForm(res, a);
});
r.post('/agent/assets/:id', (req, res) => {
  const id = Number(req.params.id);
  try { saveAsset(id, req.body, req.user); res.redirect(`/agent/assets/${id}`); } catch (e) { assetForm(res.status(400), { ...req.body, id }, { error: e.message }); }
});

// ------------------------------------------------------------------ alerts, KPIs, automation runs
r.get('/agent/alerts', (req, res) => {
  const rows = recentAlerts().map((a) => ({ ...a, number: a.ticket_id ? ticketNumber(a.ticket_id) : null }));
  const major = listTickets({ status: 'open' }, { limit: 200 }).rows.filter((t) => t.major_incident);
  res.render('agent/alerts', { title: 'Alerts & major incidents', rows, major });
});

r.get('/agent/kpis', (req, res) => {
  const days = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const data = digitalKpis({ days });
  const targets = Object.fromEntries(KPI_DEFS.map((d) => [d.key, getSetting(`kpi.target.${d.key}`) ?? d.target]));
  const baseline = Object.fromEntries(KPI_DEFS.map((d) => [d.key, getSetting(`kpi.baseline.${d.key}`)]));
  if (baseline.mttrHours) targets.mttrHours = Math.round(Number(baseline.mttrHours) * 0.7 * 10) / 10;
  res.render('agent/kpis', { title: 'Digital operations KPIs', data, days, defs: KPI_DEFS, targets, baseline, flash: req.query.flash || null });
});
r.post('/agent/kpis', (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).render('error', { title: 'Access denied', message: 'Only administrators can change KPI targets.' });
  for (const d of KPI_DEFS) {
    for (const kind of ['target', 'baseline']) {
      const v = String(req.body[`${kind}_${d.key}`] ?? '').trim();
      setSetting(`kpi.${kind}.${d.key}`, v === '' ? null : String(Number(v)));
    }
  }
  audit(req.user, 'kpi.targets', null, null, req);
  res.redirect('/agent/kpis?flash=Targets+and+baselines+saved');
});

r.get('/agent/runs', (req, res) => {
  const rows = all(`SELECT r.*, u.name requested_by_name, a.name approved_by_name FROM runs r LEFT JOIN users u ON u.id = r.requested_by
    LEFT JOIN users a ON a.id = r.approved_by ORDER BY r.id DESC LIMIT 200`).map((x) => ({ ...x, number: x.ticket_id ? ticketNumber(x.ticket_id) : null, rb: getRunbook(x.runbook) }));
  res.render('agent/runs', { title: 'Automation runs', rows, mode: automationMode(), RUNBOOKS });
});

// ------------------------------------------------------------------ ticket-side actions
r.post('/agent/tickets/:id/automation', requireStaff, (req, res) => {
  const t = getTicket(Number(req.params.id));
  const rb = getRunbook(req.body.runbook);
  if (!t || !rb) return res.redirect(back(req, '/agent/tickets'));
  const params = {};
  for (const p of rb.params) { const v = String(req.body[`p_${p.key}`] || '').trim(); if (v) params[p.key] = v; }
  const started = startRun({ runbookId: rb.id, ticketId: t.id, params, requestedBy: req.user.id, requireApproval: true });
  res.redirect(`/agent/tickets/${t.id}?flash=${encodeURIComponent(started.status === 'failed' ? started.output : started.status === 'awaiting_approval' ? `${rb.name}: waiting for a second administrator to approve` : `${rb.name} started`)}#automation`);
});
r.post('/agent/tickets/:id/triage', requireStaff, async (req, res) => {
  const id = Number(req.params.id);
  await triageTicket(id, { apply: req.body.apply === '1' });
  res.redirect(`/agent/tickets/${id}#triage`);
});
r.post('/agent/tickets/:id/triage/accept', requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const t = getTicket(id);
  const tri = t?.triage ? JSON.parse(t.triage) : null;
  if (tri) {
    const changes = {};
    if (tri.category_id) changes.category_id = tri.category_id;
    if (tri.priority) changes.priority = tri.priority;
    if (tri.team_id) changes.team_id = tri.team_id;
    updateTicket(id, changes, null);
    run('UPDATE tickets SET triage_accepted = 1 WHERE id = ?', id);
    logActivity(id, req.user.id, 'triage', 'Agent accepted the triage suggestion');
  }
  res.redirect(`/agent/tickets/${id}#triage`);
});
r.post('/agent/tickets/:id/links', requireStaff, (req, res) => {
  const id = Number(req.params.id);
  const changes = {};
  for (const k of ['problem_id', 'change_id', 'asset_id']) if (k in req.body) changes[k] = req.body[k] || null;
  if ('major_incident' in req.body) changes.major_incident = req.body.major_incident === '1' ? 1 : 0;
  updateTicket(id, changes, req.user.id, { notify: false });
  if ('major_incident' in changes) audit(req.user, changes.major_incident ? 'incident.major_declared' : 'incident.major_cleared', ticketNumber(id), null, req);
  res.redirect(`/agent/tickets/${id}`);
});

export default r;
