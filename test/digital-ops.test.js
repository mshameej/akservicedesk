import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ops-'));
process.env.DATA_DIR = dir;
process.env.ADMIN_PASSWORD = 'test-admin-pw';
process.env.TEAMS_BOT_APP_ID = '00000000-0000-0000-0000-00000000b07';
delete process.env.ANTHROPIC_API_KEY;
const { bootstrap } = await import('../src/bootstrap.js');
bootstrap();
const { one, all, run, now } = await import('../src/db.js');
const { createTicket, getTicket, findOrCreateRequester } = await import('../src/tickets.js');
const { seedCatalog, listItems, readAnswers, submitRequest, parseFieldSpec, fieldSpec, formRows } = await import('../src/catalog.js');
const { decide, chainFor, pendingFor } = await import('../src/approvals.js');
const { execute, startRun, revealSecret, pickFromMap, systemUser } = await import('../src/runbooks.js');
const { ruleTriage, triageTicket, similarity } = await import('../src/triage.js');
const { verifySignature, userByPhone, digits } = await import('../src/whatsapp.js');
const { verifyConnectorToken, teamsPackage } = await import('../src/teams.js');
const { normaliseAlert, ingestAlert, saveChange, submitChange, getChange, syncIntune, listAssets } = await import('../src/itsm.js');
const { png, zip } = await import('../src/pack.js');
const { isDue } = await import('../src/reportJobs.js');
const { displayTimezone, zonedParts } = await import('../src/businessHours.js');
const { digitalKpis } = await import('../src/reports.js');
const { mapRequest, importRecords, parseCsv, csvRowToRequest, sdpTime } = await import('../src/migrate.js');
const { wire } = await import('../src/wire.js');

wire();
seedCatalog();
systemUser();
const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const addUser = (name, email, role = 'requester', extra = {}) => Number(run(
  'INSERT INTO users (name, email, role, manager_id, phone, cab_member, created_at) VALUES (?,?,?,?,?,?,?)',
  name, email, role, extra.manager_id || null, extra.phone || null, extra.cab ? 1 : 0, now()).lastInsertRowid);
const user = (id) => one('SELECT * FROM users WHERE id = ?', id);

const manager = addUser('Mia Manager', 'mia@example.com', 'agent', { cab: true });
const employee = addUser('Eli Employee', 'eli@example.com', 'requester', { manager_id: manager, phone: '+966 50 123 4567' });
const admin2 = addUser('Second Admin', 'admin2@example.com', 'admin', { cab: true });
const admin1 = one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").id;

test('field spec round-trips and validates answers', () => {
  const fields = parseFieldSpec('Application | select | required | Visio, Power BI\nReason | textarea | required\nStart | date');
  assert.equal(fields.length, 3);
  assert.deepEqual(fields[0].options, ['Visio', 'Power BI']);
  assert.equal(parseFieldSpec(fieldSpec(fields)).map((f) => f.key).join(), fields.map((f) => f.key).join());
  const item = { fields };
  assert.equal(readAnswers(item, { f_application: 'Excel', f_reason: '' }).errors.length, 2);
  const ok = readAnswers(item, { f_application: 'Visio', f_reason: 'Diagrams', f_start: '2027-01-05' });
  assert.deepEqual(ok.errors, []);
});

test('catalog request with manager approval runs its runbook (dry-run) once approved', async () => {
  const item = listItems().find((i) => i.name === 'Install software');
  const { answers } = readAnswers(item, Object.fromEntries(item.fields.map((f) => [`f_${f.key}`, f.options[0] || 'Needed for work'])));
  const t = submitRequest(item, user(employee), answers);
  assert.equal(getTicket(t.id).status, 'Pending');
  const chain = chainFor('ticket', t.id);
  assert.equal(chain.length, 1);
  assert.equal(chain[0].approver_id, manager);
  assert.equal(pendingFor(manager).length, 1);
  assert.equal(decide(chain[0].id, 'approved', user(employee)).ok, false, 'only the approver may decide');
  assert.ok(decide(chain[0].id, 'approved', user(manager), 'ok').ok);
  await wait(300);
  const r = one('SELECT * FROM runs WHERE ticket_id = ?', t.id);
  assert.equal(r.status, 'simulated');
  assert.equal(r.mode, 'dry-run');
  assert.ok(Object.keys(formRows(getTicket(t.id))).some((k) => /application|software/i.test(k)));
});

test('a rejection closes the request and runs nothing', async () => {
  const item = listItems().find((i) => i.name === 'Microsoft 365 licence');
  const { answers } = readAnswers(item, Object.fromEntries(item.fields.map((f) => [`f_${f.key}`, f.options[0] || 'x'])));
  const t = submitRequest(item, user(employee), answers);
  const a = chainFor('ticket', t.id)[0];
  assert.ok(decide(a.id, 'rejected', user(manager), 'No budget').ok);
  await wait(200);
  assert.equal(getTicket(t.id).status, 'Closed');
  assert.equal(one('SELECT COUNT(*) n FROM runs WHERE ticket_id = ?', t.id).n, 0);
});

