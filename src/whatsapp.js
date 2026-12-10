// WhatsApp channel through the WhatsApp Business Platform (Cloud API).
//  - GET  /api/whatsapp/webhook : Meta's subscription check (hub.verify_token).
//  - POST /api/whatsapp/webhook : messages, signed with the app secret (X-Hub-Signature-256).
// The sender's number must match the mobile number on a staff profile (synced from Entra ID at
// sign-in) before the assistant does anything. No passwords, codes or attachments go over WhatsApp.
import crypto from 'node:crypto';
import { config } from './config.js';
import { all, one, run, now } from './db.js';
import { chat, toExternalText } from './chatbot.js';
import { audit } from './audit.js';
import { brand } from './branding.js';

const w = config.whatsapp;
export const whatsappEnabled = !!(w.token && w.phoneNumberId && w.appSecret && w.verifyToken);

export const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^00/, '');

export function verifySignature(rawBody, header, secret = w.appSecret) {
  const m = String(header || '').match(/^sha256=([0-9a-f]{64})$/i);
  if (!m || !rawBody || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const got = Buffer.from(m[1], 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

export function verifySubscription(query) {
  if (query['hub.mode'] === 'subscribe' && w.verifyToken && query['hub.verify_token'] === w.verifyToken) return String(query['hub.challenge'] || '');
  return null;
}

/** Finds the staff profile whose phone number (any format) equals the WhatsApp number. */
export function userByPhone(waId) {
  const target = digits(waId);
  if (target.length < 8) return null;
  const candidates = all("SELECT * FROM users WHERE active = 1 AND phone IS NOT NULL AND phone != ''");
  const matches = candidates.filter((u) => digits(u.phone) === target);
  return matches.length === 1 ? matches[0] : null; // ambiguous numbers are never trusted
}

async function api(path, body) {
  const res = await fetch(`${w.apiUrl}/${w.phoneNumberId}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${data?.error?.message || 'error'}`);
  return data;
}

export const sendText = (to, text) => api('/messages', { recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: String(text).slice(0, 4000) } });
const markRead = (messageId) => api('/messages', { status: 'read', message_id: messageId }).catch(() => {});

const seen = new Map(); // Meta retries deliveries; ignore message ids already handled
function firstTime(id) {
  const cutoff = Date.now() - 3600_000;
  for (const [k, at] of seen) if (at < cutoff) seen.delete(k);
  if (seen.has(id)) return false;
  seen.set(id, Date.now());
  return true;
}

export async function handleWebhook(body) {
  const out = [];
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (v.metadata?.phone_number_id && v.metadata.phone_number_id !== w.phoneNumberId) continue;
      for (const m of v.messages || []) {
        if (!m.id || !firstTime(m.id)) continue;
        out.push(handleMessage(m, v.contacts?.find((c) => c.wa_id === m.from)));
      }
    }
  }
  await Promise.all(out);
}

async function handleMessage(m, contact) {
  const from = digits(m.from);
  markRead(m.id);
  const user = userByPhone(from);
  if (!user) {
    audit(`whatsapp:+${from}`, 'whatsapp.unknown_sender', `+${from}`, contact?.profile?.name || null);
    await sendText(from, `Hello! This number isn't linked to a staff profile at ${brand().company}, so I can't open requests from it. Please ask IT to add your mobile number to your Microsoft 365 profile, or contact us through Teams or ${config.baseUrl}.`);
    return;
  }
  run(`INSERT INTO channel_links (channel, external_id, user_id, last_inbound_at, created_at) VALUES ('whatsapp', ?, ?, ?, ?)
       ON CONFLICT(channel, external_id) DO UPDATE SET user_id = excluded.user_id, last_inbound_at = excluded.last_inbound_at`, from, user.id, now(), now());

  let text = '';
  if (m.type === 'text') text = m.text?.body || '';
  else if (m.type === 'interactive') text = m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
  else if (m.type === 'button') text = m.button?.text || '';
  else {
    await sendText(from, `Sorry, I can only read text messages here. For screenshots or files, please use ${config.baseUrl}/portal or Teams.`);
    return;
  }
  if (!text.trim()) return;
  const result = await chat(user, text, { channel: 'whatsapp' });
  await sendText(from, toExternalText(result.reply, 'whatsapp'));
}

/**
 * Proactive update. Inside the 24-hour customer-service window a free-form message is allowed;
 * after it, only an approved template (WHATSAPP_UPDATE_TEMPLATE with one body parameter).
 */
export async function sendToUser(userId, text) {
  if (!whatsappEnabled) return false;
  const link = one("SELECT external_id, last_inbound_at FROM channel_links WHERE channel = 'whatsapp' AND user_id = ? ORDER BY last_inbound_at DESC LIMIT 1", userId);
  if (!link) return false;
  const inWindow = link.last_inbound_at && Date.now() - new Date(link.last_inbound_at).getTime() < 23.5 * 3600 * 1000;
  if (inWindow) { await sendText(link.external_id, text); return true; }
  if (!w.updateTemplate) return false;
  await api('/messages', {
    to: link.external_id, type: 'template',
    template: { name: w.updateTemplate, language: { code: w.templateLanguage }, components: [{ type: 'body', parameters: [{ type: 'text', text: String(text).replace(/\s+/g, ' ').slice(0, 900) }] }] },
  });
  return true;
}

export async function receive(req, res) {
  if (!whatsappEnabled) return res.status(503).json({ error: 'WhatsApp is not configured' });
  if (!verifySignature(req.rawBody, req.headers['x-hub-signature-256'])) {
    audit('whatsapp', 'whatsapp.bad_signature', null, null, req);
    return res.status(401).json({ error: 'Bad signature' });
  }
  res.status(200).end(); // Meta expects a fast 200; process afterwards
  handleWebhook(req.body).catch((e) => console.error('[whatsapp]', e.message));
}
