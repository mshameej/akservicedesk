// Admin and automation audit trail: who changed what, from where.
// Ticket-level history stays in the `activity` table; this log covers configuration changes,
// approvals, automation runs, sign-ins and integrations.
import { run, all, one, now } from './db.js';

export function audit(actor, action, target = null, detail = null, req = null) {
  const actorId = typeof actor === 'object' && actor ? actor.id : (Number.isInteger(actor) ? actor : null);
  const label = typeof actor === 'object' && actor ? `${actor.name} <${actor.email}>` : (typeof actor === 'string' ? actor : null);
  const ip = req ? (req.ip || req.socket?.remoteAddress || null) : null;
  run('INSERT INTO audit_log (actor_id, actor_label, action, target, detail, ip, created_at) VALUES (?,?,?,?,?,?,?)',
    actorId, label, String(action).slice(0, 100), target == null ? null : String(target).slice(0, 200),
    detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 4000), ip, now());
}

export function listAudit({ q = '', action = '', from = '', to = '', limit = 200, offset = 0 } = {}) {
  const where = [];
  const p = [];
  if (q) { where.push('(a.actor_label LIKE ? OR a.target LIKE ? OR a.detail LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (action) { where.push('a.action LIKE ?'); p.push(`${action}%`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('a.created_at >= ?'); p.push(`${from}T00:00:00.000Z`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('a.created_at <= ?'); p.push(`${to}T23:59:59.999Z`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return {
    total: one(`SELECT COUNT(*) n FROM audit_log a ${w}`, ...p).n,
    rows: all(`SELECT a.*, u.name actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ${w}
               ORDER BY a.id DESC LIMIT ? OFFSET ?`, ...p, limit, offset),
    actions: all('SELECT DISTINCT substr(action, 1, instr(action || \'.\', \'.\') - 1) a FROM audit_log ORDER BY a').map((r) => r.a),
  };
}
