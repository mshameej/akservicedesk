// Approval chains for catalog requests, changes (CAB) and privileged automation runs.
// A chain has numbered steps; within a step either one approver suffices ('any') or all must
// approve ('all'). One rejection ends the chain. Outcomes are announced on the event bus.
import crypto from 'node:crypto';
import { all, one, run, now, tx } from './db.js';
import { config } from './config.js';
import { emit } from './events.js';
import { audit } from './audit.js';
import { getTicket, logActivity } from './tickets.js';
import { sendMail, renderEmail } from './mailer.js';

const target = (a) => (a.ticket_id ? { kind: 'ticket', id: a.ticket_id } : a.change_id ? { kind: 'change', id: a.change_id } : { kind: 'run', id: a.run_id });
const col = { ticket: 'ticket_id', change: 'change_id', run: 'run_id' };

export const changeNumber = (id) => `CHG-${String(id).padStart(4, '0')}`;
export const problemNumber = (id) => `PRB-${String(id).padStart(4, '0')}`;

/** Human description of what an approval is for. */
export function describeApproval(a) {
  const tg = target(a);
  if (tg.kind === 'ticket') {
    const t = getTicket(tg.id);
    return { label: t ? `${t.number} ${t.subject}` : `ticket ${tg.id}`, url: `/approvals/${a.token}`, ticket: t };
  }
  if (tg.kind === 'change') {
    const c = one('SELECT id, title, risk, change_type, planned_start FROM changes WHERE id = ?', tg.id);
    return { label: c ? `${changeNumber(c.id)} ${c.title}` : `change ${tg.id}`, url: `/approvals/${a.token}`, change: c };
  }
  const r = one('SELECT id, runbook, ticket_id FROM runs WHERE id = ?', tg.id);
  return { label: r ? `automation run #${r.id} (${r.runbook})` : `run ${tg.id}`, url: `/approvals/${a.token}`, run: r };
}

/**
 * Creates a chain. steps: [{ approvers: [userId, ...], rule: 'any'|'all' }, ...]
 * Steps with no approvers are skipped. Returns the number of approval rows created.
 */
export function createChain(kind, id, steps, { requestedBy = null } = {}) {
  const at = now();
  const real = steps.map((s) => ({ ...s, approvers: [...new Set((s.approvers || []).filter(Boolean).map(Number))].filter((x) => x !== requestedBy || s.allowSelf) }))
    .filter((s) => s.approvers.length);
  if (!real.length) return 0;
  let n = 0;
  tx(() => {
    real.forEach((s, i) => {
      for (const approverId of s.approvers) {
        run(`INSERT INTO approvals (${col[kind]}, step, rule, approver_id, status, token, created_at) VALUES (?,?,?,?,?,?,?)`,
          id, i + 1, s.rule === 'all' ? 'all' : 'any', approverId, i === 0 ? 'pending' : 'waiting', crypto.randomBytes(18).toString('base64url'), at);
        n++;
      }
    });
  });
  for (const a of all(`SELECT * FROM approvals WHERE ${col[kind]} = ? AND status = 'pending'`, id)) requested(a);
  return n;
}

function requested(a) {
  const approver = one('SELECT id, name, email FROM users WHERE id = ?', a.approver_id);
  const d = describeApproval(a);
  if (d.ticket) logActivity(d.ticket.id, null, 'approval', `Approval requested from ${approver?.name}`);
  if (approver?.email) {
    const m = renderEmail({
      heading: 'Your approval is needed',
      intro: `Hello ${approver.name}, please review ${d.label}.`,
      body: d.ticket ? d.ticket.description.slice(0, 1500) : undefined,
      cta: { label: 'Review and decide', url: `${config.baseUrl}${d.url}` },
    });
    sendMail({ to: approver.email, subject: `Approval needed: ${d.label}`, ...m, ticketId: d.ticket?.id || null });
  }
  emit('approval.requested', { approval: a, approver, description: d });
}

