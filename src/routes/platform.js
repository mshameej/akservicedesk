// Integrations: channel webhooks (Teams, WhatsApp, monitoring alerts) and the admin pages that
// configure the platform (integrations, service catalog, automation, scheduled reports, audit log).
import { Router } from 'express';
import { one, all, run, now, setSetting } from '../db.js';
import { config } from '../config.js';
import { requireAdmin } from '../auth.js';
import { audit, listAudit } from '../audit.js';
import { toCsv } from '../reports.js';
import { graphEnabled, testGraph } from '../graph.js';
import { graphMail, mailStatus } from '../mailer.js';
import { aiEnabled } from '../chatbot.js';
import { entraEnabled } from '../entra.js';
import * as teams from '../teams.js';
import * as whatsapp from '../whatsapp.js';
import { ingestAlert } from '../itsm.js';
import { listItems, getItem, saveItem, fieldSpec, APPROVAL_RULES, FIELD_TYPES, ITEM_ICONS } from '../catalog.js';
import { RUNBOOKS, automationMode, setAutomationMode } from '../runbooks.js';
import { autoApply } from '../triage.js';
import { describeSchedule, sendReport, renderReport, getSchedule } from '../reportJobs.js';
import { WEEKDAYS } from '../businessHours.js';
import { pollGraphOnce } from '../inbound.js';

const r = Router();

// ------------------------------------------------------------------ webhooks (no session)
r.post('/api/teams/messages', (req, res) => teams.receive(req, res));
r.get('/api/whatsapp/webhook', (req, res) => {
  const challenge = whatsapp.verifySubscription(req.query);
  if (challenge === null) return res.status(403).send('Forbidden');
  res.type('text/plain').send(challenge);
});
r.post('/api/whatsapp/webhook', (req, res) => whatsapp.receive(req, res));
r.post('/inbound/alerts', (req, res) => {
  if (!config.alertWebhookToken || req.query.token !== config.alertWebhookToken) return res.status(401).json({ error: 'Invalid token' });
  const result = ingestAlert(req.body || {});
  res.json(result);
});

// ------------------------------------------------------------------ admin
r.use(['/admin/integrations', '/admin/catalog', '/admin/automation', '/admin/reports', '/admin/audit'], requireAdmin);

const status = () => ({
  graph: graphEnabled, graphTenant: config.graph.tenantId, mailbox: config.graph.mailbox, graphMail, mail: mailStatus(), mailTransport: config.mailTransport,
  teams: teams.teamsEnabled, teamsAppId: config.teams.appId, teamsWebhook: !!config.teams.alertWebhook,
  teamsUsers: one("SELECT COUNT(DISTINCT user_id) n FROM channel_links WHERE channel = 'teams'").n,
  whatsapp: whatsapp.whatsappEnabled, whatsappNumberId: config.whatsapp.phoneNumberId, whatsappTemplate: config.whatsapp.updateTemplate,
  whatsappUsers: one("SELECT COUNT(DISTINCT user_id) n FROM channel_links WHERE channel = 'whatsapp'").n,
  pushUsers: one("SELECT COUNT(DISTINCT user_id) n FROM channel_links WHERE channel = 'push'").n,
  alerts: !!config.alertWebhookToken, ai: aiEnabled, aiModel: config.ai.model, entra: entraEnabled,
  automation: automationMode(), triageAuto: autoApply(),
  urls: {
    teams: `${config.baseUrl}/api/teams/messages`, whatsapp: `${config.baseUrl}/api/whatsapp/webhook`,
    alerts: `${config.baseUrl}/inbound/alerts?token=<ALERT_WEBHOOK_TOKEN>`, manifest: `${config.baseUrl}/manifest.webmanifest`,
  },
});

