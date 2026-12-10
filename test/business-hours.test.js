import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-bh-'));
process.env.DEFAULT_TIMEZONE = 'Asia/Riyadh';
process.env.ADMIN_PASSWORD = 'test-admin-pw';
const { bootstrap } = await import('../src/bootstrap.js');
bootstrap();
const { addBusinessMinutes, isOpen, routeTeam, describeSchedule, loadSchedule } = await import('../src/businessHours.js');
const { createTicket, updateTicket, findOrCreateRequester } = await import('../src/tickets.js');
const { run, one } = await import('../src/db.js');

const riyadh = { timezone: 'Asia/Riyadh', days: new Set([0, 1, 2, 3, 4]), startMin: 8 * 60, endMin: 17 * 60, holidays: new Set() };

test('default calendar is Sunday–Thursday 08:00–17:00 in the configured time zone', () => {
  const s = loadSchedule(one('SELECT id FROM schedules ORDER BY id LIMIT 1').id);
  assert.equal(describeSchedule(s), 'Sun–Thu, 08:00–17:00 (Asia/Riyadh)');
});

test('deadline rolls over the Friday–Saturday weekend', () => {
  // Thu 10 Dec 2026 16:00 Riyadh (13:00Z) + 4 working hours = 1 h Thu + 3 h Sun → Sun 13 Dec 11:00 Riyadh (08:00Z)
  assert.equal(addBusinessMinutes('2026-12-10T13:00:00.000Z', 240, riyadh), '2026-12-13T08:00:00.000Z');
});

test('ticket raised out of hours starts counting at the next opening', () => {
  // Fri 11 Dec 22:00 Riyadh + 30 min → Sun 13 Dec 08:30 Riyadh (05:30Z)
  assert.equal(addBusinessMinutes('2026-12-11T19:00:00.000Z', 30, riyadh), '2026-12-13T05:30:00.000Z');
  // Sun 06:00 Riyadh, before opening + 60 min → 09:00 Riyadh
  assert.equal(addBusinessMinutes('2026-12-13T03:00:00.000Z', 60, riyadh), '2026-12-13T06:00:00.000Z');
});

test('public holidays are skipped', () => {
  const withHoliday = { ...riyadh, holidays: new Set(['2026-12-13']) };
  // Thu 16:00 + 4 h → 1 h Thu, Sun is a holiday, 3 h Mon → Mon 14 Dec 11:00 Riyadh
  assert.equal(addBusinessMinutes('2026-12-10T13:00:00.000Z', 240, withHoliday), '2026-12-14T08:00:00.000Z');
});

test('daylight-saving changes are handled', () => {
  const london = { timezone: 'Europe/London', days: new Set([1, 2, 3, 4, 5]), startMin: 9 * 60, endMin: 17 * 60, holidays: new Set() };
  // Fri 27 Mar 2026 16:00 GMT + 2 h → Mon 30 Mar 10:00 BST (09:00Z), clocks went forward on 29 Mar
  assert.equal(addBusinessMinutes('2026-03-27T16:00:00.000Z', 120, london), '2026-03-30T09:00:00.000Z');
});

test('isOpen reflects working hours', () => {
  assert.equal(isOpen(riyadh, Date.parse('2026-12-10T06:00:00Z')), true); // Thu 09:00
  assert.equal(isOpen(riyadh, Date.parse('2026-12-11T06:00:00Z')), false); // Fri
  assert.equal(isOpen(riyadh, Date.parse('2026-12-10T15:00:00Z')), false); // Thu 18:00
});

test('regional team gets tickets from its locations and uses its own hours', () => {
  const sched = Number(run("INSERT INTO schedules (name, timezone, work_days, start_time, end_time) VALUES ('Regional', 'Asia/Riyadh', '0,1,2,3,4,6', '07:00', '16:00')").lastInsertRowid);
  const team = Number(run("INSERT INTO teams (name, schedule_id, locations) VALUES ('Regional IT', ?, 'Branch Office, Warehouse')", sched).lastInsertRowid);
  const agent = Number(run("INSERT INTO users (name, email, role, team_id, created_at) VALUES ('Reg Agent', 'reg@example.com', 'agent', ?, ?)", team, new Date().toISOString()).lastInsertRowid);
  const hq = one('SELECT id FROM teams WHERE is_default = 1').id;

  assert.equal(routeTeam('warehouse', null), team, 'location match is case-insensitive');
  assert.equal(routeTeam('Head Office', null), hq);
  const cat = one('SELECT id FROM categories LIMIT 1').id;
  run('UPDATE categories SET team_id = ? WHERE id = ?', team, cat);
  assert.equal(routeTeam(null, cat), team, 'falls back to the category team');
  run('UPDATE categories SET team_id = NULL WHERE id = ?', cat);

  const u = findOrCreateRequester('branch.user@example.com', 'Branch User');
  run("UPDATE users SET location = 'Branch Office' WHERE id = ?", u.id);
  // Saturday 12 Dec 2026 15:00 Riyadh: regional team works Saturdays, head office does not.
  const t = createTicket({ subject: 'x', description: 'y', requesterId: u.id, priority: 'High', createdAt: '2026-12-12T12:00:00.000Z' }, { notify: false });
  assert.equal(t.team_id, team);
  assert.equal(t.assignee_id, agent);
  // High = 60 min response: Sat 15:00–16:00 → due Sat 16:00 Riyadh (13:00Z)
  assert.equal(t.response_due, '2026-12-12T13:00:00.000Z');

  // Moving it to head office recalculates on head-office hours (next opening Sun 08:00 → 09:00).
  const moved = updateTicket(t.id, { team_id: hq }, null, { notify: false });
  assert.equal(moved.response_due, '2026-12-13T06:00:00.000Z');
  assert.notEqual(moved.assignee_id, agent, 'reassigned to someone in the new team');
});
