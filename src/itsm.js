// ITIL modules beyond incidents and requests: problem management, change management (with CAB
// approval) and monitoring alerts that open incidents.
import { one, all, run, now, tx } from './db.js';
import { config } from './config.js';
import { audit } from './audit.js';
import { emit } from './events.js';
import { createChain, cancelChain, chainFor, changeNumber, problemNumber } from './approvals.js';
import { createTicket, addComment, updateTicket, getTicket, findOrCreateRequester, logActivity } from './tickets.js';

export { changeNumber, problemNumber };
export const PROBLEM_STATUSES = ['Open', 'Investigating', 'Known Error', 'Resolved', 'Closed'];
export const CHANGE_STATUSES = ['Draft', 'Awaiting CAB', 'Approved', 'Rejected', 'Scheduled', 'In Progress', 'Implemented', 'Failed', 'Cancelled', 'Closed'];
export const CHANGE_TYPES = ['Standard', 'Normal', 'Emergency'];
export const RISKS = ['Low', 'Medium', 'High'];

export const itsmLog = (kind, id, actorId, action, detail = null) => run(
  'INSERT INTO itsm_activity (kind, record_id, actor_id, action, detail, created_at) VALUES (?,?,?,?,?,?)', kind, id, actorId, action, detail, now());
export const itsmActivity = (kind, id) => all(`SELECT a.*, u.name actor_name FROM itsm_activity a LEFT JOIN users u ON u.id = a.actor_id
  WHERE a.kind = ? AND a.record_id = ? ORDER BY a.id DESC`, kind, id);

const clean = (v, n = 4000) => String(v ?? '').trim().slice(0, n);

// ------------------------------------------------------------------ problems
export const getProblem = (id) => {
  const p = one(`SELECT p.*, u.name owner_name, c.name category FROM problems p LEFT JOIN users u ON u.id = p.owner_id
    LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?`, id);
  return p ? { ...p, number: problemNumber(p.id) } : null;
};
export const listProblems = (status) => all(`SELECT p.*, u.name owner_name,
    (SELECT COUNT(*) FROM tickets t WHERE t.problem_id = p.id) incidents,
    (SELECT COUNT(*) FROM tickets t WHERE t.problem_id = p.id AND t.status IN ('New','Open','In Progress','Pending')) open_incidents
  FROM problems p LEFT JOIN users u ON u.id = p.owner_id
  ${status === 'open' ? "WHERE p.status IN ('Open','Investigating','Known Error')" : status ? 'WHERE p.status = ?' : ''}
  ORDER BY CASE p.priority WHEN 'Critical' THEN 0 WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END, p.updated_at DESC`,
...(status && status !== 'open' ? [status] : [])).map((p) => ({ ...p, number: problemNumber(p.id) }));

