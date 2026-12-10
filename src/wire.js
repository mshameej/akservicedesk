// Connects the event bus to triage, approvals, automation and the notification channels.
// Email notifications stay in tickets.js; this adds Teams, WhatsApp and push on top, and posts
// agent alerts (critical tickets, SLA breaches, possible major incidents) to the Teams channel.
import { bus } from './events.js';
import { one, all, now } from './db.js';
import { config } from './config.js';
import { getTicket, logActivity, ticketNumber } from './tickets.js';
import { triageTicket, noteHumanChange, noteClosed } from './triage.js';
import { onApprovalOutcome } from './catalog.js';
import { execute } from './runbooks.js';
import { onChangeApproval } from './itsm.js';
import * as teams from './teams.js';
import * as whatsapp from './whatsapp.js';
import { pushToUser } from './push.js';
import { run } from './db.js';

const portalUrl = (t) => `${config.baseUrl}/portal/tickets/${t.id}`;
const agentUrl = (t) => `${config.baseUrl}/agent/tickets/${t.id}`;
const quiet = (p) => p.catch((e) => console.error('[notify]', e.message));

/** Sends one update to a person on every channel they use besides email. */
export async function notifyUser(userId, { title, text, url, card, tag }) {
  const u = one('SELECT id, active, is_system FROM users WHERE id = ?', userId);
  if (!u || !u.active || u.is_system) return;
  await Promise.all([
    quiet(teams.sendToUser(userId, card ? { card, text: title } : { text: `**${title}**\n\n${text || ''}${url ? `\n\n${url}` : ''}` })),
    quiet(whatsapp.sendToUser(userId, `${title}\n${text ? `${String(text).slice(0, 600)}\n` : ''}${url || ''}`)),
    quiet(pushToUser(userId, { title, body: text, url, tag })),
  ]);
}

