import { db, one, all, run, now, tx } from './db.js';
import { config } from './config.js';
import { sendMail, renderEmail } from './mailer.js';
import { addBusinessMinutes, scheduleForTeam, routeTeam } from './businessHours.js';
import { emit } from './events.js';
import { TICKET_SOURCES } from './db.js';

export const STATUSES = ['New', 'Open', 'In Progress', 'Pending', 'Resolved', 'Closed'];
export const OPEN_STATUSES = ['New', 'Open', 'In Progress', 'Pending'];
export const PRIORITIES = ['Critical', 'High', 'Medium', 'Low'];
export const TYPES = ['Incident', 'Service Request', 'Question', 'Problem', 'Change'];
export const SOURCES = TICKET_SOURCES;
export const AGENT_SOURCES = ['phone', 'agent', 'email', 'portal', 'chat', 'teams', 'whatsapp'];

const NUMBER_OFFSET = 1000;
export const ticketNumber = (id) => `${config.ticketPrefix}-${id + NUMBER_OFFSET}`;
export function parseTicketNumber(str) {
  const m = String(str || '').match(new RegExp(`${config.ticketPrefix}-(\\d+)`, 'i'));
  return m ? Number(m[1]) - NUMBER_OFFSET : null;
}

// SLA targets are measured in working minutes on the ticket team's business-hours calendar.
export function slaDue(priority, fromIso, teamId = null) {
  const p = one('SELECT * FROM sla_policies WHERE priority = ?', priority);
  if (!p) return { response_due: null, resolution_due: null };
  const schedule = scheduleForTeam(teamId);
  return {
    response_due: addBusinessMinutes(fromIso, p.response_mins, schedule),
    resolution_due: addBusinessMinutes(fromIso, p.resolution_mins, schedule),
  };
}

// Returns {state, label} for response and resolution SLA targets.
export function slaState(t, at = new Date()) {
  const calc = (due, doneAt, isDone) => {
    if (!due) return { state: 'na', label: 'No SLA' };
    const dueMs = new Date(due).getTime();
    if (isDone) {
      return new Date(doneAt).getTime() <= dueMs ? { state: 'met', label: 'Met' } : { state: 'breached', label: 'Breached' };
    }
    if (['Pending'].includes(t.status)) return { state: 'paused', label: 'On hold' };
    const left = dueMs - at.getTime();
    if (left < 0) return { state: 'breached', label: `Overdue ${fmtDur(-left)}` };
    const total = dueMs - new Date(t.created_at).getTime();
    if (left < total * 0.25) return { state: 'at-risk', label: `${fmtDur(left)} left` };
    return { state: 'ok', label: `${fmtDur(left)} left` };
  };
  return {
    response: calc(t.response_due, t.first_response_at, !!t.first_response_at),
    resolution: calc(t.resolution_due, t.resolved_at, !!t.resolved_at),
  };
}

export function fmtDur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

const TICKET_SELECT = `
  SELECT t.*, c.name AS category, r.name AS requester_name, r.email AS requester_email,
         r.department AS requester_department, r.location AS requester_location,
         a.name AS assignee_name, a.email AS assignee_email, tm.name AS team
  FROM tickets t
  LEFT JOIN teams tm ON tm.id = t.team_id
  LEFT JOIN categories c ON c.id = t.category_id
  JOIN users r ON r.id = t.requester_id
  LEFT JOIN users a ON a.id = t.assignee_id`;

const decorate = (t) => (t ? { ...t, number: ticketNumber(t.id), sla: slaState(t) } : null);

export const getTicket = (id) => decorate(one(`${TICKET_SELECT} WHERE t.id = ?`, id));