test('password reset: one-time secret revealed only once and only by the requester', async () => {
  const item = listItems().find((i) => i.runbook === 'password_reset');
  const t = submitRequest(item, user(employee), { [item.fields[0].key]: 'Yes' });
  await wait(300);
  const r = one('SELECT * FROM runs WHERE ticket_id = ?', t.id);
  assert.ok(r.secret);
  assert.equal(revealSecret(r.id, user(manager)), null);
  assert.match(revealSecret(r.id, user(employee)), /dry-run/);
  assert.equal(revealSecret(r.id, user(employee)), null);
});

test('privileged runbook started by an admin waits for a different admin', async () => {
  const t = createTicket({ subject: 'Lost phone', description: 'Need MFA reset', requesterId: employee, source: 'agent' }, { notify: false });
  const r = startRun({ runbookId: 'mfa_reset', ticketId: t.id, requestedBy: admin1, requireApproval: true });
  assert.equal(r.status, 'awaiting_approval');
  const a = chainFor('run', r.id);
  assert.ok(a.every((x) => x.approver_id !== admin1));
  assert.ok(decide(a.find((x) => x.approver_id === admin2).id, 'approved', user(admin2)).ok);
  await wait(300);
  assert.equal(one('SELECT status FROM runs WHERE id = ?', r.id).status, 'simulated');
});

test('pickFromMap matches answers case-insensitively', () => {
  assert.equal(pickFromMap('Finance=g1; HR share=g2', { a: 'hr SHARE' }), 'g2');
  assert.equal(pickFromMap('Finance=g1', { a: 'Sales' }), null);
});

test('rule triage classifies, scores and flags duplicates', async () => {
  const r = ruleTriage({ subject: 'VPN down for everyone', description: 'Nobody in the office can connect to VPN, urgent' });
  assert.ok(['Critical', 'High'].includes(r.priority));
  assert.ok(similarity('outlook keeps crashing on start', 'outlook crashing on start every time') > 0.3);
  const a = createTicket({ subject: 'Outlook keeps crashing on start', description: 'Outlook crashes', requesterId: employee, source: 'portal', silent: true }, { notify: false });
  const b = createTicket({ subject: 'Outlook keeps crashing on start', description: 'Outlook crashes again', requesterId: employee, source: 'portal', silent: true }, { notify: false });
  const res = await triageTicket(b.id);
  assert.equal(res.engine, 'rules');
  assert.equal(res.duplicate_of, a.id);
  assert.ok(getTicket(b.id).triage);
});

test('WhatsApp signatures and phone matching', () => {
  const body = Buffer.from('{"entry":[]}');
  const sig = `sha256=${crypto.createHmac('sha256', 's3cret').update(body).digest('hex')}`;
  assert.ok(verifySignature(body, sig, 's3cret'));
  assert.ok(!verifySignature(body, sig, 'other'));
  assert.ok(!verifySignature(Buffer.from('{"entry":[1]}'), sig, 's3cret'));
  assert.equal(digits('+966 (50) 123-4567'), '966501234567');
  assert.equal(userByPhone('966501234567')?.id, employee);
  addUser('Twin', 'twin@example.com', 'requester', { phone: '00966501234567' });
  assert.equal(userByPhone('966501234567'), null, 'ambiguous numbers are not trusted');
});

