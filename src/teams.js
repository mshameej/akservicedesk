// Microsoft Teams channel: a bot registered in Azure Bot Service (single-tenant).
//  - POST /api/teams/messages receives activities from the Bot Connector (JWT-verified).
//  - Employees chat with the same virtual agent as on the web; ticket updates and approval
//    requests arrive as proactive messages with adaptive cards.
//  - Agents' channel alerts go to a Teams Workflows webhook (TEAMS_ALERT_WEBHOOK_URL).
import crypto from 'node:crypto';
import { config } from './config.js';
import { one, run, now, getSetting, setSetting } from './db.js';
import { graphEnabled, getUser } from './graph.js';
import { findOrCreateRequester } from './tickets.js';
import { chat, toExternalText } from './chatbot.js';
import { decideByToken } from './approvals.js';
import { audit } from './audit.js';
import { brand } from './branding.js';
import { colorIcon, outlineIcon, zip } from './pack.js';

const t = config.teams;
export const teamsEnabled = !!(t.appId && t.appPassword);

// ------------------------------------------------------------ inbound authentication
const OPENID = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const ISSUER = 'https://api.botframework.com';
let jwks = { keys: [], at: 0 };

async function signingKeys(force = false) {
  if (!force && jwks.keys.length && Date.now() - jwks.at < 24 * 3600 * 1000) return jwks.keys;
  const meta = await (await fetch(OPENID)).json();
  const set = await (await fetch(meta.jwks_uri)).json();
  jwks = { keys: set.keys || [], at: Date.now() };
  return jwks.keys;
}

/** Verifies the Bot Connector's bearer token. Throws on any failure. */
export async function verifyConnectorToken(authHeader, activity, { keys: testKeys } = {}) {
  const m = String(authHeader || '').match(/^Bearer\s+(.+)$/i);
  if (!m) throw new Error('Missing bearer token');
  const [h, p, s] = m[1].split('.');
  if (!s) throw new Error('Malformed token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');
  let keys = testKeys || await signingKeys();
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk && !testKeys) { keys = await signingKeys(true); jwk = keys.find((k) => k.kid === header.kid); }
  if (!jwk) throw new Error('Unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('Bad token signature');
  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.iss !== ISSUER) throw new Error('Unexpected issuer');
  if (claims.aud !== t.appId) throw new Error('Token is for another bot');
  if (!claims.exp || claims.exp < nowSec - 300) throw new Error('Token expired');
  if (claims.nbf && claims.nbf > nowSec + 300) throw new Error('Token not yet valid');
  if (claims.serviceurl && activity?.serviceUrl && claims.serviceurl !== activity.serviceUrl) throw new Error('Service URL mismatch');
  return claims;
}

