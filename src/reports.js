import { one, all, now } from './db.js';
import { displayTimezone, zonedParts, scheduleForTeam, describeSchedule, isOpen } from './businessHours.js';
import { ticketNumber } from './tickets.js';

// Normalise a date range: from/to are YYYY-MM-DD (inclusive). Defaults: last 30 days.
export function parseRange(q = {}) {
  const today = new Date();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || '') ? q.to : today.toISOString().slice(0, 10);
  const days = Number(q.days) || 30;
  const fromDefault = new Date(new Date(`${to}T00:00:00Z`).getTime() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : fromDefault;
  return { from, to, fromIso: `${from}T00:00:00.000Z`, toIso: `${to}T23:59:59.999Z` };
}

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

export function kpis({ fromIso, toIso }) {
  const created = one('SELECT COUNT(*) n FROM tickets WHERE created_at BETWEEN ? AND ?', fromIso, toIso).n;
  const resolved = one('SELECT COUNT(*) n FROM tickets WHERE resolved_at BETWEEN ? AND ?', fromIso, toIso).n;
  const openNow = one("SELECT COUNT(*) n FROM tickets WHERE status IN ('New','Open','In Progress','Pending')").n;
  const unassigned = one("SELECT COUNT(*) n FROM tickets WHERE assignee_id IS NULL AND status IN ('New','Open','In Progress','Pending')").n;
  const t = now();
  const overdueNow = one(`SELECT COUNT(*) n FROM tickets WHERE status IN ('New','Open','In Progress') AND
     ((first_response_at IS NULL AND response_due < ?) OR (resolved_at IS NULL AND resolution_due < ?))`, t, t).n;
  const resp = one(`SELECT AVG((julianday(first_response_at) - julianday(created_at)) * 1440) avg_mins,
       SUM(first_response_at <= response_due) met, COUNT(*) n
     FROM tickets WHERE first_response_at IS NOT NULL AND created_at BETWEEN ? AND ?`, fromIso, toIso);
  const resl = one(`SELECT AVG((julianday(resolved_at) - julianday(created_at)) * 24) avg_hours,
       SUM(resolved_at <= resolution_due) met, COUNT(*) n
     FROM tickets WHERE resolved_at BETWEEN ? AND ?`, fromIso, toIso);
  const csat = one(`SELECT AVG(satisfaction) avg, COUNT(satisfaction) n, SUM(satisfaction >= 4) happy
     FROM tickets WHERE satisfaction IS NOT NULL AND resolved_at BETWEEN ? AND ?`, fromIso, toIso);
  // First-contact resolution: resolved with at most one public staff reply.
  const fcr = one(`SELECT COUNT(*) n FROM tickets t WHERE t.resolved_at BETWEEN ? AND ? AND
     (SELECT COUNT(*) FROM comments c JOIN users u ON u.id = c.author_id
      WHERE c.ticket_id = t.id AND c.is_internal = 0 AND u.role != 'requester') <= 1`, fromIso, toIso).n;
  return {
    created, resolved, openNow, unassigned, overdueNow,
    avgFirstResponseMins: resp.avg_mins == null ? null : Math.round(resp.avg_mins),
    responseSla: pct(resp.met, resp.n),
    avgResolutionHours: round1(resl.avg_hours),
    resolutionSla: pct(resl.met, resl.n),
    csatAvg: round1(csat.avg), csatResponses: csat.n, csatPct: pct(csat.happy, csat.n),
    fcrPct: pct(fcr, resolved),
  };
}

export function trend({ from, to, fromIso, toIso }) {
  const created = Object.fromEntries(all(`SELECT substr(created_at,1,10) d, COUNT(*) n FROM tickets
     WHERE created_at BETWEEN ? AND ? GROUP BY d`, fromIso, toIso).map((r) => [r.d, r.n]));
  const resolved = Object.fromEntries(all(`SELECT substr(resolved_at,1,10) d, COUNT(*) n FROM tickets
     WHERE resolved_at BETWEEN ? AND ? GROUP BY d`, fromIso, toIso).map((r) => [r.d, r.n]));
  const labels = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d = new Date(d.getTime() + 864e5)) {
    labels.push(d.toISOString().slice(0, 10));
  }
  return { labels, created: labels.map((l) => created[l] || 0), resolved: labels.map((l) => resolved[l] || 0) };
}

