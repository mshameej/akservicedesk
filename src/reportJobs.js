// Scheduled report emails (daily, weekly or monthly) to managers and team leads.
import { all, one, run, now } from './db.js';
import { config } from './config.js';
import { displayTimezone, zonedParts, WEEKDAYS } from './businessHours.js';
import { fullReport, digitalKpis, KPI_DEFS } from './reports.js';
import { sendMail } from './mailer.js';
import { brand } from './branding.js';
import { audit } from './audit.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, unit) => (v == null ? '—' : `${v}${unit === '%' ? '%' : unit === 'h' ? ' h' : unit === '/5' ? ' / 5' : ''}`);

export function describeSchedule(s) {
  const h = `${String(s.hour).padStart(2, '0')}:00`;
  if (s.frequency === 'daily') return `Daily at ${h}`;
  if (s.frequency === 'weekly') return `Every ${WEEKDAYS[s.weekday]} at ${h}`;
  return `Monthly on the 1st at ${h}`;
}

/** HTML email body for one report. */
export function renderReport(s) {
  const b = brand();
  const to = new Date().toISOString().slice(0, 10);
  const r = fullReport({ days: s.range_days, to });
  const d = digitalKpis({ days: s.range_days, to });
  const k = r.kpis;
  const team = s.team_id ? r.teams.find((t) => t.id === s.team_id) : null;
  const cell = 'padding:8px 10px;border-bottom:1px solid #e7eaf0;font-size:13px';
  const head = 'padding:8px 10px;border-bottom:2px solid #d5dae3;font-size:12px;color:#5b6270;text-align:left';
  const tiles = [
    ['Created', k.created], ['Resolved', k.resolved], ['Open now', k.openNow], ['Overdue now', k.overdueNow],
    ['Response SLA', fmt(k.responseSla, '%')], ['Resolution SLA', fmt(k.resolutionSla, '%')], ['Avg resolution', fmt(k.avgResolutionHours, 'h')], ['CSAT', fmt(k.csatAvg, '/5')],
  ];
  const tileHtml = `<table role="presentation" style="width:100%;border-collapse:separate;border-spacing:6px">${[0, 4].map((i) => `<tr>${tiles.slice(i, i + 4).map(([l, v]) =>
    `<td style="background:#f4f6fa;border-radius:8px;padding:10px;width:25%"><div style="font-size:11px;color:#5b6270">${esc(l)}</div><div style="font-size:20px;font-weight:700;color:#191919">${esc(v)}</div></td>`).join('')}</tr>`).join('')}</table>`;
  const kpiRows = KPI_DEFS.map((def) => `<tr><td style="${cell}">${esc(def.label)}</td><td style="${cell};text-align:right"><strong>${esc(fmt(d.values[def.key], def.unit))}</strong></td><td style="${cell};text-align:right;color:#5b6270">${def.target == null ? '30% below baseline' : esc(fmt(def.target, def.unit))}</td></tr>`).join('');
  const teamRows = r.teams.filter((t) => !team || t.id === team.id).map((t) => `<tr><td style="${cell}">${esc(t.name)}</td><td style="${cell};text-align:right">${t.created}</td><td style="${cell};text-align:right">${t.resolved}</td><td style="${cell};text-align:right">${t.open_now}</td><td style="${cell};text-align:right">${fmt(t.res_sla, '%')}</td></tr>`).join('');
  const catRows = r.byCategory.slice(0, 6).map((c) => `<tr><td style="${cell}">${esc(c.label)}</td><td style="${cell};text-align:right">${c.n}</td></tr>`).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#191919">
  <div style="max-width:680px;margin:0 auto;padding:24px">
    <div style="background:#fff;padding:18px 24px;border-radius:10px 10px 0 0;border-bottom:3px solid ${b.accent}">
      <div style="font-weight:700;font-size:15px">${esc(b.name)} · ${esc(s.name)}</div>
      <div style="font-size:12px;color:#5b6270">${esc(r.range.from)} to ${esc(r.range.to)}${team ? ` · ${esc(team.name)}` : ''}</div>
    </div>
    <div style="background:#fff;padding:16px 18px 24px;border-radius:0 0 10px 10px">
      ${tileHtml}
      <h3 style="font-size:14px;margin:18px 6px 6px">Digital operations KPIs</h3>
      <table style="width:100%;border-collapse:collapse"><tr><th style="${head}">Measure</th><th style="${head};text-align:right">Actual</th><th style="${head};text-align:right">Target</th></tr>${kpiRows}</table>
      <h3 style="font-size:14px;margin:18px 6px 6px">Teams</h3>
      <table style="width:100%;border-collapse:collapse"><tr><th style="${head}">Team</th><th style="${head};text-align:right">Created</th><th style="${head};text-align:right">Resolved</th><th style="${head};text-align:right">Open</th><th style="${head};text-align:right">Resolution SLA</th></tr>${teamRows}</table>
      <h3 style="font-size:14px;margin:18px 6px 6px">Top categories</h3>
      <table style="width:100%;border-collapse:collapse">${catRows || `<tr><td style="${cell}">No tickets in this period</td></tr>`}</table>
      <p style="margin:20px 6px 0"><a href="${esc(config.baseUrl)}/agent/reports?days=${s.range_days}" style="background:${b.accent};color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">Open full report</a></p>
    </div>
    <p style="text-align:center;font-size:11px;color:#858c99;margin:14px 0 0">${esc(b.company)} · ${esc(describeSchedule(s))} · managed in ${esc(b.name)} under Admin › Scheduled reports</p>
  </div></body></html>`;
  const text = [`${s.name} (${r.range.from} to ${r.range.to})`, '', ...tiles.map(([l, v]) => `${l}: ${v}`), '', ...KPI_DEFS.map((def) => `${def.label}: ${fmt(d.values[def.key], def.unit)}`), '', `${config.baseUrl}/agent/reports`].join('\n');
  return { html, text, subject: `${b.name} report: ${s.name} (${r.range.from} – ${r.range.to})` };
}

export async function sendReport(s, actor = null) {
  const m = renderReport(s);
  const recipients = s.recipients.split(/[,;\s]+/).map((x) => x.trim()).filter((x) => /^[^@\s]+@[^@\s]+$/.test(x));
  for (const to of recipients) await sendMail({ to, subject: m.subject, html: m.html, text: m.text });
  run('UPDATE report_schedules SET last_sent = ? WHERE id = ?', now(), s.id);
  audit(actor || 'scheduler', 'report.sent', s.name, recipients.join(', '));
  return recipients.length;
}

/** True when the schedule is due now (local time in the head-office calendar) and not yet sent this period. */
export function isDue(s, at = Date.now()) {
  if (!s.active) return false;
  const tz = displayTimezone();
  const p = zonedParts(at, tz);
  if (p.h !== s.hour) return false;
  if (s.frequency === 'weekly' && p.wd !== s.weekday) return false;
  if (s.frequency === 'monthly' && p.d !== 1) return false;
  return !s.last_sent || at - new Date(s.last_sent).getTime() > 2 * 3600 * 1000;
}

export async function runDueReports() {
  let n = 0;
  for (const s of all('SELECT * FROM report_schedules WHERE active = 1')) {
    if (isDue(s)) { await sendReport(s).catch((e) => console.error('[reports]', e.message)); n++; }
  }
  return n;
}

export const getSchedule = (id) => one('SELECT * FROM report_schedules WHERE id = ?', id);
