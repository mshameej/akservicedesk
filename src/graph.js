// Microsoft Graph, app-only access (OAuth 2.0 client credentials).
// One app registration serves the service desk mailbox, the automation runbooks and the Intune sync;
// each feature needs its own application permissions with admin consent (see README → Microsoft Graph).
import { config } from './config.js';

const g = config.graph;
export const graphEnabled = !!(g.tenantId && g.clientId && g.clientSecret);

let token = { value: null, expires: 0 };

async function accessToken() {
  if (token.value && Date.now() < token.expires - 60_000) return token.value;
  const res = await fetch(`${g.authority}/${encodeURIComponent(g.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: g.clientId, client_secret: g.clientSecret, grant_type: 'client_credentials',
      scope: `${g.url}/.default`,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new GraphError(`Token request failed: ${body.error_description || body.error || res.status}`, res.status, body);
  token = { value: body.access_token, expires: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  return token.value;
}

export class GraphError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * Call Graph. `path` is relative to the versioned root ("/users/...") or a full URL (paging links).
 * Retries throttling (429) and transient 5xx responses, honouring Retry-After.
 */
export async function graph(path, { method = 'GET', body, headers = {}, version = 'v1.0', raw = false } = {}) {
  if (!graphEnabled) throw new GraphError('Microsoft Graph is not configured (set GRAPH_* or ENTRA_* variables).', 0, null);
  const url = /^https:\/\//.test(path) ? path : `${g.url}/${version}${path}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const wait = Math.min(30, Number(res.headers.get('retry-after')) || 2 ** attempt) * 1000;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (raw) return res;
    if (res.status === 204 || res.status === 202) return null;
    const text = await res.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
    if (!res.ok) {
      const msg = data?.error?.message || `${res.status} ${res.statusText}`;
      throw new GraphError(`Graph ${method} ${path.split('?')[0]}: ${msg}`, res.status, data);
    }
    return data;
  }
}

/** Follows @odata.nextLink pages up to `max` items. */
export async function graphAll(path, { max = 5000, headers } = {}) {
  const out = [];
  let next = path;
  while (next && out.length < max) {
    const page = await graph(next, { headers });
    out.push(...(page?.value || []));
    next = page?.['@odata.nextLink'] || null;
  }
  return out.slice(0, max);
}

const enc = encodeURIComponent;

// ------------------------------------------------------------------ directory
export const getUser = (idOrUpn) => graph(`/users/${enc(idOrUpn)}?$select=id,displayName,mail,userPrincipalName,accountEnabled,department,officeLocation,mobilePhone,jobTitle`);
export const getManager = (idOrUpn) => graph(`/users/${enc(idOrUpn)}/manager?$select=id,displayName,mail,userPrincipalName`).catch((e) => {
  if (e.status === 404) return null;
  throw e;
});
export const getGroup = (id) => graph(`/groups/${enc(id)}?$select=id,displayName,mail,groupTypes,securityEnabled`);

export async function addGroupMember(groupId, userId) {
  try {
    await graph(`/groups/${enc(groupId)}/members/$ref`, { method: 'POST', body: { '@odata.id': `${g.url}/v1.0/directoryObjects/${userId}` } });
    return 'added';
  } catch (e) {
    // "One or more added object references already exist" → already a member.
    if (e.status === 400 && /already exist/i.test(e.message)) return 'already a member';
    throw e;
  }
}
export const removeGroupMember = (groupId, userId) => graph(`/groups/${enc(groupId)}/members/${enc(userId)}/$ref`, { method: 'DELETE' });

export const setTemporaryPassword = (userId, password) => graph(`/users/${enc(userId)}`, {
  method: 'PATCH', body: { passwordProfile: { forceChangePasswordNextSignIn: true, password } },
});
export const revokeSessions = (userId) => graph(`/users/${enc(userId)}/revokeSignInSessions`, { method: 'POST', body: {} });
export const setAccountEnabled = (userId, enabled) => graph(`/users/${enc(userId)}`, { method: 'PATCH', body: { accountEnabled: !!enabled } });
export const listAuthMethods = (userId) => graph(`/users/${enc(userId)}/authentication/methods`).then((r) => r?.value || []);