const groupCount = (expr, join, { fromIso, toIso }) => all(`SELECT ${expr} label, COUNT(*) n FROM tickets t ${join}
   WHERE t.created_at BETWEEN ? AND ? GROUP BY label ORDER BY n DESC`, fromIso, toIso);

export function breakdowns(range) {
  const order = (rows, keys) => keys.map((k) => ({ label: k, n: rows.find((r) => r.label === k)?.n || 0 }));
  return {
    byCategory: groupCount("COALESCE(c.name,'Uncategorised')", 'LEFT JOIN categories c ON c.id = t.category_id', range),
    byPriority: order(groupCount('t.priority', '', range), ['Critical', 'High', 'Medium', 'Low']),
    bySource: groupCount('t.source', '', range),
    byType: groupCount('t.type', '', range),
    backlogByStatus: order(all(`SELECT status label, COUNT(*) n FROM tickets
       WHERE status IN ('New','Open','In Progress','Pending') GROUP BY status`), ['New', 'Open', 'In Progress', 'Pending']),
    byDepartment: groupCount("COALESCE(NULLIF(r.department,''),'Unknown')", 'JOIN users r ON r.id = t.requester_id', range).slice(0, 10),
  };
}

export function backlogAging() {
  const rows = all(`SELECT (julianday('now') - julianday(created_at)) age FROM tickets
     WHERE status IN ('New','Open','In Progress','Pending')`);
  const buckets = [['< 1 day', 1], ['1–3 days', 3], ['3–7 days', 7], ['1–2 weeks', 14], ['> 2 weeks', Infinity]];
  const counts = buckets.map(() => 0);
  for (const r of rows) counts[buckets.findIndex(([, max]) => r.age < max)]++;
  return buckets.map(([label], i) => ({ label, n: counts[i] }));
}

export function agentPerformance({ fromIso, toIso }) {
  return all(`SELECT u.id, u.name,
      (SELECT COUNT(*) FROM tickets t WHERE t.assignee_id = u.id AND t.created_at BETWEEN ?1 AND ?2) assigned,
      (SELECT COUNT(*) FROM tickets t WHERE t.assignee_id = u.id AND t.resolved_at BETWEEN ?1 AND ?2) resolved,
      (SELECT COUNT(*) FROM tickets t WHERE t.assignee_id = u.id AND t.status IN ('New','Open','In Progress','Pending')) open_now,
      (SELECT AVG((julianday(t.first_response_at) - julianday(t.created_at)) * 1440) FROM tickets t
         WHERE t.assignee_id = u.id AND t.first_response_at IS NOT NULL AND t.created_at BETWEEN ?1 AND ?2) avg_resp_mins,
      (SELECT AVG((julianday(t.resolved_at) - julianday(t.created_at)) * 24) FROM tickets t
         WHERE t.assignee_id = u.id AND t.resolved_at BETWEEN ?1 AND ?2) avg_res_hours,
      (SELECT 100.0 * SUM(t.resolved_at <= t.resolution_due) / COUNT(*) FROM tickets t
         WHERE t.assignee_id = u.id AND t.resolved_at BETWEEN ?1 AND ?2) sla_pct,
      (SELECT AVG(t.satisfaction) FROM tickets t WHERE t.assignee_id = u.id AND t.satisfaction IS NOT NULL
         AND t.resolved_at BETWEEN ?1 AND ?2) csat,
      (SELECT COUNT(*) FROM comments c WHERE c.author_id = u.id AND c.created_at BETWEEN ?1 AND ?2) replies
    FROM users u WHERE u.role IN ('agent','admin') AND u.active = 1 ORDER BY resolved DESC, u.name`, fromIso, toIso)
    .filter((r) => r.assigned || r.open_now || r.replies)
    .map((r) => ({
      ...r, avg_resp_mins: r.avg_resp_mins == null ? null : Math.round(r.avg_resp_mins),
      avg_res_hours: round1(r.avg_res_hours), sla_pct: round1(r.sla_pct), csat: round1(r.csat),
    }));
}

export function slaByPriority({ fromIso, toIso }) {
  return ['Critical', 'High', 'Medium', 'Low'].map((p) => {
    const r = one(`SELECT COUNT(*) n, SUM(resolved_at <= resolution_due) met,
        SUM(first_response_at IS NOT NULL AND first_response_at <= response_due) resp_met,
        SUM(first_response_at IS NOT NULL) resp_n
      FROM tickets WHERE priority = ? AND resolved_at BETWEEN ? AND ?`, p, fromIso, toIso);
    return { priority: p, resolved: r.n, resolutionPct: pct(r.met, r.n), responsePct: pct(r.resp_met, r.resp_n) };
  });
}

