// Microsoft Entra ID (Office 365 / Azure AD) single sign-on.
// OpenID Connect authorization-code flow with PKCE, confidential client (client secret).
import crypto from 'node:crypto';
import { config } from './config.js';
import { one, run, now } from './db.js';

const e = config.entra;
export const entraEnabled = !!(e.tenantId && e.clientId && e.clientSecret);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (entraEnabled && !GUID.test(e.tenantId)) {
  console.warn('[entra] ENTRA_TENANT_ID should be your Directory (tenant) ID, a GUID. Multi-tenant values such as "common" are not accepted.');
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const redirectUri = () => e.redirectUri || `${config.baseUrl}/auth/entra/callback`;
const STATE_TTL_MS = 10 * 60 * 1000;

/** Start sign-in: returns the Microsoft authorize URL and the state value to bind to the browser. */
export function beginLogin(next) {
  const state = b64url(crypto.randomBytes(24));
  const nonce = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  run('DELETE FROM oidc_states WHERE created_at < ?', new Date(Date.now() - STATE_TTL_MS).toISOString());
  run('INSERT INTO oidc_states (state, nonce, verifier, next, created_at) VALUES (?,?,?,?,?)', state, nonce, verifier, next || null, now());
  const params = new URLSearchParams({
    client_id: e.clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    response_mode: 'query',
    scope: 'openid profile email User.Read',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return { url: `${e.authority}/${encodeURIComponent(e.tenantId)}/oauth2/v2.0/authorize?${params}`, state };
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

// The ID token is received directly from the token endpoint over TLS, so per OpenID Connect
// Core §3.1.3.7 the TLS server validation stands in for the signature check; the remaining
// claims are validated here.
export function validateIdToken(claims, expectedNonce) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.aud !== e.clientId) throw new Error('ID token audience mismatch');
  if (GUID.test(e.tenantId) && String(claims.tid).toLowerCase() !== e.tenantId.toLowerCase()) throw new Error('Account is not from the allowed organization');
  if (claims.iss !== `${e.authority}/${claims.tid}/v2.0`) throw new Error('ID token issuer mismatch');
  if (!expectedNonce || claims.nonce !== expectedNonce) throw new Error('ID token nonce mismatch');
  if (!claims.exp || claims.exp < nowSec - 300) throw new Error('ID token expired');
  if (!claims.oid) throw new Error('ID token has no object ID');
}

async function fetchProfile(accessToken) {
  try {
    const fields = ['displayName', 'mail', 'userPrincipalName', 'department', 'officeLocation', 'city', 'country', 'jobTitle', 'mobilePhone', 'businessPhones'];
    const res = await fetch(`${e.graph}/v1.0/me?$select=${fields.join(',')}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return {};
    return await res.json();
  } catch {
    return {};
  }
}

/** Finish sign-in. Returns the local user row; throws Error with a user-facing message on failure. */
export async function completeLogin({ code, state, cookieState }) {
  if (!state || !cookieState || state !== cookieState) throw new Error('Sign-in session expired or was started in another browser. Please try again.');
  const saved = one('SELECT * FROM oidc_states WHERE state = ?', state);
  run('DELETE FROM oidc_states WHERE state = ?', state);
  if (!saved || Date.now() - new Date(saved.created_at).getTime() > STATE_TTL_MS) throw new Error('Sign-in session expired. Please try again.');

  const tokenRes = await fetch(`${e.authority}/${encodeURIComponent(e.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: e.clientId,
      client_secret: e.clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(),
      code_verifier: saved.verifier,
      scope: 'openid profile email User.Read',
    }),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.id_token) {
    console.error('[entra] token exchange failed:', tokens.error, tokens.error_description);
    throw new Error('Microsoft sign-in could not be completed. Please contact IT if this continues.');
  }
  const claims = decodeJwtPayload(tokens.id_token);
  validateIdToken(claims, saved.nonce);

  const profile = tokens.access_token ? await fetchProfile(tokens.access_token) : {};
  const email = String(profile.mail || claims.email || claims.preferred_username || profile.userPrincipalName || '').trim().toLowerCase();
  if (!email.includes('@')) throw new Error('Your Microsoft account has no email address.');
  const name = profile.displayName || claims.name || email.split('@')[0];
  const location = profile[e.locationField] || null;
  const department = profile.department || null;
  const phone = profile.mobilePhone || profile.businessPhones?.[0] || null;

  let user = one('SELECT * FROM users WHERE entra_oid = ?', claims.oid) || one('SELECT * FROM users WHERE email = ?', email);
  if (!user) {
    if (!e.autoProvision) throw new Error('You do not have an account on the service desk yet. Please contact IT.');
    const id = Number(run('INSERT INTO users (name, email, role, department, phone, location, entra_oid, created_at) VALUES (?,?,?,?,?,?,?,?)',
      name, email, 'requester', department, phone, location, claims.oid, now()).lastInsertRowid);
    user = one('SELECT * FROM users WHERE id = ?', id);
  } else {
    if (!user.active) throw new Error('Your service desk account is disabled. Please contact IT.');
    if (user.entra_oid && user.entra_oid !== claims.oid) throw new Error('This email is linked to a different Microsoft account.');
    // Keep the profile in step with the directory; empty directory fields do not erase local values.
    const emailTaken = one('SELECT 1 FROM users WHERE email = ? AND id != ?', email, user.id);
    run(`UPDATE users SET entra_oid = ?, name = ?, email = ?, department = COALESCE(?, department),
         phone = COALESCE(?, phone), location = COALESCE(?, location) WHERE id = ?`,
    claims.oid, name, emailTaken ? user.email : email, department, phone, location, user.id);
  }

  // Manager from the directory (used for catalog approvals). Best effort: needs only User.Read.
  if (tokens.access_token) {
    try {
      const r = await fetch(`${e.graph}/v1.0/me/manager?$select=displayName,mail,userPrincipalName`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      if (r.ok) {
        const m = await r.json();
        const memail = String(m.mail || m.userPrincipalName || '').toLowerCase();
        if (memail.includes('@') && memail !== email) {
          let mgr = one('SELECT id FROM users WHERE email = ?', memail);
          if (!mgr && e.autoProvision) mgr = { id: Number(run('INSERT INTO users (name, email, role, created_at) VALUES (?,?,?,?)', m.displayName || memail, memail, 'requester', now()).lastInsertRowid) };
          if (mgr) run('UPDATE users SET manager_id = ? WHERE id = ?', mgr.id, user.id);
        }
      }
    } catch { /* manager is optional */ }
  }

  // Optional: roles follow Entra app roles (assigned in Enterprise applications > Users and groups).
  if (e.syncRoles) {
    const roles = Array.isArray(claims.roles) ? claims.roles : [];
    const role = roles.includes(e.roleAdmin) ? 'admin' : roles.includes(e.roleAgent) ? 'agent' : 'requester';
    run('UPDATE users SET role = ? WHERE id = ?', role, user.id);
    if (role !== 'requester') run('UPDATE users SET team_id = COALESCE(team_id, (SELECT id FROM teams WHERE is_default = 1 LIMIT 1)) WHERE id = ?', user.id);
  }
  return one('SELECT * FROM users WHERE id = ?', user.id);
}