let wired = false;
export function wire() {
  if (wired) return;
  wired = true;

  bus.on('ticket.created', async ({ ticket: t }) => {
    if (!['import'].includes(t.source) && !t.catalog_item_id) await triageTicket(t.id);
    const fresh = getTicket(t.id);
    if (fresh.assignee_id) {
      notifyUser(fresh.assignee_id, { title: `${fresh.number} assigned to you`, text: `${fresh.priority} · ${fresh.subject}`, url: agentUrl(fresh), tag: `t${fresh.id}` });
    }
    if (['Critical'].includes(fresh.priority) || fresh.major_incident) {
      quiet(teams.postChannelAlert(teams.alertCard({
        heading: `${fresh.priority} ticket ${fresh.number}`, text: fresh.subject, url: agentUrl(fresh),
        facts: [['Requester', fresh.requester_name], ['Channel', fresh.source], ['Team', fresh.team || '—'], ['Assignee', fresh.assignee_name || 'Unassigned']],
      })));
    }
  });

  bus.on('ticket.comment', ({ ticketId, staff, body, notify }) => {
    if (!notify) return;
    const t = getTicket(ticketId);
    if (!t) return;
    if (staff) notifyUser(t.requester_id, { title: `Update on ${t.number}`, text: body.slice(0, 400), url: portalUrl(t), card: teams.ticketCard(t, `New reply on ${t.number}`, body), tag: `t${t.id}` });
    else if (t.assignee_id) notifyUser(t.assignee_id, { title: `${t.requester_name} replied on ${t.number}`, text: body.slice(0, 300), url: agentUrl(t), tag: `t${t.id}` });
  });

  bus.on('ticket.updated', ({ ticket: t, before, changes, actorId, notify }) => {
    noteHumanChange(before, changes, actorId);
    if (changes.status && ['Resolved', 'Closed'].includes(changes.status.to)) noteClosed(t);
    if (!notify) return;
    if (changes.status?.to === 'Resolved') {
      notifyUser(t.requester_id, { title: `${t.number} is resolved`, text: `${t.subject}. Reply if the problem continues, and please rate the service.`, url: `${portalUrl(t)}#feedback`, card: teams.ticketCard(t, `Your request ${t.number} is resolved`, 'Reply if the problem continues, and please rate the service.'), tag: `t${t.id}` });
    }
    if (changes.assignee_id?.to && changes.assignee_id.to !== actorId) {
      notifyUser(changes.assignee_id.to, { title: `${t.number} assigned to you`, text: `${t.priority} · ${t.subject}`, url: agentUrl(t), tag: `t${t.id}` });
    }
    if (changes.major_incident?.to === 1) {
      quiet(teams.postChannelAlert(teams.alertCard({ heading: `Major incident declared: ${t.number}`, text: t.subject, url: agentUrl(t), facts: [['Team', t.team || '—'], ['Owner', t.assignee_name || 'Unassigned']] })));
    }
  });

  bus.on('approval.requested', ({ approval, approver, description }) => {
    const facts = description.ticket
      ? [['Request', description.ticket.number], ['Item', description.ticket.subject], ['Requester', description.ticket.requester_name], ['Priority', description.ticket.priority]]
      : description.change ? [['Change', description.label], ['Risk', description.change.risk], ['Type', description.change.change_type], ['Planned', description.change.planned_start || 'not scheduled']]
        : [['Automation', description.label]];
    notifyUser(approver.id, {
      title: 'Your approval is needed', text: description.label, url: `${config.baseUrl}${description.url}`, tag: `a${approval.id}`,
      card: teams.approvalCard({ token: approval.token, heading: 'Your approval is needed', facts, details: description.ticket?.description, url: `${config.baseUrl}${description.url}` }),
    });
  });

  bus.on('approval.completed', ({ kind, id, outcome, by, comment }) => {
    if (kind === 'ticket') onApprovalOutcome(id, outcome, by, comment);
    else if (kind === 'change') onChangeApproval(id, outcome, by, comment);
    else if (kind === 'run') {
      if (outcome === 'approved') {
        run('UPDATE runs SET approved_by = ? WHERE id = ?', by.id, id);
        execute(id);
      } else {
        run("UPDATE runs SET status = 'rejected', finished_at = ? WHERE id = ?", now(), id);
        const r = one('SELECT ticket_id, runbook FROM runs WHERE id = ?', id);
        if (r?.ticket_id) logActivity(r.ticket_id, by.id, 'automation', `${r.runbook} rejected by ${by.name}`);
      }
    }
  });

  bus.on('run.completed', ({ run: r, ticket }) => {
    if (r.status === 'failed') {
      quiet(teams.postChannelAlert(teams.alertCard({ heading: `Automation failed: ${r.runbook}`, text: r.output?.split('\n').pop(), url: ticket ? agentUrl(ticket) : undefined, facts: ticket ? [['Ticket', ticket.number]] : [] })));
    }
  });

  bus.on('triage.cluster', ({ ticket, similar }) => {
    logActivity(ticket.id, null, 'triage', `Possible major incident: ${similar.length + 1} similar tickets in 2 hours (${similar.map((s) => ticketNumber(s.id)).join(', ')})`);
    quiet(teams.postChannelAlert(teams.alertCard({
      heading: `Possible major incident: ${similar.length + 1} similar tickets`, text: ticket.subject, url: agentUrl(ticket), tone: 'warning',
      facts: [['Latest', ticket.number], ['Others', similar.map((s) => ticketNumber(s.id)).join(', ')]],
    })));
  });

  bus.on('alert.fired', ({ ticket }) => {
    quiet(teams.postChannelAlert(teams.alertCard({ heading: `Monitoring alert: ${ticket.subject.replace(/^\[Alert\]\s*/, '')}`, text: ticket.description.slice(0, 500), url: agentUrl(ticket), facts: [['Ticket', ticket.number], ['Priority', ticket.priority]] })));
  });
}

/** Posts newly breached SLAs to the agents' channel (once per ticket and target). */
export function checkSlaBreaches() {
  const at = now();
  const rows = all(`SELECT id, response_due, resolution_due, first_response_at FROM tickets WHERE status IN ('New','Open','In Progress') AND
    ((first_response_at IS NULL AND response_due < ?) OR (resolved_at IS NULL AND resolution_due < ?))`, at, at);
  let n = 0;
  for (const r of rows) {
    const which = !r.first_response_at && r.response_due < at ? 'response' : 'resolution';
    if (one("SELECT 1 FROM activity WHERE ticket_id = ? AND action = 'sla' AND detail LIKE ?", r.id, `${which}%`)) continue;
    logActivity(r.id, null, 'sla', `${which} target breached`);
    const t = getTicket(r.id);
    n++;
    quiet(teams.postChannelAlert(teams.alertCard({
      heading: `SLA breached: ${t.number} (${which})`, text: t.subject, url: agentUrl(t), tone: 'warning',
      facts: [['Priority', t.priority], ['Team', t.team || '—'], ['Assignee', t.assignee_name || 'Unassigned']],
    })));
    if (t.assignee_id) notifyUser(t.assignee_id, { title: `SLA breached on ${t.number}`, text: `${which} target · ${t.subject}`, url: agentUrl(t), tag: `t${t.id}` });
  }
  return n;
}