// Created tickets by weekday (rows, Sunday first) × hour of day (cols), in the head-office time zone.
export function heatmap({ fromIso, toIso }) {
  const tz = displayTimezone();
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const r of all('SELECT created_at FROM tickets WHERE created_at BETWEEN ? AND ?', fromIso, toIso)) {
    const p = zonedParts(new Date(r.created_at).getTime(), tz);
    grid[p.wd][p.h]++;
  }
  return { grid, timezone: tz };
}

export function teamPerformance({ fromIso, toIso }) {
  return all(`SELECT tm.id, tm.name, tm.schedule_id,
      (SELECT COUNT(*) FROM tickets t WHERE t.team_id = tm.id AND t.created_at BETWEEN ?1 AND ?2) created,
      (SELECT COUNT(*) FROM tickets t WHERE t.team_id = tm.id AND t.resolved_at BETWEEN ?1 AND ?2) resolved,
      (SELECT COUNT(*) FROM tickets t WHERE t.team_id = tm.id AND t.status IN ('New','Open','In Progress','Pending')) open_now,
      (SELECT 100.0 * SUM(t.first_response_at <= t.response_due) / COUNT(*) FROM tickets t
         WHERE t.team_id = tm.id AND t.first_response_at IS NOT NULL AND t.created_at BETWEEN ?1 AND ?2) resp_sla,
      (SELECT 100.0 * SUM(t.resolved_at <= t.resolution_due) / COUNT(*) FROM tickets t
         WHERE t.team_id = tm.id AND t.resolved_at BETWEEN ?1 AND ?2) res_sla,
      (SELECT AVG((julianday(t.resolved_at) - julianday(t.created_at)) * 24) FROM tickets t
         WHERE t.team_id = tm.id AND t.resolved_at BETWEEN ?1 AND ?2) avg_res_hours,
      (SELECT AVG(t.satisfaction) FROM tickets t WHERE t.team_id = tm.id AND t.satisfaction IS NOT NULL
         AND t.resolved_at BETWEEN ?1 AND ?2) csat,
      (SELECT COUNT(*) FROM users u WHERE u.team_id = tm.id AND u.active = 1 AND u.role IN ('agent','admin')) members
    FROM teams tm ORDER BY tm.is_default DESC, tm.name`, fromIso, toIso)
    .map(({ schedule_id: sid, ...r }) => ({
      ...r, hours: describeSchedule(scheduleForTeam(r.id)),
      resp_sla: round1(r.resp_sla), res_sla: round1(r.res_sla), avg_res_hours: round1(r.avg_res_hours), csat: round1(r.csat),
    }));
}

export function fullReport(q) {
  const range = parseRange(q);
  return {
    range: { from: range.from, to: range.to },
    kpis: kpis(range), trend: trend(range), ...breakdowns(range),
    aging: backlogAging(), agents: agentPerformance(range), teams: teamPerformance(range), slaByPriority: slaByPriority(range), heatmap: heatmap(range),
  };
}

const OPEN = "('New','Open','In Progress','Pending')";

