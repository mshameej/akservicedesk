// Branding: product name, company name, logo and colours, editable under Admin → Branding.
// Stored in the `settings` table; environment variables only provide the first-run defaults.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, one, run } from './db.js';

export const DEFAULTS = {
  name: process.env.DESK_NAME || 'Nexus',
  tagline: 'IT Service Desk',
  company: process.env.COMPANY_NAME || 'Acme Corp',
  accent: '#1a6dd6',
  sidebar: '#0f1b33',
  welcome: 'Search for answers, raise a request, or chat with our virtual agent.',
  logo: '',
  version: '1',
};
const KEYS = Object.keys(DEFAULTS);
const LOGO_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' };
const logoDir = () => path.join(config.dataDir, 'branding');

let cache = null;

export function brand() {
  if (!cache) {
    const rows = db.prepare(`SELECT key, value FROM settings WHERE key LIKE 'brand.%'`).all();
    const saved = Object.fromEntries(rows.map((r) => [r.key.slice(6), r.value]));
    const b = { ...DEFAULTS, ...saved };
    cache = { ...b, ...derive(b) };
  }
  return cache;
}

function derive(b) {
  const accent = /^#[0-9a-f]{6}$/i.test(b.accent) ? b.accent : DEFAULTS.accent;
  const sidebar = /^#[0-9a-f]{6}$/i.test(b.sidebar) ? b.sidebar : DEFAULTS.sidebar;
  const hasLogo = !!(b.logo && fs.existsSync(path.join(logoDir(), b.logo)));
  return {
    accent, sidebar, hasLogo,
    logoUrl: hasLogo ? `/branding/logo?v=${b.version}` : null,
    initials: (b.name || 'SD').replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'SD',
    fullName: b.tagline ? `${b.name} ${b.tagline}` : b.name,
  };
}

// Keep the rest of the app (emails, chatbot, page titles) in step with the saved names.
export function applyBranding() {
  cache = null;
  const b = brand();
  config.deskName = b.name;
  config.companyName = b.company;
  return b;
}

export function saveBranding(input) {
  const clean = {};
  for (const k of ['name', 'tagline', 'company', 'welcome']) {
    if (input[k] !== undefined) clean[k] = String(input[k]).trim().slice(0, k === 'welcome' ? 200 : 60);
  }
  if (clean.name === '') clean.name = DEFAULTS.name;
  if (clean.company === '') clean.company = DEFAULTS.company;
  for (const k of ['accent', 'sidebar']) {
    if (input[k] !== undefined) {
      if (!/^#[0-9a-f]{6}$/i.test(input[k])) throw new Error('Colours must be hex values such as #257de0.');
      clean[k] = input[k].toLowerCase();
    }
  }
  setMany(clean);
  return applyBranding();
}

function setMany(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (!KEYS.includes(k)) continue;
    run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `brand.${k}`, v);
  }
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', 'brand.version', String(Date.now()));
}

// Identify the image by its content, not by the name or type the browser sent.
export function sniffLogo(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  const head = buf.toString('utf8', 0, Math.min(buf.length, 4096)).replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    const all = buf.toString('utf8');
    if (/<script|<foreignObject|javascript:|\son[a-z]+\s*=|<!ENTITY/i.test(all)) throw new Error('This SVG contains scripts or embedded content. Export a plain SVG or use a PNG.');
    return 'svg';
  }
  return null;
}

export function saveLogo(buf) {
  const ext = sniffLogo(buf);
  if (!ext) throw new Error('Upload a PNG, JPG, WebP or SVG image.');
  fs.mkdirSync(logoDir(), { recursive: true });
  removeLogoFiles();
  const name = `logo.${ext}`;
  fs.writeFileSync(path.join(logoDir(), name), buf);
  setMany({ logo: name });
  return applyBranding();
}

export function removeLogo() {
  removeLogoFiles();
  setMany({ logo: '' });
  return applyBranding();
}

function removeLogoFiles() {
  if (!fs.existsSync(logoDir())) return;
  for (const f of fs.readdirSync(logoDir())) if (f.startsWith('logo.')) fs.rmSync(path.join(logoDir(), f));
}

export function logoFile() {
  const b = brand();
  if (!b.hasLogo) return null;
  const ext = path.extname(b.logo).slice(1);
  return { file: path.resolve(logoDir(), b.logo), type: LOGO_TYPES[ext] || 'application/octet-stream' };
}

// ---- colours ------------------------------------------------------------------
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const rgbToHex = (rgb) => `#${rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')}`;
export const mix = (a, b, t) => rgbToHex(hexToRgb(a).map((v, i) => v + (hexToRgb(b)[i] - v) * t));
const lum = (h) => {
  const [r, g, b] = hexToRgb(h).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100; };

export function themeCss() {
  const b = brand();
  return `:root {
  --accent: ${b.accent}; --accent-hover: ${mix(b.accent, '#000000', 0.18)}; --accent-soft: ${mix(b.accent, '#ffffff', 0.9)};
  --accent-line: ${mix(b.accent, '#ffffff', 0.65)};
  --brand: ${b.sidebar}; --brand-2: ${mix(b.sidebar, '#ffffff', 0.08)}; --brand-3: ${mix(b.sidebar, '#ffffff', 0.16)};
  --brand-ink: ${mix(b.sidebar, '#ffffff', 0.78)}; --brand-ink-2: ${mix(b.sidebar, '#ffffff', 0.55)};
}\n`;
}

// Built-in product mark, used when no company logo has been uploaded (and as the favicon).
export function markSvg() {
  const b = brand();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect width="64" height="64" rx="15" fill="${b.accent}"/>`
    + '<g stroke="#fff" stroke-width="4" stroke-linecap="round" fill="none"><path d="M32 32 18 20M32 32l14-12M32 32v15"/></g>'
    + '<g fill="#fff"><circle cx="32" cy="32" r="7"/><circle cx="17" cy="19" r="5"/><circle cx="47" cy="19" r="5"/><circle cx="32" cy="48" r="5"/></g></svg>';
}

export function brandingStatus() {
  const b = brand();
  return { accentContrast: contrast(b.accent, '#ffffff') };
}

export function initBranding() {
  if (!one("SELECT 1 FROM settings WHERE key = 'brand.version'")) setMany({});
  return applyBranding();
}