test('Teams connector token verification', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' };
  const sign = (claims, key = privateKey) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `Bearer ${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
  };
  const exp = Math.floor(Date.now() / 1000) + 600;
  const good = { iss: 'https://api.botframework.com', aud: process.env.TEAMS_BOT_APP_ID, exp, serviceurl: 'https://smba.trafficmanager.net/emea/' };
  const activity = { serviceUrl: 'https://smba.trafficmanager.net/emea/' };
  assert.ok(await verifyConnectorToken(sign(good), activity, { keys: [jwk] }));
  await assert.rejects(verifyConnectorToken(sign({ ...good, aud: 'other' }), activity, { keys: [jwk] }), /another bot/);
  await assert.rejects(verifyConnectorToken(sign({ ...good, exp: 1 }), activity, { keys: [jwk] }), /expired/);
  await assert.rejects(verifyConnectorToken(sign(good), { serviceUrl: 'https://evil.example/' }, { keys: [jwk] }), /Service URL/);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verifyConnectorToken(sign(good, other), activity, { keys: [jwk] }), /signature/);
});

test('Teams app package is a zip with manifest and icons', () => {
  const buf = teamsPackage();
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  const s = buf.toString('latin1');
  for (const f of ['manifest.json', 'color.png', 'outline.png']) assert.ok(s.includes(f));
});

test('png and zip writers produce valid data', () => {
  const p = png(4, 4, () => [255, 0, 0, 255]);
  assert.equal(p.subarray(1, 4).toString(), 'PNG');
  const z = zip([{ name: 'a.txt', data: Buffer.from('hello') }]);
  assert.equal(z.readUInt32LE(0), 0x04034b50);
  assert.equal(z.readUInt32LE(14), zlib.crc32(Buffer.from('hello')));
});

test('monitoring alerts open, repeat and clear one incident', () => {
  const body = (cond) => ({ data: { essentials: { alertRule: 'SQL CPU high', severity: 'Sev1', monitorCondition: cond, alertTargetIDs: ['/sql1'] } } });
  const n = normaliseAlert(body('Fired'));
  assert.equal(n.severity, 'High');
  const first = ingestAlert(body('Fired'));
  assert.equal(first.action, 'created');
  assert.equal(getTicket(first.ticketId).source, 'monitor');
  assert.equal(ingestAlert(body('Fired')).action, 'updated');
  assert.equal(ingestAlert(body('Resolved')).action, 'resolved');
  const crit = ingestAlert({ title: 'Core switch down', severity: 'critical', id: 'sw1' });
  assert.equal(getTicket(crit.ticketId).major_incident, 1);
});

test('changes: high-risk normal change needs every CAB member', async () => {
  const actor = user(admin1);
  const id = saveChange(null, { title: 'Firewall upgrade', change_type: 'Normal', risk: 'High', implementation_plan: 'x', backout_plan: 'y' }, actor);
  assert.equal(submitChange(id, actor), 'submitted');
  const chain = chainFor('change', id);
  assert.ok(chain.length >= 2 && chain.every((a) => a.rule === 'all'));
  decide(chain[0].id, 'approved', user(chain[0].approver_id));
  await wait();
  assert.equal(getChange(id).status, 'Awaiting CAB');
  for (const a of chain.slice(1)) decide(a.id, 'approved', user(a.approver_id));
  await wait();
  assert.equal(getChange(id).status, 'Approved');
  const std = saveChange(null, { title: 'Add printer', change_type: 'Standard', risk: 'Low' }, actor);
  assert.equal(submitChange(std, actor), 'approved');
});

test('Intune sync upserts devices and links owners', async () => {
  const dev = { id: 'dev-1', deviceName: 'LT-ELI', userPrincipalName: 'eli@example.com', operatingSystem: 'Windows', osVersion: '11', complianceState: 'compliant', serialNumber: 'S1', model: 'X1', manufacturer: 'Lenovo', lastSyncDateTime: new Date().toISOString() };
  const a = await syncIntune(null, [dev]);
  assert.equal(a.created, 1);
  const b = await syncIntune(null, [{ ...dev, complianceState: 'noncompliant' }]);
  assert.equal(b.updated, 1);
  const rows = listAssets({ userId: employee });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].compliance, 'noncompliant');
});

test('scheduled reports are due once at the configured local hour', () => {
  const at = Date.now();
  const p = zonedParts(at, displayTimezone());
  const s = { active: 1, frequency: 'weekly', weekday: p.wd, hour: p.h, last_sent: null };
  assert.ok(isDue(s, at));
  assert.ok(!isDue({ ...s, hour: (p.h + 1) % 24 }, at));
  assert.ok(!isDue({ ...s, weekday: (p.wd + 1) % 7 }, at));
  assert.ok(!isDue({ ...s, last_sent: new Date(at - 600_000).toISOString() }, at));
});

test('digital KPIs compute', () => {
  const k = digitalKpis({ days: 30 });
  assert.ok('selfResolution' in k.values && 'automatedFulfilment' in k.values);
  assert.ok(k.detail.runs.total >= 2);
});

test('ServiceDesk Plus import maps, dates and is idempotent', () => {
  assert.equal(sdpTime('10/03/2025 02:40 PM'), '2025-03-10T14:40:00.000Z');
  assert.equal(sdpTime('10/03/2025 02:40 PM', 'mdy'), '2025-10-03T14:40:00.000Z');
  assert.equal(sdpTime({ value: '1700000000000' }), new Date(1700000000000).toISOString());
  const api = mapRequest({ id: 77, subject: 'Laptop slow', description: '<p>Very <b>slow</b></p>', requester: { name: 'Eli', email_id: 'eli@example.com' },
    status: { name: 'Closed' }, priority: { name: 'High' }, created_time: { value: '1700000000000' }, resolved_time: { value: '1700003600000' },
    notes: [{ description: 'Checked disk', created_time: { value: '1700001000000' } }] });
  assert.equal(api.description, 'Very slow');
  const rows = parseCsv('Request ID,Subject,Requester Email,Request Status,Priority\n78,"Printer, 2nd floor",eli@example.com,On Hold,Urgent\n');
  const csv = mapRequest(csvRowToRequest(rows[0]));
  assert.equal(csv.subject, 'Printer, 2nd floor');
  assert.equal(csv.status, 'Pending');
  assert.equal(csv.priority, 'Critical');
  assert.deepEqual(importRecords([api, csv], { dryRun: true }), { imported: 2, skipped: 0, failed: 0, errors: [] });
  assert.equal(importRecords([api, csv]).imported, 2);
  assert.equal(importRecords([api, csv]).skipped, 2);
  const t = one("SELECT * FROM tickets WHERE external_ref = 'SDP-77'");
  assert.equal(t.source, 'import');
  assert.equal(t.status, 'Closed');
  assert.equal(all('SELECT * FROM comments WHERE ticket_id = ?', t.id).length, 1);
  assert.equal(all("SELECT * FROM email_log WHERE ticket_id = ?", t.id).length, 0, 'imports send no email');
});