// Everything the live agent dashboard shows. The last 30 days are compared with the 30 days before.
export function dashboardData() {
  const cur = parseRange({ days: 30 });
  const prevTo = new Date(Date.parse(cur.fromIso) - 864e5).toISOString().slice(0, 10);
  const prev = parseRange({ days: 30, to: prevTo });
  const t = now();
  const in24h = new Date(Date.now() + 864e5).toISOString();
  const tr = trend(cur);

  // Open backlog at the end of each of the last 30 days.
  const backlogSeries = tr.labels.map((d) => {
    const end = d === cur.to ? t : `${d}T23:59:59.999Z`;
    return one(`SELECT COUNT(*) n FROM tickets WHERE created_at <= ?1 AND (resolved_at IS NULL OR resolved_at > ?1)
       AND NOT (resolved_at IS NULL AND status IN ('Resolved','Closed'))`, end).n;
  });
  const openByPriority = ['Critical', 'High', 'Medium', 'Low'].map((p) => ({
    label: p, n: one(`SELECT COUNT(*) n FROM tickets WHERE status IN ${OPEN} AND priority = ?`, p).n,
  }));
  const overdue = (a = '') => `${a}status IN ('New','Open','In Progress') AND
    ((${a}first_response_at IS NULL AND ${a}response_due < ?1) OR (${a}resolved_at IS NULL AND ${a}resolution_due < ?1))`;
  const dueSoon = one(`SELECT COUNT(*) n FROM tickets WHERE status IN ('New','Open','In Progress') AND resolved_at IS NULL
     AND resolution_due BETWEEN ? AND ?`, t, in24h).n;

  const teams = teamPerformance(cur).map((tm) => {
    const sched = scheduleForTeam(tm.id);
    const x = one(`SELECT SUM(${overdue()}) overdue, SUM(assignee_id IS NULL) unassigned, SUM(priority IN ('Critical','High')) urgent
       FROM tickets WHERE team_id = ?2 AND status IN ${OPEN}`, t, tm.id);
    return { ...tm, openNowFlag: sched ? isOpen(sched) : null, overdue: x.overdue || 0, unassigned: x.unassigned || 0, urgent: x.urgent || 0 };
  });

  const workload = all(`SELECT u.id, u.name, tm.name team,
      COUNT(t.id) open, COALESCE(SUM(${overdue('t.')}), 0) overdue,
      COALESCE(SUM(t.priority IN ('Critical','High')), 0) urgent
    FROM users u LEFT JOIN teams tm ON tm.id = u.team_id
    LEFT JOIN tickets t ON t.assignee_id = u.id AND t.status IN ${OPEN}
    WHERE u.role IN ('agent','admin') AND u.active = 1 GROUP BY u.id HAVING open > 0 OR u.role = 'agent' ORDER BY open DESC, u.name`, t);

  const categories = groupCount("COALESCE(c.name,'Uncategorised')", 'LEFT JOIN categories c ON c.id = t.category_id', cur).slice(0, 6);

  const activity = all(`SELECT a.action, a.detail, a.created_at, a.ticket_id, t.subject, u.name actor
     FROM activity a JOIN tickets t ON t.id = a.ticket_id LEFT JOIN users u ON u.id = a.actor_id
     WHERE a.action IN ('created','assigned','status','reply','feedback','team','priority') AND a.created_at <= ?
     ORDER BY a.created_at DESC, a.id DESC LIMIT 12`, t).map((a) => ({ ...a, number: ticketNumber(a.ticket_id) }));

  return {
    generatedAt: t, range: { from: cur.from, to: cur.to }, prevRange: { from: prev.from, to: prev.to },
    kpis: kpis(cur), prev: kpis(prev), trend: tr, backlogSeries, openByPriority, dueSoon,
    aging: backlogAging(), teams, workload, categories, activity,
  };
}

export function ticketsCsv({ fromIso, toIso }) {
  const rows = all(`SELECT t.id, t.subject, t.status, t.priority, t.type, c.name category, t.source,
      r.name requester, r.email requester_email, r.department, a.name assignee,
      t.created_at, t.first_response_at, t.resolved_at, t.closed_at, t.response_due, t.resolution_due, t.satisfaction
    FROM tickets t LEFT JOIN categories c ON c.id = t.category_id JOIN users r ON r.id = t.requester_id
    LEFT JOIN users a ON a.id = t.assignee_id WHERE t.created_at BETWEEN ? AND ? ORDER BY t.id`, fromIso, toIso);
  return rows;
}

export function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = (v) => {
    if (v == null) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // guard against CSV formula injection in Excel
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n');
}

// ------------------------------------------------------------ digital operations KPIs
// The eight outcome measures from the transformation proposal, with editable targets.
export const KPI_DEFS = [
  { key: 'selfResolution', label: 'Self-resolution rate', unit: '%', target: 30, better: 'higher', help: 'Assistant conversations that ended without a ticket, plus requests fulfilled by automation' },
  { key: 'automatedFulfilment', label: 'Automated fulfilment', unit: '%', target: 25, better: 'higher', help: 'Service requests completed end to end by a runbook' },
  { key: 'responseSla', label: 'First response within SLA', unit: '%', target: 95, better: 'higher', help: 'Business-hours response target met' },
  { key: 'resolutionSla', label: 'Resolution within SLA', unit: '%', target: 90, better: 'higher', help: 'Business-hours resolution target met' },
  { key: 'mttrHours', label: 'Mean time to resolve', unit: 'h', target: null, better: 'lower', help: 'Hours from creation to resolution; target is 30% below the baseline' },
  { key: 'csat', label: 'Customer satisfaction', unit: '/5', target: 4.3, better: 'higher', help: 'Average 1–5 rating' },
  { key: 'digitalShare', label: 'Digital channel share', unit: '%', target: 70, better: 'higher', help: 'Contacts through Teams, WhatsApp, the portal, the app or chat' },
  { key: 'triageAccuracy', label: 'Triage accuracy', unit: '%', target: 90, better: 'higher', help: 'AI category, team and priority kept by agents' },
];
const DIGITAL = ['portal', 'chat', 'teams', 'whatsapp', 'mobile', 'catalog'];