export const chainFor = (kind, id) => all(`SELECT a.*, u.name approver_name, u.email approver_email FROM approvals a
  JOIN users u ON u.id = a.approver_id WHERE a.${col[kind]} = ? ORDER BY a.step, a.id`, id);

export function chainStatus(kind, id) {
  const rows = chainFor(kind, id);
  if (!rows.length) return null;
  if (rows.some((r) => r.status === 'rejected')) return 'rejected';
  if (rows.every((r) => ['approved', 'cancelled'].includes(r.status)) && rows.some((r) => r.status === 'approved')) return 'approved';
  return 'pending';
}

export const pendingFor = (userId) => all(`SELECT * FROM approvals WHERE approver_id = ? AND status = 'pending' ORDER BY created_at`, userId)
  .map((a) => ({ ...a, ...describeApproval(a) }));

/** Records a decision. Returns {ok, decision, label} or {ok:false, error}. */
export function decide(approvalId, decision, user, comment = '', via = 'web') {
  const a = one('SELECT * FROM approvals WHERE id = ?', approvalId);
  if (!a) return { ok: false, error: 'Approval not found.' };
  if (a.approver_id !== user.id) return { ok: false, error: 'Only the named approver can decide this.' };
  if (a.status !== 'pending') return { ok: false, error: `This approval is already ${a.status === 'waiting' ? 'waiting for an earlier step' : a.status}.` };
  if (!['approved', 'rejected'].includes(decision)) return { ok: false, error: 'Unknown decision.' };
  const tg = target(a);
  const c = col[tg.kind];
  const at = now();
  let outcome = null;
  let nextStep = null;
  tx(() => {
    run('UPDATE approvals SET status = ?, comment = ?, decided_at = ?, decided_via = ? WHERE id = ?', decision, String(comment || '').slice(0, 2000) || null, at, via, a.id);
    if (decision === 'rejected') {
      run(`UPDATE approvals SET status = 'cancelled' WHERE ${c} = ? AND status IN ('pending','waiting')`, tg.id);
      outcome = 'rejected';
      return;
    }
    const step = all(`SELECT status FROM approvals WHERE ${c} = ? AND step = ?`, tg.id, a.step);
    const stepDone = a.rule === 'any' || step.every((s) => s.status === 'approved');
    if (!stepDone) return;
    run(`UPDATE approvals SET status = 'cancelled' WHERE ${c} = ? AND step = ? AND status = 'pending'`, tg.id, a.step);
    const next = one(`SELECT MIN(step) s FROM approvals WHERE ${c} = ? AND status = 'waiting'`, tg.id)?.s;
    if (next) {
      run(`UPDATE approvals SET status = 'pending' WHERE ${c} = ? AND step = ? AND status = 'waiting'`, tg.id, next);
      nextStep = next;
    } else outcome = 'approved';
  });
  const d = describeApproval(a);
  audit(user, `approval.${decision}`, d.label, { via, comment: comment || undefined });
  if (d.ticket) logActivity(d.ticket.id, user.id, 'approval', `${decision === 'approved' ? 'Approved' : 'Rejected'} by ${user.name}${comment ? `: ${comment}` : ''}`);
  if (nextStep) {
    for (const p of all(`SELECT * FROM approvals WHERE ${c} = ? AND step = ? AND status = 'pending'`, tg.id, nextStep)) requested(p);
  }
  if (outcome) {
    const decisions = chainFor(tg.kind, tg.id).filter((x) => x.decided_at);
    emit('approval.completed', { kind: tg.kind, id: tg.id, outcome, by: user, comment, decisions });
  }
  return { ok: true, decision, label: d.label, outcome };
}

export function decideByToken(token, decision, user, comment, via) {
  const a = one('SELECT id FROM approvals WHERE token = ?', String(token || ''));
  if (!a) return { ok: false, error: 'This approval link is not valid.' };
  return decide(a.id, decision, user, comment, via);
}

export function cancelChain(kind, id) {
  run(`UPDATE approvals SET status = 'cancelled' WHERE ${col[kind]} = ? AND status IN ('pending','waiting')`, id);
}