// ------------------------------------------------------------ outbound (Bot Connector)
let botToken = { value: null, expires: 0 };
async function connectorToken() {
  if (botToken.value && Date.now() < botToken.expires - 60_000) return botToken.value;
  const res = await fetch(`${config.graph.authority}/${encodeURIComponent(t.tenantId || 'botframework.com')}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: t.appId, client_secret: t.appPassword, scope: 'https://api.botframework.com/.default' }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Bot token request failed: ${body.error_description || res.status}`);
  botToken = { value: body.access_token, expires: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  return botToken.value;
}

// Only Microsoft's Bot Connector hosts may receive our bot token.
const trustedServiceUrl = (u) => {
  try {
    const { protocol, hostname } = new URL(u);
    return protocol === 'https:' && /(^|\.)(botframework\.com|teams\.microsoft\.com|trafficmanager\.net|botframework\.azure\.us|teams\.microsoft\.us)$/.test(hostname);
  } catch { return false; }
};

async function sendActivity(serviceUrl, conversationId, activity) {
  if (!trustedServiceUrl(serviceUrl)) throw new Error(`Untrusted Teams service URL ${serviceUrl}`);
  const url = `${serviceUrl.replace(/\/?$/, '/')}v3/conversations/${encodeURIComponent(conversationId)}/activities`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await connectorToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'message', ...activity }),
  });
  if (!res.ok) throw new Error(`Teams send failed: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
  return res.json().catch(() => ({}));
}

const cardAttachment = (content) => ({ contentType: 'application/vnd.microsoft.card.adaptive', content });

// ------------------------------------------------------------ adaptive cards
const baseCard = (body, actions = []) => ({
  type: 'AdaptiveCard', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', version: '1.5', body, actions,
});

export function ticketCard(ticket, heading, text) {
  return baseCard([
    { type: 'TextBlock', text: heading, weight: 'Bolder', size: 'Medium', wrap: true },
    ...(text ? [{ type: 'TextBlock', text: String(text).slice(0, 1500), wrap: true }] : []),
    { type: 'FactSet', facts: [
      { title: 'Reference', value: ticket.number }, { title: 'Subject', value: ticket.subject },
      { title: 'Status', value: ticket.status }, { title: 'Priority', value: ticket.priority },
    ] },
  ], [{ type: 'Action.OpenUrl', title: 'Open request', url: `${config.baseUrl}/portal/tickets/${ticket.id}` }]);
}

export function approvalCard({ token, heading, facts, details, url }) {
  return baseCard([
    { type: 'TextBlock', text: heading, weight: 'Bolder', size: 'Medium', wrap: true },
    { type: 'FactSet', facts: facts.map(([title, value]) => ({ title, value: String(value ?? '—') })) },
    ...(details ? [{ type: 'TextBlock', text: String(details).slice(0, 1500), wrap: true, isSubtle: true }] : []),
    { type: 'Input.Text', id: 'comment', placeholder: 'Comment (optional)', isMultiline: true },
  ], [
    { type: 'Action.Submit', title: 'Approve', style: 'positive', data: { nexus: 'approval', decision: 'approved', token } },
    { type: 'Action.Submit', title: 'Reject', style: 'destructive', data: { nexus: 'approval', decision: 'rejected', token } },
    { type: 'Action.OpenUrl', title: 'Details', url },
  ]);
}

export function alertCard({ heading, text, facts = [], url, tone = 'attention' }) {
  return baseCard([
    { type: 'TextBlock', text: heading, weight: 'Bolder', size: 'Medium', color: tone, wrap: true },
    ...(text ? [{ type: 'TextBlock', text: String(text).slice(0, 1000), wrap: true }] : []),
    ...(facts.length ? [{ type: 'FactSet', facts: facts.map(([title, value]) => ({ title, value: String(value ?? '—') })) }] : []),
  ], url ? [{ type: 'Action.OpenUrl', title: 'Open in Nexus', url }] : []);
}

function welcomeCard(user) {
  const b = brand();
  return baseCard([
    { type: 'TextBlock', text: `Hi ${user ? user.name.split(' ')[0] : 'there'}, I'm the ${b.name} assistant`, weight: 'Bolder', size: 'Medium', wrap: true },
    { type: 'TextBlock', text: 'Describe an IT problem and I will look for a fix, raise a ticket, or request something from the service catalog for you. You will also get updates and approval requests here.', wrap: true },
  ], [
    { type: 'Action.Submit', title: 'My open requests', data: { msteams: { type: 'imBack', value: 'Show my open requests' } } },
    { type: 'Action.Submit', title: 'Request something', data: { msteams: { type: 'imBack', value: 'What can I request from the service catalog?' } } },
    { type: 'Action.OpenUrl', title: 'Help Centre', url: `${config.baseUrl}/portal` },
  ]);
}

// ------------------------------------------------------------ identity
async function resolveUser(activity) {
  const oid = activity.from?.aadObjectId;
  if (!oid) return null;
  let user = one('SELECT * FROM users WHERE entra_oid = ? AND active = 1', oid);
  if (user) return user;
  const linked = one("SELECT u.* FROM channel_links l JOIN users u ON u.id = l.user_id WHERE l.channel = 'teams' AND l.external_id = ? AND u.active = 1", oid);
  if (linked) return linked;
  if (!graphEnabled) return null;
  const p = await getUser(oid).catch(() => null);
  const email = String(p?.mail || p?.userPrincipalName || '').toLowerCase();
  if (!email.includes('@') || p.accountEnabled === false) return null;
  user = findOrCreateRequester(email, p.displayName);
  if (!user.active) return null;
  if (!user.entra_oid && !one('SELECT 1 FROM users WHERE entra_oid = ?', oid)) {
    run('UPDATE users SET entra_oid = ?, department = COALESCE(department, ?), location = COALESCE(location, ?) WHERE id = ?', oid, p.department || null, p.officeLocation || null, user.id);
  }
  return one('SELECT * FROM users WHERE id = ?', user.id);
}

function rememberConversation(user, activity) {
  const data = JSON.stringify({ serviceUrl: activity.serviceUrl, conversationId: activity.conversation.id, tenantId: activity.conversation.tenantId, botId: activity.recipient?.id });
  run(`INSERT INTO channel_links (channel, external_id, user_id, data, last_inbound_at, created_at) VALUES ('teams', ?, ?, ?, ?, ?)
       ON CONFLICT(channel, external_id) DO UPDATE SET user_id = excluded.user_id, data = excluded.data, last_inbound_at = excluded.last_inbound_at`,
  activity.from.aadObjectId, user.id, data, now(), now());
}

// ------------------------------------------------------------ inbound handling
const reply = (activity, payload) => sendActivity(activity.serviceUrl, activity.conversation.id, { replyToId: activity.id, ...payload });