r.get('/admin/integrations', (req, res) => {
  res.render('admin/integrations', { title: 'Integrations', s: status(), test: null, flash: req.query.flash || null, RUNBOOKS });
});
r.post('/admin/integrations/test-graph', async (req, res) => {
  const test = graphEnabled ? await testGraph() : [{ check: 'Configuration', ok: false, detail: 'Set GRAPH_* (or ENTRA_*) variables first.' }];
  audit(req.user, 'integrations.test_graph', null, test.map((t) => `${t.check}: ${t.ok ? 'ok' : t.detail}`).join('; '), req);
  res.render('admin/integrations', { title: 'Integrations', s: status(), test, flash: null, RUNBOOKS });
});
r.post('/admin/integrations/poll-mail', async (req, res) => {
  const n = graphMail ? await pollGraphOnce() : 0;
  res.redirect(`/admin/integrations?flash=${encodeURIComponent(graphMail ? `Mailbox checked: ${n} message(s) imported` : 'Graph mail is not configured')}`);
});
r.get('/admin/integrations/teams-app.zip', (req, res) => {
  audit(req.user, 'integrations.teams_package', null, null, req);
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${(res.locals.brand.name || 'nexus').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-teams-app.zip"` });
  res.send(teams.teamsPackage());
});
r.post('/admin/integrations/triage', (req, res) => {
  setSetting('triage.auto_apply', req.body.auto === 'on' ? 'on' : 'off');
  audit(req.user, 'triage.auto_apply', null, req.body.auto === 'on' ? 'on' : 'off', req);
  res.redirect('/admin/integrations?flash=AI+triage+setting+saved#ai');
});

// ------------------------------------------------------------------ automation
r.get('/admin/automation', (req, res) => {
  const stats = all('SELECT runbook, status, COUNT(*) n FROM runs GROUP BY runbook, status');
  const usedBy = all('SELECT runbook, name, id FROM catalog_items WHERE runbook IS NOT NULL');
  res.render('admin/automation', { title: 'Automation', mode: automationMode(), graphEnabled, RUNBOOKS, stats, usedBy, flash: req.query.flash || null });
});
r.post('/admin/automation', (req, res) => {
  const mode = req.body.mode === 'live' ? 'live' : 'dry-run';
  if (mode === 'live' && !graphEnabled) return res.redirect('/admin/automation?flash=Configure+Microsoft+Graph+before+switching+to+live');
  if (mode === 'live' && req.body.confirm !== 'LIVE') return res.redirect('/admin/automation?flash=Type+LIVE+to+confirm');
  setAutomationMode(mode);
  audit(req.user, 'automation.mode', null, mode, req);
  res.redirect(`/admin/automation?flash=${encodeURIComponent(`Automation is now ${mode}`)}`);
});

// ------------------------------------------------------------------ service catalog
r.get('/admin/catalog', (req, res) => {
  res.render('admin/catalog', { title: 'Service catalog', items: listItems({ includeInactive: true }), APPROVAL_RULES, flash: req.query.flash || null });
});
const catalogForm = (res, item, extra = {}) => res.render('admin/catalog-edit', {
  title: item.id ? `Edit ${item.name}` : 'New catalog item', item, spec: item.fieldsText ?? fieldSpec(item.fields), APPROVAL_RULES, FIELD_TYPES, ITEM_ICONS, RUNBOOKS,
  categories: all('SELECT id, name FROM categories ORDER BY name'), teams: all('SELECT id, name FROM teams ORDER BY name'),
  approvers: all("SELECT id, name, role FROM users WHERE active = 1 AND is_system = 0 AND role IN ('agent','admin') ORDER BY name"), error: null, ...extra,
});
r.get('/admin/catalog/new', (req, res) => catalogForm(res, { fields: [], runbook_params: {}, approval: 'none', active: 1, priority: 'Medium', icon: 'box', sort: 100 }));
r.get('/admin/catalog/:id', (req, res) => {
  const item = getItem(Number(req.params.id));
  if (!item) return res.redirect('/admin/catalog');
  catalogForm(res, item);
});
r.post(['/admin/catalog', '/admin/catalog/:id'], (req, res) => {
  const id = req.params.id ? Number(req.params.id) : null;
  try {
    const saved = saveItem(id, req.body);
    audit(req.user, id ? 'catalog.updated' : 'catalog.created', req.body.name, null, req);
    res.redirect(`/admin/catalog?flash=${encodeURIComponent(`${req.body.name} saved`)}#item-${saved}`);
  } catch (e) {
    catalogForm(res.status(400), { ...req.body, id, fields: [], fieldsText: req.body.fields, runbook_params: {}, active: req.body.active === 'on' ? 1 : 0 }, { error: e.message });
  }
});

// ------------------------------------------------------------------ scheduled reports
r.get('/admin/reports', (req, res) => {
  const rows = all('SELECT s.*, t.name team FROM report_schedules s LEFT JOIN teams t ON t.id = s.team_id ORDER BY s.name').map((s) => ({ ...s, when: describeSchedule(s) }));
  res.render('admin/reports', { title: 'Scheduled reports', rows, teams: all('SELECT id, name FROM teams ORDER BY name'), WEEKDAYS, flash: req.query.flash || null });
});
const readSchedule = (b) => {
  const name = String(b.name || '').trim().slice(0, 120);
  const recipients = String(b.recipients || '').split(/[,;\s]+/).filter((x) => /^[^@\s]+@[^@\s]+$/.test(x)).join(', ');
  if (!name || !recipients) throw new Error('A name and at least one valid recipient email are required.');
  return [name, recipients, ['daily', 'weekly', 'monthly'].includes(b.frequency) ? b.frequency : 'weekly', Math.min(6, Math.max(0, Number(b.weekday) || 0)),
    Math.min(23, Math.max(0, Number(b.hour) || 8)), [1, 7, 30, 90].includes(Number(b.range_days)) ? Number(b.range_days) : 7, b.team_id || null, b.active === 'on' ? 1 : 0];
};
r.post('/admin/reports', (req, res) => {
  try {
    run('INSERT INTO report_schedules (name, recipients, frequency, weekday, hour, range_days, team_id, active, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', ...readSchedule(req.body), req.user.id, now());
    audit(req.user, 'report.schedule_created', req.body.name, null, req);
    res.redirect('/admin/reports?flash=Report+scheduled');
  } catch (e) { res.redirect(`/admin/reports?flash=${encodeURIComponent(e.message)}`); }
});
r.post('/admin/reports/:id', async (req, res) => {
  const id = Number(req.params.id);
  const s = getSchedule(id);
  if (!s) return res.redirect('/admin/reports');
  try {
    if (req.body.delete === '1') { run('DELETE FROM report_schedules WHERE id = ?', id); audit(req.user, 'report.schedule_deleted', s.name, null, req); return res.redirect('/admin/reports?flash=Schedule+deleted'); }
    if (req.body.send === '1') { const n = await sendReport(s, req.user); return res.redirect(`/admin/reports?flash=${encodeURIComponent(`Sent to ${n} recipient(s)`)}`); }
    run('UPDATE report_schedules SET name=?, recipients=?, frequency=?, weekday=?, hour=?, range_days=?, team_id=?, active=? WHERE id=?', ...readSchedule(req.body), id);
    audit(req.user, 'report.schedule_updated', s.name, null, req);
    res.redirect('/admin/reports?flash=Schedule+saved');
  } catch (e) { res.redirect(`/admin/reports?flash=${encodeURIComponent(e.message)}`); }
});
r.get('/admin/reports/:id/preview', (req, res) => {
  const s = getSchedule(Number(req.params.id));
  if (!s) return res.redirect('/admin/reports');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:").type('html').send(renderReport(s).html);
});

// ------------------------------------------------------------------ audit log
r.get('/admin/audit', (req, res) => {
  const f = { q: String(req.query.q || ''), action: String(req.query.action || ''), from: String(req.query.from || ''), to: String(req.query.to || '') };
  const page = Math.max(1, Number(req.query.page) || 1);
  const data = listAudit({ ...f, limit: 100, offset: (page - 1) * 100 });
  res.render('admin/audit', { title: 'Audit log', ...data, f, page, pages: Math.max(1, Math.ceil(data.total / 100)) });
});
r.get('/admin/audit.csv', requireAdmin, (req, res) => {
  const f = { q: String(req.query.q || ''), action: String(req.query.action || ''), from: String(req.query.from || ''), to: String(req.query.to || '') };
  const rows = listAudit({ ...f, limit: 50000 }).rows.map((a) => ({ time: a.created_at, actor: a.actor_label || a.actor_name || '', action: a.action, target: a.target || '', detail: a.detail || '', ip: a.ip || '' }));
  audit(req.user, 'audit.exported', null, `${rows.length} rows`, req);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="audit_log.csv"' }).send(`﻿${toCsv(rows)}`);
});

export default r;
