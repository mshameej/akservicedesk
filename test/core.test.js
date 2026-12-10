import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-test-'));
process.env.DATA_DIR = dir;
process.env.ADMIN_PASSWORD = 'test-admin-pw';
const { bootstrap } = await import('../src/bootstrap.js');
bootstrap();
const { processInboundEmail, stripQuotedReply } = await import('../src/inbound.js');
const { getTicket, getConversation, updateTicket, slaState, ticketNumber, parseTicketNumber } = await import('../src/tickets.js');
const { markdown } = await import('../src/util.js');
const { toCsv } = await import('../src/reports.js');
const { all } = await import('../src/db.js');

test('inbound email creates a ticket and sends an acknowledgement', async () => {
  const r = processInboundEmail({ from: 'alice@example.com', fromName: 'Alice', subject: 'Printer jammed', text: 'Floor 2 printer is jammed', messageId: '<m1@x>' });
  assert.equal(r.action, 'created');
  const t = getTicket(r.ticketId);
  assert.equal(t.source, 'email');
  assert.equal(t.requester_email, 'alice@example.com');
  await new Promise((r) => setTimeout(r, 100)); // email is sent asynchronously
  const ack = all("SELECT * FROM email_log WHERE direction = 'out' AND ticket_id = ?", t.id);
  assert.ok(ack.some((e) => e.subject.startsWith(`[${t.number}]`)));
});

test('reply with ticket reference threads onto the ticket and strips quoted text', () => {
  const r1 = processInboundEmail({ from: 'bob@example.com', subject: 'VPN down', text: 'Cannot connect', messageId: '<m2@x>' });
  const t = getTicket(r1.ticketId);
  updateTicket(t.id, { status: 'Resolved' }, null, { notify: false });
  const r2 = processInboundEmail({ from: 'bob@example.com', subject: `Re: [${t.number}] VPN down`, text: 'Still broken\n\nOn Mon, X wrote:\n> old text', messageId: '<m3@x>' });
  assert.equal(r2.action, 'commented');
  assert.equal(r2.ticketId, t.id);
  const { comments } = getConversation(t.id);
  assert.equal(comments.at(-1).body, 'Still broken');
  assert.equal(getTicket(t.id).status, 'Open', 'requester reply reopens a resolved ticket');
});

test('someone else cannot append to a ticket by quoting its number', () => {
  const r1 = processInboundEmail({ from: 'carol@example.com', subject: 'Laptop', text: 'Broken', messageId: '<m4@x>' });
  const n = ticketNumber(r1.ticketId);
  const r2 = processInboundEmail({ from: 'mallory@example.com', subject: `Re: [${n}]`, text: 'hi', messageId: '<m5@x>' });
  assert.equal(r2.action, 'created');
  assert.notEqual(r2.ticketId, r1.ticketId);
});

test('auto-replies and duplicates are ignored (mail-loop protection)', () => {
  assert.equal(processInboundEmail({ from: 'dave@example.com', subject: 'Out of office', text: 'away', headers: { 'auto-submitted': 'auto-replied' } }).action, 'ignored');
  assert.equal(processInboundEmail({ from: 'mailer-daemon@example.com', subject: 'Undeliverable', text: 'x' }).action, 'ignored');
  assert.equal(processInboundEmail({ from: 'alice@example.com', subject: 'Printer jammed', text: 'again', messageId: '<m1@x>' }).action, 'ignored');
});

test('stripQuotedReply removes quoted history', () => {
  assert.equal(stripQuotedReply('Thanks!\n> quoted\n-----Original Message-----\nold'), 'Thanks!');
});

test('SLA state is computed from due dates', () => {
  const created = new Date(Date.now() - 2 * 3600e3).toISOString();
  const t = { status: 'Open', created_at: created, response_due: new Date(Date.now() - 3600e3).toISOString(), resolution_due: new Date(Date.now() + 22 * 3600e3).toISOString() };
  const s = slaState(t);
  assert.equal(s.response.state, 'breached');
  assert.equal(s.resolution.state, 'ok');
});

test('ticket numbers round-trip', () => {
  assert.equal(parseTicketNumber(`Re: [${ticketNumber(42)}] hello`), 42);
});

test('markdown escapes HTML and blocks javascript: links', () => {
  const html = markdown('<script>alert(1)</script> [x](javascript:alert(1)) **b**');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('href="javascript'));
  assert.ok(html.includes('<strong>b</strong>'));
});

test('CSV export neutralises spreadsheet formulas', () => {
  const csv = toCsv([{ a: '=HYPERLINK("x")', b: 'plain, text' }]);
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(csv.includes('"plain, text"'));
});
