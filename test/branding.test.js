import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-brand-'));
process.env.ADMIN_PASSWORD = 'test-admin-pw';
const { app } = await import('../src/app.js');
const { sniffLogo, saveBranding, saveLogo, removeLogo, brand, contrast } = await import('../src/branding.js');
const { config } = await import('../src/config.js');
const { renderEmail } = await import('../src/mailer.js');

let server; let base;
before(async () => { server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); }); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server?.close());

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('the default product name is applied everywhere', () => {
  assert.equal(brand().name, 'Nexus');
  assert.equal(config.deskName, 'Nexus');
});

test('logos are identified by content, and unsafe SVG is refused', () => {
  assert.equal(sniffLogo(PNG), 'png');
  assert.equal(sniffLogo(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpg');
  assert.equal(sniffLogo(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')), 'svg');
  assert.equal(sniffLogo(Buffer.from('<html><body>not an image</body></html>')), null);
  assert.throws(() => sniffLogo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), /scripts/);
  assert.throws(() => sniffLogo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')), /scripts/);
  assert.throws(() => saveLogo(Buffer.from('GIF89a not supported here')), /PNG, JPG, WebP or SVG/);
});

test('names and colours are validated and saved', () => {
  assert.throws(() => saveBranding({ accent: 'red' }), /hex/);
  saveBranding({ name: 'Helix', tagline: 'Tech Support', company: 'Contoso', accent: '#0F6CBD', sidebar: '#111827' });
  assert.equal(config.deskName, 'Helix');
  assert.equal(config.companyName, 'Contoso');
  assert.equal(brand().accent, '#0f6cbd');
  assert.ok(contrast('#0f6cbd', '#ffffff') >= 4.5);
});

test('theme stylesheet and pages use the saved branding', async () => {
  const css = await (await fetch(`${base}/branding/theme.css`)).text();
  assert.match(css, /--accent: #0f6cbd/);
  const html = await (await fetch(`${base}/login`)).text();
  assert.match(html, /Helix/);
  assert.match(html, /Contoso/);
});

test('uploaded logo is served with a sandboxing policy and used in emails', async () => {
  saveLogo(PNG);
  const res = await fetch(`${base}/branding/logo`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('content-security-policy'), /sandbox/);
  const { html } = renderEmail({ heading: 'Hi', intro: 'x' });
  assert.match(html, /\/branding\/logo\?v=/);
  removeLogo();
  assert.equal((await fetch(`${base}/branding/logo`, { redirect: 'manual' })).status, 302);
  assert.doesNotMatch(renderEmail({ heading: 'Hi' }).html, /<img/);
});

test('branding admin requires an administrator', async () => {
  const res = await fetch(`${base}/admin/branding`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /login/);
});