export async function handleActivity(activity) {
  if (t.tenantId && activity.conversation?.tenantId && activity.conversation.tenantId !== t.tenantId) return; // other organisations
  if (activity.type === 'conversationUpdate') {
    const botAdded = (activity.membersAdded || []).some((m) => m.id === activity.recipient?.id);
    if (botAdded && activity.conversation?.conversationType === 'personal') {
      const user = await resolveUser(activity);
      if (user) rememberConversation(user, activity);
      await reply(activity, { attachments: [cardAttachment(welcomeCard(user))] });
    }
    return;
  }
  if (activity.type !== 'message') return;
  if (activity.conversation?.conversationType && activity.conversation.conversationType !== 'personal') {
    await reply(activity, { text: `Please chat with me in a personal chat so your requests stay private. Search for "${brand().name}" in Teams chat.` });
    return;
  }
  const user = await resolveUser(activity);
  if (!user) {
    await reply(activity, { text: `I couldn't match your Teams account to a ${brand().name} profile. Please sign in once at ${config.baseUrl} with your Microsoft account, then message me again.` });
    return;
  }
  rememberConversation(user, activity);

  // Adaptive card buttons (Action.Submit) arrive as a message with a `value`.
  if (activity.value && activity.value.nexus === 'approval') {
    const r = decideByToken(activity.value.token, activity.value.decision, user, String(activity.value.comment || ''), 'teams');
    await reply(activity, { text: r.ok ? `Recorded: **${r.decision}** for ${r.label}.` : r.error });
    return;
  }

  const text = String(activity.text || '').replace(/<at>[^<]*<\/at>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').trim();
  if (!text) return;
  await sendActivity(activity.serviceUrl, activity.conversation.id, { type: 'typing' }).catch(() => {});
  const result = await chat(user, text, { channel: 'teams' });
  await reply(activity, { text: toExternalText(result.reply, 'markdown'), textFormat: 'markdown' });
}

// ------------------------------------------------------------ proactive messages
export async function sendToUser(userId, { text, card }) {
  if (!teamsEnabled) return false;
  const link = one("SELECT data FROM channel_links WHERE channel = 'teams' AND user_id = ? ORDER BY last_inbound_at DESC LIMIT 1", userId);
  if (!link) return false;
  const ref = JSON.parse(link.data);
  await sendActivity(ref.serviceUrl, ref.conversationId, card ? { attachments: [cardAttachment(card)], ...(text ? { summary: text } : {}) } : { text, textFormat: 'markdown' });
  return true;
}

/** Posts a card to the agents' channel through a Teams Workflows webhook. */
export async function postChannelAlert(card) {
  if (!t.alertWebhook) return false;
  const res = await fetch(t.alertWebhook, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }] }),
  });
  if (!res.ok) throw new Error(`Teams webhook failed: ${res.status}`);
  return true;
}

// ------------------------------------------------------------ app package
export function teamsAppId() {
  let id = getSetting('teams.app_id');
  if (!id) { id = crypto.randomUUID(); setSetting('teams.app_id', id); }
  return id;
}

export function teamsManifest() {
  const b = brand();
  const host = new URL(config.baseUrl).host;
  return {
    $schema: 'https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json',
    manifestVersion: '1.17',
    version: `1.0.${Math.floor(Number(b.version || 1) / 1000) % 100000}`,
    id: teamsAppId(),
    developer: { name: b.company, websiteUrl: `${config.baseUrl}/portal`, privacyUrl: `${config.baseUrl}/portal`, termsOfUseUrl: `${config.baseUrl}/portal` },
    name: { short: b.name.slice(0, 30), full: `${b.name} ${b.tagline || 'IT Service Desk'}`.slice(0, 100) },
    description: {
      short: `Get IT help from ${b.company}`.slice(0, 80),
      full: `Chat with the ${b.name} assistant to fix IT problems, raise and follow tickets, request software and access, and approve requests.`,
    },
    icons: { color: 'color.png', outline: 'outline.png' },
    accentColor: b.accent,
    bots: [{
      botId: t.appId || '00000000-0000-0000-0000-000000000000',
      scopes: ['personal'],
      supportsFiles: false,
      isNotificationOnly: false,
      commandLists: [{ scopes: ['personal'], commands: [
        { title: 'My requests', description: 'Show my open requests' },
        { title: 'Request something', description: 'Browse the service catalog' },
        { title: 'Raise a ticket', description: 'Report a problem to IT' },
      ] }],
    }],
    permissions: ['identity', 'messageTeamMembers'],
    validDomains: [host],
  };
}

export function teamsPackage() {
  const b = brand();
  return zip([
    { name: 'manifest.json', data: JSON.stringify(teamsManifest(), null, 2) },
    { name: 'color.png', data: colorIcon(b.accent) },
    { name: 'outline.png', data: outlineIcon() },
  ]);
}

export async function receive(req, res) {
  if (!teamsEnabled) return res.status(503).json({ error: 'Teams bot is not configured' });
  try {
    await verifyConnectorToken(req.headers.authorization, req.body);
  } catch (e) {
    audit('teams-bot', 'teams.auth_failed', null, e.message, req);
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // Acknowledge at once (the connector expects a reply within 15 s); answer asynchronously.
  res.status(200).end();
  handleActivity(req.body).catch((e) => console.error('[teams]', e.message));
}