export function saveProblem(id, body, actor) {
  const title = clean(body.title, 200);
  if (!title) throw new Error('Give the problem a title.');
  const status = PROBLEM_STATUSES.includes(body.status) ? body.status : 'Open';
  const priority = ['Critical', 'High', 'Medium', 'Low'].includes(body.priority) ? body.priority : 'Medium';
  const at = now();
  if (id) {
    const before = getProblem(id);
    run(`UPDATE problems SET title=?, description=?, status=?, priority=?, category_id=?, owner_id=?, root_cause=?, workaround=?, resolution=?,
         updated_at=?, resolved_at = CASE WHEN ? IN ('Resolved','Closed') THEN COALESCE(resolved_at, ?) ELSE NULL END WHERE id=?`,
    title, clean(body.description), status, priority, body.category_id || null, body.owner_id || null, clean(body.root_cause) || null,
    clean(body.workaround) || null, clean(body.resolution) || null, at, status, at, id);
    if (before.status !== status) itsmLog('problem', id, actor.id, 'status', `${before.status} → ${status}`);
    if (!before.workaround && body.workaround) itsmLog('problem', id, actor.id, 'workaround', 'Workaround published');
    if (!before.root_cause && body.root_cause) itsmLog('problem', id, actor.id, 'root cause', 'Root cause recorded');
    return id;
  }
  const newId = Number(run(`INSERT INTO problems (title, description, status, priority, category_id, owner_id, root_cause, workaround, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, title, clean(body.description), status, priority, body.category_id || null, body.owner_id || actor.id,
  clean(body.root_cause) || null, clean(body.workaround) || null, actor.id, at, at).lastInsertRowid);
  itsmLog('problem', newId, actor.id, 'created');
  return newId;
}

/** Resolving a problem can resolve its open incidents with a note to each requester. */
export function resolveLinkedIncidents(problemId, actor, message) {
  const p = getProblem(problemId);
  const open = all("SELECT id FROM tickets WHERE problem_id = ? AND status IN ('New','Open','In Progress','Pending')", problemId);
  for (const t of open) {
    addComment({ ticketId: t.id, authorId: actor.id, source: 'agent', body: message || `The underlying problem (${p.number}: ${p.title}) has been fixed. Please reply if you still see the issue.` }, { notify: false });
    updateTicket(t.id, { status: 'Resolved' }, actor.id);
  }
  itsmLog('problem', problemId, actor.id, 'incidents resolved', `${open.length} linked incident(s) resolved`);
  return open.length;
}

// ------------------------------------------------------------------ changes
export const getChange = (id) => {
  const c = one(`SELECT c.*, u.name owner_name, cb.name created_by_name FROM changes c LEFT JOIN users u ON u.id = c.owner_id
    LEFT JOIN users cb ON cb.id = c.created_by WHERE c.id = ?`, id);
  return c ? { ...c, number: changeNumber(c.id) } : null;
};
export const listChanges = ({ status, upcoming } = {}) => all(`SELECT c.*, u.name owner_name FROM changes c LEFT JOIN users u ON u.id = c.owner_id
  ${upcoming ? "WHERE c.status IN ('Approved','Scheduled','In Progress') AND (c.planned_end IS NULL OR c.planned_end >= ?)" : status === 'open'
    ? "WHERE c.status NOT IN ('Closed','Cancelled','Rejected')" : status ? 'WHERE c.status = ?' : ''}
  ORDER BY COALESCE(c.planned_start, c.created_at) ${upcoming ? 'ASC' : 'DESC'}`, ...(upcoming ? [now()] : status && status !== 'open' ? [status] : []))
  .map((c) => ({ ...c, number: changeNumber(c.id) }));

const isoOrNull = (v) => (v && !Number.isNaN(new Date(v).getTime()) ? new Date(v).toISOString() : null);

export function saveChange(id, body, actor) {
  const title = clean(body.title, 200);
  if (!title) throw new Error('Give the change a title.');
  const start = isoOrNull(body.planned_start);
  const end = isoOrNull(body.planned_end);
  if (start && end && end <= start) throw new Error('The planned end must be after the start.');
  const vals = [title, clean(body.description), CHANGE_TYPES.includes(body.change_type) ? body.change_type : 'Normal',
    RISKS.includes(body.risk) ? body.risk : 'Medium', clean(body.impact, 1000) || null, start, end, clean(body.implementation_plan) || null,
    clean(body.backout_plan) || null, clean(body.test_plan) || null, body.owner_id || actor.id, body.problem_id || null];
  const at = now();
  if (id) {
    const c = getChange(id);
    if (!['Draft', 'Rejected'].includes(c.status)) throw new Error(`A change that is ${c.status} can no longer be edited; cancel it and raise a new one.`);
    run(`UPDATE changes SET title=?, description=?, change_type=?, risk=?, impact=?, planned_start=?, planned_end=?, implementation_plan=?,
         backout_plan=?, test_plan=?, owner_id=?, problem_id=?, updated_at=? WHERE id=?`, ...vals, at, id);
    itsmLog('change', id, actor.id, 'edited');
    return id;
  }
  const newId = Number(run(`INSERT INTO changes (title, description, change_type, risk, impact, planned_start, planned_end, implementation_plan,
    backout_plan, test_plan, owner_id, problem_id, created_by, created_at, updated_at, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'Draft')`,
  ...vals, actor.id, at, at).lastInsertRowid);
  itsmLog('change', newId, actor.id, 'created');
  return newId;
}

export const cabMembers = () => all("SELECT id, name, email FROM users WHERE cab_member = 1 AND active = 1 AND role IN ('agent','admin') ORDER BY name");

/** Submit for approval. Standard changes are pre-approved; others go to the CAB (emergency: any one member). */
export function submitChange(id, actor) {
  const c = getChange(id);
  if (!c || !['Draft', 'Rejected'].includes(c.status)) throw new Error('Only draft or rejected changes can be submitted.');
  if (c.change_type !== 'Standard' && (!c.implementation_plan || !c.backout_plan)) throw new Error('Add an implementation plan and a back-out plan before submitting.');
  if (c.change_type === 'Standard') {
    setChangeStatus(id, 'Approved', actor, 'Standard change: pre-approved');
    return 'approved';
  }
  const members = cabMembers().map((m) => m.id);
  if (!members.filter((m) => m !== actor.id).length) throw new Error('No CAB members are set up. An admin can mark agents as CAB members under Users.');
  cancelChain('change', id);
  // Normal: every CAB member must approve (High risk) or any member (Low/Medium); Emergency: any member.
  const rule = c.change_type === 'Normal' && c.risk === 'High' ? 'all' : 'any';
  createChain('change', id, [{ approvers: members, rule }], { requestedBy: actor.id });
  setChangeStatus(id, 'Awaiting CAB', actor, `Submitted to CAB (${rule === 'all' ? 'all members must approve' : 'one approval needed'})`);
  return 'submitted';
}

export function setChangeStatus(id, status, actor, detail = null) {
  const c = getChange(id);
  if (!CHANGE_STATUSES.includes(status) || !c) return;
  run('UPDATE changes SET status = ?, updated_at = ? WHERE id = ?', status, now(), id);
  itsmLog('change', id, actor?.id || null, 'status', `${c.status} → ${status}${detail ? ` · ${detail}` : ''}`);
  audit(actor || 'system', 'change.status', c.number, `${c.status} → ${status}`);
}

export function onChangeApproval(id, outcome, by, comment) {
  setChangeStatus(id, outcome === 'approved' ? 'Approved' : 'Rejected', by, comment || null);
}

export const changeApprovals = (id) => chainFor('change', id);

/** Changes whose planned window overlaps [start, end] (conflict check for the CAB). */
export function overlappingChanges(change) {
  if (!change.planned_start || !change.planned_end) return [];
  return all(`SELECT id, title, planned_start, planned_end, status FROM changes WHERE id != ? AND status IN ('Approved','Scheduled','In Progress','Awaiting CAB')
    AND planned_start < ? AND planned_end > ?`, change.id, change.planned_end, change.planned_start).map((c) => ({ ...c, number: changeNumber(c.id) }));
}

// ------------------------------------------------------------------ monitoring alerts
const SEVERITY = { sev0: 'Critical', sev1: 'High', sev2: 'Medium', sev3: 'Low', sev4: 'Low', critical: 'Critical', high: 'High', medium: 'Medium', moderate: 'Medium', low: 'Low', informational: 'Low', warning: 'Medium', error: 'High' };

/** Normalises Azure Monitor (common alert schema), Defender/Sentinel-style and generic JSON payloads. */
export function normaliseAlert(body) {
  const ess = body?.data?.essentials;
  if (ess) {
    const ctx = body.data.alertContext || {};
    return {
      source: `Azure Monitor${ess.monitoringService ? ` (${ess.monitoringService})` : ''}`,
      key: `azmon:${ess.alertRule || ess.originAlertId}:${(ess.alertTargetIDs || []).join(',')}`.slice(0, 400),
      title: ess.alertRule || 'Azure Monitor alert',
      severity: SEVERITY[String(ess.severity || '').toLowerCase()] || 'Medium',
      resolved: String(ess.monitorCondition || '').toLowerCase() === 'resolved',
      description: [ess.description, ess.alertTargetIDs?.length ? `Affected: ${ess.alertTargetIDs.join(', ')}` : '', ess.firedDateTime ? `Fired: ${ess.firedDateTime}` : '',
        ctx.condition?.allOf?.[0] ? `Condition: ${ctx.condition.allOf[0].metricName || ''} ${ctx.condition.allOf[0].operator || ''} ${ctx.condition.allOf[0].threshold || ''} (value ${ctx.condition.allOf[0].metricValue ?? '?'})` : '',
      ].filter(Boolean).join('\n'),
    };
  }
  const title = clean(body?.title || body?.alertName || body?.name || body?.AlertDisplayName || 'Monitoring alert', 200);
  const status = String(body?.status || body?.state || body?.Status || '').toLowerCase();
  return {
    source: clean(body?.source || body?.ProductName || 'Monitoring', 80),
    key: clean(body?.id || body?.alertId || body?.SystemAlertId || `${body?.source || 'generic'}:${title}`, 400),
    title,
    severity: SEVERITY[String(body?.severity || body?.Severity || '').toLowerCase()] || 'Medium',
    resolved: ['resolved', 'closed', 'ok', 'recovered'].includes(status),
    description: clean(body?.description || body?.Description || body?.message || JSON.stringify(body).slice(0, 2000), 4000),
  };
}

export function monitoringUser() {
  return findOrCreateRequester('monitoring@nexus.local', 'Monitoring');
}

/** Fired: open (or update) one incident per alert key. Resolved: note it and resolve the incident. */
export function ingestAlert(body) {
  const a = normaliseAlert(body);
  const at = now();
  const open = one("SELECT * FROM alerts WHERE alert_key = ? AND state = 'firing' ORDER BY id DESC LIMIT 1", a.key);
  if (a.resolved) {
    if (!open) return { action: 'ignored' };
    run("UPDATE alerts SET state = 'resolved', updated_at = ? WHERE id = ?", at, open.id);
    if (open.ticket_id) {
      const t = getTicket(open.ticket_id);
      const mon = monitoringUser();
      addComment({ ticketId: t.id, authorId: mon.id, body: `Alert cleared by ${a.source} at ${at}. Confirm the service is healthy, then resolve.`, source: 'monitor' }, { notify: false });
    }
    return { action: 'resolved', ticketId: open.ticket_id };
  }
  if (open) {
    run('UPDATE alerts SET occurrences = occurrences + 1, updated_at = ? WHERE id = ?', at, open.id);
    if (open.ticket_id) logActivity(open.ticket_id, null, 'alert', `Alert fired again (${open.occurrences + 1} times)`);
    return { action: 'updated', ticketId: open.ticket_id };
  }
  const mon = monitoringUser();
  const t = createTicket({
    subject: `[Alert] ${a.title}`, description: `${a.source} raised an alert.\n\n${a.description}`, priority: a.severity,
    type: 'Incident', requesterId: mon.id, source: 'monitor',
  }, { notify: false });
  run('INSERT INTO alerts (source, alert_key, title, severity, ticket_id, payload, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    a.source, a.key, a.title, a.severity, t.id, JSON.stringify(body).slice(0, 20000), at, at);
  if (a.severity === 'Critical') updateTicket(t.id, { major_incident: 1 }, null, { notify: false });
  emit('alert.fired', { ticket: getTicket(t.id), alert: a });
  return { action: 'created', ticketId: t.id };
}

export const recentAlerts = () => all('SELECT * FROM alerts ORDER BY updated_at DESC LIMIT 100');

export const alertWebhookPath = () => `${config.baseUrl}/inbound/alerts?token=…`;