export function listTickets(filters = {}, { limit = 50, offset = 0, order = 't.updated_at DESC' } = {}) {
  const where = [];
  const params = [];
  if (filters.requesterId) { where.push('t.requester_id = ?'); params.push(filters.requesterId); }
  if (filters.assigneeId === 'none') where.push('t.assignee_id IS NULL');
  else if (filters.assigneeId) { where.push('t.assignee_id = ?'); params.push(Number(filters.assigneeId)); }
  if (filters.status === 'open') where.push(`t.status IN (${OPEN_STATUSES.map(() => '?').join(',')})`), params.push(...OPEN_STATUSES);
  else if (filters.status) { where.push('t.status = ?'); params.push(filters.status); }
  if (filters.teamId) { where.push('t.team_id = ?'); params.push(Number(filters.teamId)); }
  if (filters.priority) { where.push('t.priority = ?'); params.push(filters.priority); }
  if (filters.categoryId) { where.push('t.category_id = ?'); params.push(Number(filters.categoryId)); }
  if (filters.source) { where.push('t.source = ?'); params.push(filters.source); }
  if (filters.type) { where.push('t.type = ?'); params.push(filters.type); }
  if (filters.overdue) {
    where.push(`t.status IN ('New','Open','In Progress') AND (
      (t.first_response_at IS NULL AND t.response_due < ?) OR (t.resolved_at IS NULL AND t.resolution_due < ?))`);
    params.push(now(), now());
  }
  if (filters.q) {
    const id = parseTicketNumber(filters.q);
    if (id) { where.push('t.id = ?'); params.push(id); } else {
      where.push('(t.subject LIKE ? OR t.description LIKE ? OR r.name LIKE ? OR r.email LIKE ?)');
      const like = `%${filters.q}%`;
      params.push(like, like, like, like);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const SORTS = {
    updated: 't.updated_at DESC', created: 't.created_at DESC', oldest: 't.created_at ASC',
    priority: "CASE t.priority WHEN 'Critical' THEN 0 WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 ELSE 3 END, t.created_at",
    due: 'COALESCE(t.resolution_due, t.created_at) ASC',
  };
  const orderSql = SORTS[filters.sort] || order;
  const total = one(`SELECT COUNT(*) AS n FROM tickets t JOIN users r ON r.id = t.requester_id ${whereSql}`, ...params).n;
  const rows = all(`${TICKET_SELECT} ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`, ...params, limit, offset);
  return { total, rows: rows.map(decorate) };
}

export function logActivity(ticketId, actorId, action, detail = null, at = now()) {
  run('INSERT INTO activity (ticket_id, actor_id, action, detail, created_at) VALUES (?,?,?,?,?)', ticketId, actorId, action, detail, at);
}

// Picks an assignee: the category's default owner if they are in the ticket's team,
// otherwise the team member with the fewest open tickets (round-robin on ties).
// Falls back to all agents when the team has no active members.
function pickAssignee(categoryId, teamId) {
  if (categoryId) {
    const c = one(`SELECT c.default_assignee_id AS id, u.team_id FROM categories c JOIN users u ON u.id = c.default_assignee_id
                   WHERE c.id = ? AND u.active = 1`, categoryId);
    if (c?.id && (!teamId || c.team_id === teamId)) return c.id;
  }
  const leastLoaded = (teamFilter, ...p) => one(`SELECT u.id, (SELECT COUNT(*) FROM tickets t WHERE t.assignee_id = u.id
                   AND t.status IN ('New','Open','In Progress','Pending')) AS load
                 FROM users u WHERE u.role IN ('agent','admin') AND u.active = 1 ${teamFilter}
                 ORDER BY (u.role = 'admin'), load,
                   COALESCE((SELECT MAX(t.created_at) FROM tickets t WHERE t.assignee_id = u.id), '') ASC, u.id LIMIT 1`, ...p);
  const r = (teamId && leastLoaded('AND u.team_id = ?', teamId)) || leastLoaded('');
  return r?.id ?? null;
}

export function createTicket(input, { notify = true, autoAssign = true } = {}) {
  const at = input.createdAt || now();
  const priority = PRIORITIES.includes(input.priority) ? input.priority : 'Medium';
  const type = TYPES.includes(input.type) ? input.type : 'Incident';
  const categoryId = input.categoryId ? Number(input.categoryId) : null;
  const subject = String(input.subject || '').trim().slice(0, 200) || '(no subject)';
  const description = String(input.description || '').trim() || '(no description)';
  const requester = one('SELECT location FROM users WHERE id = ?', input.requesterId);
  const teamId = input.teamId ? Number(input.teamId) : routeTeam(requester?.location, categoryId);
  const assigneeId = input.assigneeId ? Number(input.assigneeId) : (autoAssign ? pickAssignee(categoryId, teamId) : null);
  const due = slaDue(priority, at, teamId);

  const source = TICKET_SOURCES.includes(input.source) ? input.source : 'portal';
  const id = tx(() => {
    const r = run(`INSERT INTO tickets (subject, description, status, priority, type, category_id, requester_id, assignee_id,
                    source, created_at, updated_at, response_due, resolution_due, email_message_id, team_id,
                    catalog_item_id, form_data, approval_status, external_ref, asset_id)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      subject, description, input.status || 'New', priority, type, categoryId, input.requesterId, assigneeId,
      source, at, at, due.response_due, due.resolution_due, input.emailMessageId || null, teamId,
      input.catalogItemId || null, input.formData ? JSON.stringify(input.formData) : null, input.approvalStatus || null,
      input.externalRef || null, input.assetId || null);
    const tid = Number(r.lastInsertRowid);
    logActivity(tid, input.actorId ?? input.requesterId, 'created', `via ${source}`, at);
    if (assigneeId) {
      const a = one('SELECT name FROM users WHERE id = ?', assigneeId);
      logActivity(tid, null, 'assigned', `Auto-assigned to ${a?.name}`, at);
    }
    return tid;
  });

  const t = getTicket(id);
  if (notify) {
    const ack = renderEmail({
      heading: 'We have received your request',
      intro: `Hello ${t.requester_name}, thank you for contacting ${config.deskName}. Your request has been logged and our team will respond as soon as possible.`,
      body: t.description.slice(0, 2000),
      ticket: t,
      cta: { label: 'View your request', url: `${config.baseUrl}/portal/tickets/${t.id}` },
    });
    sendMail({ to: t.requester_email, subject: `[${t.number}] ${t.subject}`, ...ack, ticketId: t.id, inReplyTo: input.emailMessageId });
    if (t.assignee_email) notifyAssignee(t);
  }
  if (!input.silent) emit('ticket.created', { ticket: t, notify });
  return t;
}

function notifyAssignee(t) {
  const m = renderEmail({
    heading: `Ticket ${t.number} assigned to you`,
    intro: `${t.requester_name} (${t.requester_email}) raised a ${t.priority.toLowerCase()} priority ${t.type.toLowerCase()}.`,
    body: t.description.slice(0, 2000), ticket: t,
    cta: { label: 'Open in agent console', url: `${config.baseUrl}/agent/tickets/${t.id}` },
  });
  sendMail({ to: t.assignee_email, subject: `[${t.number}] Assigned: ${t.subject}`, ...m, ticketId: t.id });
}

export function addComment({ ticketId, authorId, body, isInternal = false, source = 'portal', createdAt }, { notify = true } = {}) {
  const at = createdAt || now();
  const author = one('SELECT id, name, role FROM users WHERE id = ?', authorId);
  const t0 = getTicket(ticketId);
  if (!t0 || !author) throw new Error('Ticket or author not found');
  const staff = author.role !== 'requester';
  const internal = staff && !!isInternal;

  const commentId = tx(() => {
    const r = run('INSERT INTO comments (ticket_id, author_id, body, is_internal, source, created_at) VALUES (?,?,?,?,?,?)',
      ticketId, authorId, String(body).trim(), internal ? 1 : 0, source, at);
    const sets = ['updated_at = ?'];
    const params = [at];
    if (staff && !internal && !t0.first_response_at && authorId !== t0.requester_id) {
      sets.push('first_response_at = ?'); params.push(at);
    }
    if (staff && !internal && t0.status === 'New') {
      sets.push("status = 'Open'");
      logActivity(ticketId, authorId, 'status', 'New → Open', at);
    }
    if (!staff && ['Resolved', 'Pending', 'Closed'].includes(t0.status)) {
      sets.push("status = 'Open'", 'resolved_at = NULL', 'closed_at = NULL');
      logActivity(ticketId, authorId, 'status', `${t0.status} → Open (requester replied)`, at);
    }
    run(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`, ...params, ticketId);
    logActivity(ticketId, authorId, internal ? 'note' : 'reply', null, at);
    return Number(r.lastInsertRowid);
  });

  if (!internal) emit('ticket.comment', { ticketId, authorId, staff, body: String(body).trim(), source, notify });
  if (notify && !internal) {
    const t = getTicket(ticketId);
    if (staff) {
      const m = renderEmail({
        heading: `New reply on your request ${t.number}`,
        intro: `${author.name} from ${config.deskName} replied:`,
        body, ticket: t, cta: { label: 'View conversation', url: `${config.baseUrl}/portal/tickets/${t.id}` },
      });
      sendMail({ to: t.requester_email, subject: `Re: [${t.number}] ${t.subject}`, ...m, ticketId: t.id });
    } else if (t.assignee_email) {
      const m = renderEmail({
        heading: `${t.requester_name} replied on ${t.number}`, body, ticket: t,
        cta: { label: 'Open ticket', url: `${config.baseUrl}/agent/tickets/${t.id}` },
      });
      sendMail({ to: t.assignee_email, subject: `Re: [${t.number}] ${t.subject}`, ...m, ticketId: t.id });
    }
  }
  return commentId;
}

const EDITABLE = ['status', 'priority', 'type', 'category_id', 'team_id', 'assignee_id', 'subject', 'problem_id', 'change_id', 'asset_id', 'major_incident', 'approval_status'];

export function updateTicket(id, changes, actorId, { notify = true, at = now() } = {}) {
  const t0 = getTicket(id);
  if (!t0) throw new Error('Ticket not found');
  const sets = [];
  const params = [];
  const log = [];
  for (const key of EDITABLE) {
    if (!(key in changes)) continue;
    let v = changes[key];
    if (key.endsWith('_id')) v = v === '' || v === null || v === undefined ? null : Number(v);
    if (key === 'major_incident') v = v ? 1 : 0;
    if (key === 'status' && !STATUSES.includes(v)) continue;
    if (key === 'priority' && !PRIORITIES.includes(v)) continue;
    if (key === 'type' && !TYPES.includes(v)) continue;
    if (v === t0[key]) continue;
    sets.push(`${key} = ?`); params.push(v);
    log.push([key, t0[key], v]);
  }
  if (!sets.length) return t0;

  // Moving a ticket to another team: hand it to someone in that team unless an assignee was chosen.
  const teamChanged = log.some(([k]) => k === 'team_id');
  if (teamChanged && !log.some(([k]) => k === 'assignee_id')) {
    const newTeam = changes.team_id ? Number(changes.team_id) : null;
    const current = t0.assignee_id ? one('SELECT team_id FROM users WHERE id = ?', t0.assignee_id) : null;
    if (newTeam && current?.team_id !== newTeam) {
      const a = pickAssignee(null, newTeam);
      if (a && a !== t0.assignee_id) {
        sets.push('assignee_id = ?'); params.push(a);
        log.push(['assignee_id', t0.assignee_id, a]);
      }
    }
  }

  const newStatus = changes.status && changes.status !== t0.status ? changes.status : null;
  if (newStatus === 'Resolved') { sets.push('resolved_at = ?'); params.push(at); }
  if (newStatus === 'Closed') {
    sets.push('closed_at = ?'); params.push(at);
    if (!t0.resolved_at) { sets.push('resolved_at = ?'); params.push(at); }
  }
  if (newStatus && OPEN_STATUSES.includes(newStatus)) sets.push('resolved_at = NULL', 'closed_at = NULL');
  const priorityChanged = changes.priority && changes.priority !== t0.priority && PRIORITIES.includes(changes.priority);
  if (priorityChanged || teamChanged) {
    const due = slaDue(priorityChanged ? changes.priority : t0.priority, t0.created_at,
      teamChanged ? (changes.team_id ? Number(changes.team_id) : null) : t0.team_id);
    sets.push('response_due = ?', 'resolution_due = ?'); params.push(due.response_due, due.resolution_due);
  }
  sets.push('updated_at = ?'); params.push(at);

  tx(() => {
    run(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    for (const [key, from, to] of log) {
      if (key === 'assignee_id') {
        const name = to ? one('SELECT name FROM users WHERE id = ?', to)?.name : 'Unassigned';
        logActivity(id, actorId, 'assigned', `Assigned to ${name}`, at);
      } else if (key === 'team_id') {
        const name = to ? one('SELECT name FROM teams WHERE id = ?', to)?.name : 'None';
        logActivity(id, actorId, 'team', `Team → ${name}`, at);
      } else if (key === 'problem_id') {
        logActivity(id, actorId, 'problem', to ? `Linked to problem PRB-${to}` : 'Unlinked from problem', at);
      } else if (key === 'change_id') {
        logActivity(id, actorId, 'change', to ? `Linked to change CHG-${to}` : 'Unlinked from change', at);
      } else if (key === 'asset_id') {
        const name = to ? one('SELECT name FROM assets WHERE id = ?', to)?.name : 'None';
        logActivity(id, actorId, 'asset', `Asset → ${name}`, at);
      } else if (key === 'major_incident') {
        logActivity(id, actorId, 'major', to ? 'Declared a major incident' : 'Major incident stood down', at);
      } else if (key === 'category_id') {
        const name = to ? one('SELECT name FROM categories WHERE id = ?', to)?.name : 'None';
        logActivity(id, actorId, 'category', `Category → ${name}`, at);
      } else {
        logActivity(id, actorId, key, `${from ?? '—'} → ${to}`, at);
      }
    }
  });

  const t = getTicket(id);
  emit('ticket.updated', { ticket: t, before: t0, changes: Object.fromEntries(log.map(([k, f, v]) => [k, { from: f, to: v }])), actorId, notify });
  if (notify) {
    if (newStatus === 'Resolved') {
      const m = renderEmail({
        heading: `Your request ${t.number} has been resolved`,
        intro: 'We believe your request has been resolved. If the issue persists, simply reply to this email and the ticket will be reopened. We would value your feedback on the service you received.',
        ticket: t, cta: { label: 'Rate our service', url: `${config.baseUrl}/portal/tickets/${t.id}#feedback` },
      });
      sendMail({ to: t.requester_email, subject: `Resolved: [${t.number}] ${t.subject}`, ...m, ticketId: t.id });
    }
    if (log.some(([k]) => k === 'assignee_id') && t.assignee_email && t.assignee_id !== actorId) notifyAssignee(t);
  }
  return t;
}

export function getConversation(ticketId, { includeInternal = false } = {}) {
  const comments = all(`SELECT c.*, u.name AS author_name, u.role AS author_role FROM comments c
                        LEFT JOIN users u ON u.id = c.author_id WHERE c.ticket_id = ?
                        ${includeInternal ? '' : 'AND c.is_internal = 0'} ORDER BY c.created_at`, ticketId);
  const atts = all('SELECT id, comment_id, filename, size FROM attachments WHERE ticket_id = ? ORDER BY id', ticketId);
  for (const c of comments) c.attachments = atts.filter((a) => a.comment_id === c.id);
  return { comments, ticketAttachments: atts.filter((a) => !a.comment_id) };
}

export const getActivity = (ticketId) => all(`SELECT a.*, u.name AS actor_name FROM activity a
  LEFT JOIN users u ON u.id = a.actor_id WHERE a.ticket_id = ? ORDER BY a.created_at DESC, a.id DESC`, ticketId);

export function setSatisfaction(ticketId, rating, comment) {
  run('UPDATE tickets SET satisfaction = ?, satisfaction_comment = ? WHERE id = ?', rating, comment || null, ticketId);
  logActivity(ticketId, null, 'feedback', `Customer rated ${rating}/5`);
}

// Closes tickets that stayed Resolved for AUTO_CLOSE_DAYS without a reply.
export function autoCloseResolved() {
  const cutoff = new Date(Date.now() - config.autoCloseDays * 864e5).toISOString();
  const rows = all("SELECT id FROM tickets WHERE status = 'Resolved' AND resolved_at < ?", cutoff);
  for (const r of rows) updateTicket(r.id, { status: 'Closed' }, null, { notify: false });
  return rows.length;
}

export function findOrCreateRequester(email, name) {
  const e = String(email).trim().toLowerCase();
  const existing = one('SELECT * FROM users WHERE email = ?', e);
  if (existing) return existing;
  const r = run('INSERT INTO users (name, email, role, created_at) VALUES (?,?,?,?)', name || e.split('@')[0], e, 'requester', now());
  return one('SELECT * FROM users WHERE id = ?', Number(r.lastInsertRowid));
}

export { db };