export function digitalKpis(q = {}) {
  const range = parseRange(q);
  const { fromIso, toIso } = range;
  const base = kpis(range);
  const convs = one(`SELECT COUNT(*) n FROM (SELECT DISTINCT user_id, substr(created_at,1,10) d, channel FROM chat_log
    WHERE role = 'user' AND created_at BETWEEN ? AND ?)`, fromIso, toIso).n;
  const convsWithTicket = one(`SELECT COUNT(*) n FROM (SELECT DISTINCT user_id, substr(created_at,1,10) d, channel FROM chat_log
    WHERE role = 'system' AND ticket_id IS NOT NULL AND created_at BETWEEN ? AND ?)`, fromIso, toIso).n;
  const automatedResolved = one(`SELECT COUNT(*) n FROM tickets WHERE automated = 1 AND resolved_at BETWEEN ? AND ?`, fromIso, toIso).n;
  const contacts = convs + one('SELECT COUNT(*) n FROM tickets WHERE created_at BETWEEN ? AND ? AND source NOT IN (\'monitor\',\'import\')', fromIso, toIso).n;
  const selfResolved = Math.max(0, convs - convsWithTicket) + automatedResolved;
  const sr = one(`SELECT COUNT(*) n, SUM(automated = 1) auto FROM tickets WHERE type = 'Service Request' AND created_at BETWEEN ? AND ?`, fromIso, toIso);
  const bySource = all(`SELECT source label, COUNT(*) n FROM tickets WHERE created_at BETWEEN ? AND ? AND source NOT IN ('monitor','import')
    GROUP BY source ORDER BY n DESC`, fromIso, toIso);
  const totalSrc = bySource.reduce((a, r) => a + r.n, 0);
  const digital = bySource.filter((r) => DIGITAL.includes(r.label)).reduce((a, r) => a + r.n, 0);
  const tri = one(`SELECT COUNT(*) n, SUM(triage_accepted = 1) ok FROM tickets WHERE triage_accepted IS NOT NULL AND created_at BETWEEN ? AND ?`, fromIso, toIso);
  const runs = one(`SELECT COUNT(*) n, SUM(status = 'succeeded') ok, SUM(status = 'failed') failed, SUM(status = 'simulated') simulated
    FROM runs WHERE created_at BETWEEN ? AND ?`, fromIso, toIso);
  const appr = one(`SELECT COUNT(*) n, AVG((julianday(decided_at) - julianday(created_at)) * 24) hours, SUM(status = 'approved') approved
    FROM approvals WHERE decided_at BETWEEN ? AND ?`, fromIso, toIso);
  const channels = all(`SELECT channel label, COUNT(DISTINCT user_id || substr(created_at,1,10)) n FROM chat_log
    WHERE role = 'user' AND created_at BETWEEN ? AND ? GROUP BY channel`, fromIso, toIso);
  return {
    range: { from: range.from, to: range.to },
    values: {
      selfResolution: pct(selfResolved, contacts),
      automatedFulfilment: pct(sr.auto || 0, sr.n),
      responseSla: base.responseSla,
      resolutionSla: base.resolutionSla,
      mttrHours: base.avgResolutionHours,
      csat: base.csatAvg,
      digitalShare: pct(digital, totalSrc),
      triageAccuracy: pct(tri.ok || 0, tri.n),
    },
    detail: {
      conversations: convs, conversationsWithTicket: convsWithTicket, automatedResolved, serviceRequests: sr.n,
      bySource, assistantChannels: channels, triaged: tri.n, runs: { total: runs.n, succeeded: runs.ok || 0, failed: runs.failed || 0, simulated: runs.simulated || 0 },
      approvals: { decided: appr.n, approved: appr.approved || 0, avgHours: round1(appr.hours) },
      pendingApprovals: one("SELECT COUNT(*) n FROM approvals WHERE status = 'pending'").n,
      majorIncidents: one("SELECT COUNT(*) n FROM tickets WHERE major_incident = 1 AND status IN ('New','Open','In Progress','Pending')").n,
    },
  };
}
