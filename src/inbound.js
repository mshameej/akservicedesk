// Inbound email → tickets. Two ways in:
//   1. IMAP polling of a mailbox (set IMAP_HOST etc.)
//   2. HTTP webhook POST /inbound/email?token=... (for SendGrid/Mailgun/Postmark-style
//      inbound parse services, or for testing)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { config } from './config.js';
import { one, run, now } from './db.js';
import { graphEnabled, listUnreadMail, listAttachments, markRead } from './graph.js';
import {
  createTicket, addComment, parseTicketNumber, findOrCreateRequester, getTicket, PRIORITIES,
} from './tickets.js';

// Remove quoted history and signatures that mail clients add to replies.
export function stripQuotedReply(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^On .+wrote:\s*$/i.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From:\s.+/i.test(line.trim()) && out.length) break;
    if (/^_{5,}$/.test(line.trim())) break;
    if (line.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function guessPriority(subject, body) {
  const s = `${subject} ${body}`.toLowerCase();
  if (/\b(urgent|critical|outage|down for everyone|production down|p1)\b/.test(s)) return 'High';
  return 'Medium';
}

function saveAttachments(ticketId, commentId, attachments = []) {
  for (const a of attachments) {
    if (!a.content || a.contentDisposition === 'inline' && /^image\//.test(a.contentType || '') && (a.size || 0) < 5000) continue;
    const stored = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(path.join(config.dataDir, 'uploads', stored), a.content);
    run(`INSERT INTO attachments (ticket_id, comment_id, filename, stored_name, mime, size, created_at)
         VALUES (?,?,?,?,?,?,?)`, ticketId, commentId, a.filename || 'attachment', stored, a.contentType || null,
      a.size || a.content.length, now());
  }
}

/**
 * Process one inbound message. Returns { action: 'created'|'commented'|'ignored', ticketId }.
 * msg: { from, fromName, subject, text, messageId, headers (Map|obj), attachments }
 */
export function processInboundEmail(msg) {
  const from = String(msg.from || '').trim().toLowerCase();
  const subject = String(msg.subject || '').trim();
  const headerGet = (k) => (msg.headers?.get ? msg.headers.get(k) : msg.headers?.[k]);
  const autoSubmitted = String(headerGet('auto-submitted') || '').toLowerCase();

  const logIn = (status, ticketId = null, error = null) => run(
    `INSERT INTO email_log (direction, from_addr, to_addr, subject, ticket_id, status, error, body, created_at)
     VALUES ('in',?,?,?,?,?,?,?,?)`, from, config.graph.mailbox || config.imap.user || null, subject, ticketId, status, error,
    String(msg.text || '').slice(0, 5000), now());

  if (!from || !from.includes('@')) { logIn('ignored', null, 'No sender'); return { action: 'ignored' }; }
  // Mail-loop protection: never answer auto-replies, bounces, or our own notifications.
  if ((autoSubmitted && autoSubmitted !== 'no') || /mailer-daemon|postmaster|no-?reply/i.test(from)
      || (config.smtp.from && config.smtp.from.toLowerCase().includes(from))
      || (config.graph.mailbox && config.graph.mailbox.toLowerCase() === from)) {
    logIn('ignored', null, 'Auto-generated message');
    return { action: 'ignored' };
  }
  if (msg.messageId && one('SELECT id FROM tickets WHERE email_message_id = ?', msg.messageId)) {
    return { action: 'ignored' }; // already imported
  }

  const requester = findOrCreateRequester(from, msg.fromName);
  if (!requester.active) { logIn('ignored', null, 'Sender account disabled'); return { action: 'ignored' }; }

  const existingId = parseTicketNumber(subject);
  const existing = existingId ? getTicket(existingId) : null;
  const body = stripQuotedReply(msg.text) || '(empty message)';

  if (existing) {
    const isParticipant = existing.requester_id === requester.id || requester.role !== 'requester';
    if (isParticipant) {
      const commentId = addComment({ ticketId: existing.id, authorId: requester.id, body, source: 'email' });
      saveAttachments(existing.id, commentId, msg.attachments);
      logIn('processed', existing.id);
      return { action: 'commented', ticketId: existing.id };
    }
  }

  const cleanSubject = subject.replace(/^((re|fw|fwd|aw)\s*:\s*)+/i, '') || '(no subject)';
  const t = createTicket({
    subject: cleanSubject, description: body, requesterId: requester.id, source: 'email',
    priority: PRIORITIES.includes(msg.priority) ? msg.priority : guessPriority(cleanSubject, body),
    emailMessageId: msg.messageId || null,
  });
  saveAttachments(t.id, null, msg.attachments);
  logIn('processed', t.id);
  return { action: 'created', ticketId: t.id };
}

let polling = false;
async function pollOnce() {
  if (polling) return;
  polling = true;
  const client = new ImapFlow({
    host: config.imap.host, port: config.imap.port, secure: config.imap.secure,
    auth: { user: config.imap.user, pass: config.imap.pass }, logger: false,
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock(config.imap.mailbox);
    try {
      const uids = await client.search({ seen: false }, { uid: true });
      for (const uid of uids || []) {
        const { content } = await client.download(String(uid), undefined, { uid: true });
        const parsed = await simpleParser(content);
        try {
          processInboundEmail({
            from: parsed.from?.value?.[0]?.address, fromName: parsed.from?.value?.[0]?.name,
            subject: parsed.subject, text: parsed.text || (parsed.html ? parsed.html.replace(/<[^>]+>/g, ' ') : ''),
            messageId: parsed.messageId, headers: parsed.headers, attachments: parsed.attachments,
          });
        } catch (e) {
          console.error('[imap] failed to process message', uid, e.message);
        }
        await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e) {
    console.error('[imap] poll error:', e.message);
  } finally {
    polling = false;
  }
}

export function startImapPolling() {
  if (!config.imap.host) return false;
  pollOnce();
  setInterval(pollOnce, config.imap.pollSeconds * 1000).unref();
  return true;
}

// ------------------------------------------------- Exchange Online via Microsoft Graph
let graphPolling = false;
export async function pollGraphOnce() {
  if (graphPolling) return 0;
  graphPolling = true;
  const mailbox = config.graph.mailbox;
  let n = 0;
  try {
    for (const m of await listUnreadMail(mailbox)) {
      try {
        const headers = Object.fromEntries((m.internetMessageHeaders || []).map((h) => [h.name.toLowerCase(), h.value]));
        const attachments = m.hasAttachments ? (await listAttachments(mailbox, m.id))
          .filter((a) => a['@odata.type'] === '#microsoft.graph.fileAttachment' && a.contentBytes)
          .map((a) => ({ filename: a.name, contentType: a.contentType, size: a.size, contentDisposition: a.isInline ? 'inline' : 'attachment', content: Buffer.from(a.contentBytes, 'base64') })) : [];
        processInboundEmail({
          from: m.from?.emailAddress?.address, fromName: m.from?.emailAddress?.name, subject: m.subject,
          text: m.body?.contentType === 'html' ? m.body.content.replace(/<[^>]+>/g, ' ') : m.body?.content,
          messageId: m.internetMessageId, headers, attachments,
        });
        n++;
      } catch (e) {
        console.error('[graph-mail] failed to process message', m.id, e.message);
      }
      // Mark read even when processing failed, so one bad message cannot block the queue.
      await markRead(mailbox, m.id).catch((e) => console.error('[graph-mail] mark read failed:', e.message));
    }
  } catch (e) {
    console.error('[graph-mail] poll error:', e.message);
  } finally {
    graphPolling = false;
  }
  return n;
}

export function startGraphMailPolling() {
  if (config.mailTransport !== 'graph' || !graphEnabled || !config.graph.mailbox) return false;
  pollGraphOnce();
  setInterval(pollGraphOnce, config.graph.mailPollSeconds * 1000).unref();
  return true;
}
