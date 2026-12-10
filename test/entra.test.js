// Full Microsoft Entra ID sign-in flow against a local fake identity provider.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'client-abc';
const idp = { nonce: null, challenge: null, tid: TENANT, overrideNonce: null };
let idpServer; let appServer; let base; let authority;

const jwt = (claims) => `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

before(async () => {
  idpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === `/${TENANT}/oauth2/v2.0/token`) {
        const p = new URLSearchParams(body);
        const verifierOk = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === idp.challenge;
        if (p.get('code') !== 'good-code' || p.get('client_secret') !== 'secret' || !verifierOk) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          access_token: 'access-1',
          id_token: jwt({
            aud: CLIENT, tid: idp.tid, iss: `${authority}/${idp.tid}/v2.0`, nonce: idp.overrideNonce || idp.nonce,
            exp: Math.floor(Date.now() / 1000) + 3600, oid: 'oid-123', name: 'Layla Hassan', preferred_username: 'layla@contoso.com',
          }),
        }));
      }
      if (req.url.startsWith('/v1.0/me') && req.headers.authorization === 'Bearer access-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ displayName: 'Layla Hassan', mail: 'Layla@contoso.com', department: 'Finance', officeLocation: 'Branch Office' }));
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => idpServer.listen(0, '127.0.0.1', r));
  authority = `http://127.0.0.1:${idpServer.address().port}`;
  Object.assign(process.env, {
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'sd-entra-')), ADMIN_PASSWORD: 'test-admin-pw',
    ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: CLIENT, ENTRA_CLIENT_SECRET: 'secret',
    ENTRA_AUTHORITY: authority, ENTRA_GRAPH_URL: authority, ENTRA_REDIRECT_URI: 'http://app.test/auth/entra/callback',
  });
  const { app } = await import('../src/app.js');
  appServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${appServer.address().port}`;
});
after(() => { appServer?.close(); idpServer?.close(); });

async function startLogin() {
  const res = await fetch(`${base}/auth/entra/login?next=/portal/new`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, `${authority}/${TENANT}/oauth2/v2.0/authorize`);
  assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
  idp.nonce = loc.searchParams.get('nonce');
  idp.challenge = loc.searchParams.get('code_challenge');
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return { state: loc.searchParams.get('state'), cookie };
}
const callback = (state, cookie, code = 'good-code') => fetch(`${base}/auth/entra/callback?code=${code}&state=${state}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });

test('login page shows the Microsoft button', async () => {
  const html = await (await fetch(`${base}/login`)).text();
  assert.match(html, /Sign in with Microsoft/);
});

test('successful sign-in creates the user from the directory profile', async () => {
  const { state, cookie } = await startLogin();
  const res = await callback(state, cookie);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/portal/new');
  assert.match(res.headers.getSetCookie().join(';'), /sd_session=/);
  const { one } = await import('../src/db.js');
  const u = one("SELECT * FROM users WHERE email = 'layla@contoso.com'");
  assert.equal(u.entra_oid, 'oid-123');
  assert.equal(u.department, 'Finance');
  assert.equal(u.location, 'Branch Office');
  assert.equal(u.role, 'requester');
});

test('state must match the browser cookie (login CSRF protection)', async () => {
  const { state } = await startLogin();
  const res = await callback(state, null);
  assert.match(res.headers.get('location'), /^\/login\?error=/);
});

test('state cannot be replayed', async () => {
  const { state, cookie } = await startLogin();
  assert.equal((await callback(state, cookie)).headers.get('location'), '/portal/new');
  assert.match((await callback(state, cookie)).headers.get('location'), /^\/login\?error=/);
});

test('a token with the wrong nonce is rejected', async () => {
  const { state, cookie } = await startLogin();
  idp.overrideNonce = 'attacker';
  const res = await callback(state, cookie);
  idp.overrideNonce = null;
  assert.match(decodeURIComponent(res.headers.get('location')), /nonce/);
});

test('accounts from another organization are rejected', async () => {
  const { state, cookie } = await startLogin();
  idp.tid = '99999999-2222-3333-4444-555555555555';
  const res = await callback(state, cookie);
  idp.tid = TENANT;
  assert.match(decodeURIComponent(res.headers.get('location')), /allowed organization/);
});

test('disabled accounts cannot sign in', async () => {
  const { run } = await import('../src/db.js');
  run("UPDATE users SET active = 0 WHERE email = 'layla@contoso.com'");
  const { state, cookie } = await startLogin();
  const res = await callback(state, cookie);
  run("UPDATE users SET active = 1 WHERE email = 'layla@contoso.com'");
  assert.match(decodeURIComponent(res.headers.get('location')), /disabled/);
});