// Method types that can be removed so the user registers MFA again at next sign-in.
const MFA_PATHS = {
  '#microsoft.graph.microsoftAuthenticatorAuthenticationMethod': 'microsoftAuthenticatorMethods',
  '#microsoft.graph.phoneAuthenticationMethod': 'phoneMethods',
  '#microsoft.graph.softwareOathAuthenticationMethod': 'softwareOathMethods',
  '#microsoft.graph.emailAuthenticationMethod': 'emailMethods',
};
export async function resetMfaMethods(userId) {
  const methods = await listAuthMethods(userId);
  const removed = [];
  for (const m of methods) {
    const seg = MFA_PATHS[m['@odata.type']];
    if (!seg) continue;
    await graph(`/users/${enc(userId)}/authentication/${seg}/${enc(m.id)}`, { method: 'DELETE' });
    removed.push(seg.replace(/Methods$/, ''));
  }
  return removed;
}

export const listSkus = () => graph('/subscribedSkus?$select=skuId,skuPartNumber,consumedUnits,prepaidUnits').then((r) => r?.value || []);
export const assignLicense = (userId, skuId) => graph(`/users/${enc(userId)}/assignLicense`, {
  method: 'POST', body: { addLicenses: [{ skuId, disabledPlans: [] }], removeLicenses: [] },
});
export const removeAllLicenses = async (userId) => {
  const u = await graph(`/users/${enc(userId)}?$select=assignedLicenses`);
  const ids = (u?.assignedLicenses || []).map((l) => l.skuId);
  if (ids.length) await graph(`/users/${enc(userId)}/assignLicense`, { method: 'POST', body: { addLicenses: [], removeLicenses: ids } });
  return ids.length;
};
export const createUser = (u) => graph('/users', { method: 'POST', body: u });

// ------------------------------------------------------------------ Intune
export const listManagedDevices = () => graphAll('/deviceManagement/managedDevices?$select=id,deviceName,manufacturer,model,serialNumber,operatingSystem,osVersion,complianceState,userPrincipalName,lastSyncDateTime,enrolledDateTime,managedDeviceOwnerType');
export const userManagedDevices = (upn) => graphAll(`/users/${enc(upn)}/managedDevices?$select=id,deviceName,operatingSystem`);
export const syncDevice = (deviceId) => graph(`/deviceManagement/managedDevices/${enc(deviceId)}/syncDevice`, { method: 'POST' });

// ------------------------------------------------------------------ mail (Exchange Online)
export function sendMailGraph({ from, to, subject, html, text, inReplyTo }) {
  const message = {
    subject,
    body: html ? { contentType: 'HTML', content: html } : { contentType: 'Text', content: text || '' },
    toRecipients: [].concat(to).filter(Boolean).map((address) => ({ emailAddress: { address } })),
    internetMessageHeaders: [
      { name: 'X-Auto-Response-Suppress', value: 'All' },
      ...(inReplyTo ? [{ name: 'X-SD-In-Reply-To', value: String(inReplyTo).slice(0, 200) }] : []),
    ],
  };
  return graph(`/users/${enc(from)}/sendMail`, { method: 'POST', body: { message, saveToSentItems: true } });
}

export async function listUnreadMail(mailbox, top = 25) {
  const select = 'id,subject,from,body,internetMessageId,internetMessageHeaders,hasAttachments,receivedDateTime';
  const r = await graph(`/users/${enc(mailbox)}/mailFolders/inbox/messages?$filter=isRead eq false&$orderby=receivedDateTime asc&$top=${top}&$select=${select}`, {
    headers: { Prefer: 'outlook.body-content-type="text"' },
  });
  return r?.value || [];
}
export const listAttachments = (mailbox, messageId) => graph(`/users/${enc(mailbox)}/messages/${enc(messageId)}/attachments`).then((r) => r?.value || []);
export const markRead = (mailbox, messageId) => graph(`/users/${enc(mailbox)}/messages/${enc(messageId)}`, { method: 'PATCH', body: { isRead: true } });

/** Connection test for Admin > Integrations: returns a list of {check, ok, detail}. */
export async function testGraph() {
  const results = [];
  const step = async (check, fn) => {
    try { results.push({ check, ok: true, detail: await fn() }); } catch (e) { results.push({ check, ok: false, detail: e.message }); }
  };
  await step('Token', async () => { await accessToken(); return 'App-only token issued'; });
  await step('Directory (User.Read.All)', async () => { const r = await graph('/users?$top=1&$select=id'); return `${r?.value?.length ? 'Users readable' : 'No users returned'}`; });
  if (g.mailbox) await step(`Mailbox ${g.mailbox} (Mail.ReadWrite, Mail.Send)`, async () => { await graph(`/users/${enc(g.mailbox)}/mailFolders/inbox?$select=unreadItemCount`); return 'Inbox readable'; });
  await step('Intune (DeviceManagementManagedDevices.Read.All)', async () => { await graph('/deviceManagement/managedDevices?$top=1&$select=id'); return 'Devices readable'; });
  return results;
}
