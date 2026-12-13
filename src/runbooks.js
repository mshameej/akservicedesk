// Automation runbooks: fixed procedures that act on Microsoft 365 through Microsoft Graph.
// Guardrails (see the proposal):
//  - Runbooks start in dry-run: every step is logged but nothing changes until an admin
//    switches Admin > Automation to live (and Graph is configured).
//  - Privileged runbooks started by an agent need a second person's approval; catalog requests
//    reach a runbook only after the catalog item's approval chain.
//  - Every run and step is written to the ticket and the audit log. Temporary passwords are never
//    emailed or sent over chat: the requester reveals them once, signed in, on the portal.
import crypto from 'node:crypto';
import { one, all, run, now, getSetting, setSetting } from './db.js';
import { config } from './config.js';
import { emit } from './events.js';
import { audit } from './audit.js';
import { getTicket, addComment, updateTicket, logActivity } from './tickets.js';
import { createChain } from './approvals.js';
import * as G from './graph.js';

export const automationMode = () => (G.graphEnabled ? (getSetting('automation.mode') || config.automationMode) : 'dry-run');
export const setAutomationMode = (mode) => setSetting('automation.mode', mode === 'live' ? 'live' : 'dry-run');

function strongPassword() {
  // 16 characters from four classes, no look-alike characters.
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%*?-'];
  const pick = (s) => s[crypto.randomInt(s.length)];
  const chars = sets.map(pick);
  while (chars.length < 16) chars.push(pick(sets.join('')));
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

async function directoryUser(ctx, email) {
  if (ctx.dry) return { id: '(object id)', displayName: email, userPrincipalName: email };
  const u = await G.getUser(email);
  if (!u?.id) throw new Error(`No directory account for ${email}`);
  return u;
}

// "Answer=value; Answer 2=value" → the value for whichever answer the requester chose.
export function pickFromMap(map, answers = {}) {
  const pairs = String(map || '').split(/[;\n]/).map((x) => x.split('=').map((y) => y.trim())).filter(([k, v]) => k && v);
  const chosen = Object.values(answers || {}).map((v) => String(v).toLowerCase());
  return pairs.find(([k]) => chosen.includes(k.toLowerCase()))?.[1] || null;
}
const DEFAULT_SKUS = 'Power BI Pro=POWER_BI_PRO; Visio Plan 2=VISIOCLIENT; Project Plan 3=PROJECTPROFESSIONAL';

const targetEmail = (ctx) => String(ctx.params.user || ctx.requester?.email || '').trim().toLowerCase();

// Each runbook: id, name, description, privileged, params (shown on forms), permissions (Graph), run(ctx).
// ctx: { params, ticket, requester, dry, log(text), secret(value) }
export const RUNBOOKS = [
  {
    id: 'password_reset', name: 'Reset password', privileged: true,
    description: 'Sets a temporary password that must be changed at next sign-in and signs the user out everywhere. The requester reveals the password once on the portal.',
    params: [{ key: 'user', label: 'User email (blank = requester)' }],
    permissions: ['User-PasswordProfile.ReadWrite.All', 'User.RevokeSessions.All'],
    async run(ctx) {
      const email = targetEmail(ctx);
      const u = await directoryUser(ctx, email);
      const pw = strongPassword();
      ctx.log(`Set a temporary password for ${u.userPrincipalName} (change required at next sign-in)`);
      if (!ctx.dry) await G.setTemporaryPassword(u.id, pw);
      ctx.log('Revoked existing sign-in sessions');
      if (!ctx.dry) await G.revokeSessions(u.id);
      ctx.secret(ctx.dry ? '(dry-run: no password was set)' : pw);
      return 'Temporary password set. Open your request on the portal to reveal it (shown once, valid 24 hours).';
    },
  },
  {
    id: 'mfa_reset', name: 'Reset MFA registration', privileged: true,
    description: 'Removes Authenticator, phone and OATH methods so the user registers MFA again at next sign-in (new phone, lost phone).',
    params: [{ key: 'user', label: 'User email (blank = requester)' }],
    permissions: ['UserAuthenticationMethod.ReadWrite.All', 'User.RevokeSessions.All'],
    async run(ctx) {
      const u = await directoryUser(ctx, targetEmail(ctx));
      if (ctx.dry) ctx.log(`Would remove Authenticator, phone and OATH methods for ${u.userPrincipalName}`);
      else {
        const removed = await G.resetMfaMethods(u.id);
        ctx.log(removed.length ? `Removed methods: ${removed.join(', ')}` : 'No removable MFA methods were registered');
      }
      ctx.log('Revoked existing sign-in sessions');
      if (!ctx.dry) await G.revokeSessions(u.id);
      return 'MFA registration reset. At your next sign-in, follow the prompts to set up Microsoft Authenticator again.';
    },
  },
  {
    id: 'group_add', name: 'Add to group (access, shared mailbox, software)', privileged: false,
    description: 'Adds the user to an Entra ID security or Microsoft 365 group. Use a group per access right, shared mailbox (mail-enabled security group) or Intune app assignment (software install).',
    params: [
      { key: 'groupId', label: 'Group object ID', fixed: true },
      { key: 'groupMap', label: 'Or one group per answer: "Answer=group ID; Answer 2=group ID"', fixed: true },
      { key: 'user', label: 'User email (blank = requester)' },
    ],
    permissions: ['GroupMember.ReadWrite.All', 'User.Read.All'],
    async run(ctx) {
      const groupId = ctx.params.groupId || pickFromMap(ctx.params.groupMap, ctx.params._answers);
      if (!groupId) {
        if (!ctx.dry) throw new Error('No Entra group is configured for this request; an agent will complete it');
        ctx.log('No group is configured for this item yet (Admin > Service catalog)');
      }
      const u = await directoryUser(ctx, targetEmail(ctx));
      const g = ctx.dry ? { displayName: groupId || '(group to configure)' } : await G.getGroup(groupId);
      if (ctx.dry) ctx.log(`Would add ${u.userPrincipalName} to group ${g.displayName}`);
      else ctx.log(`${u.userPrincipalName}: ${await G.addGroupMember(groupId, u.id)} (${g.displayName})`);
      return `Access granted through the group "${g.displayName}". It can take up to an hour to apply everywhere${ctx.params.software ? '; software installs at the next Intune check-in' : ''}.`;
    },
  },
  {
    id: 'license_assign', name: 'Assign a Microsoft 365 licence', privileged: false,
    description: 'Assigns a licence by SKU part number (for example SPE_E3, POWER_BI_PRO, VISIOCLIENT) if seats are free.',
    params: [
      { key: 'sku', label: 'SKU part number', fixed: true },
      { key: 'skuMap', label: 'Or one SKU per answer: "Power BI Pro=POWER_BI_PRO; Visio Plan 2=VISIOCLIENT"', fixed: true },
      { key: 'user', label: 'User email (blank = requester)' },
    ],
    permissions: ['LicenseAssignment.ReadWrite.All', 'Organization.Read.All'],
    async run(ctx) {
      const want = ctx.params.sku || pickFromMap(ctx.params.skuMap || DEFAULT_SKUS, ctx.params._answers);
      if (!want) throw new Error('No licence SKU is configured for this request');
      const u = await directoryUser(ctx, targetEmail(ctx));
      if (ctx.dry) { ctx.log(`Would assign ${want} to ${u.userPrincipalName}`); return `Licence ${want} assigned.`; }
      const sku = (await G.listSkus()).find((s) => s.skuPartNumber.toLowerCase() === String(want).toLowerCase());
      if (!sku) throw new Error(`Licence ${want} is not in this tenant`);
      const free = (sku.prepaidUnits?.enabled || 0) - (sku.consumedUnits || 0);
      ctx.log(`${sku.skuPartNumber}: ${free} free of ${sku.prepaidUnits?.enabled || 0}`);
      if (free < 1) throw new Error(`No free ${sku.skuPartNumber} licences; procurement is needed`);
      await G.assignLicense(u.id, sku.skuId);
      ctx.log(`Assigned ${sku.skuPartNumber} to ${u.userPrincipalName}`);
      return `Licence ${sku.skuPartNumber} assigned. Sign out and back in to Microsoft 365 apps to pick it up.`;
    },
  },
  {
    id: 'device_sync', name: 'Sync my Intune devices', privileged: false,
    description: 'Asks every Intune-managed device of the user to check in now (missing apps, policies or compliance).',
    params: [{ key: 'user', label: 'User email (blank = requester)' }],
    permissions: ['DeviceManagementManagedDevices.PrivilegedOperations.All', 'DeviceManagementManagedDevices.Read.All'],
    async run(ctx) {
      const email = targetEmail(ctx);
      if (ctx.dry && !G.graphEnabled) {
        ctx.log(`Would ask every Intune device of ${email} to check in`);
        return 'Sync requested for your devices. Keep them on and connected for the next 15 minutes.';
      }
      const devices = await G.userManagedDevices(email);
      if (!devices.length) throw new Error(`Intune has no managed devices for ${email}`);
      for (const d of devices) {
        ctx.log(`${ctx.dry ? 'Would sync' : 'Sync requested for'} ${d.deviceName} (${d.operatingSystem})`);
        if (!ctx.dry) await G.syncDevice(d.id);
      }
      return `Sync requested for ${devices.length} device(s). Keep them on and connected for the next 15 minutes.`;
    },
  },
  {
    id: 'leaver', name: 'Leaver: disable account', privileged: true,
    description: 'Blocks sign-in, signs the user out everywhere, removes MFA methods and (optionally) frees their licences.',
    params: [{ key: 'user', label: 'Leaver email' }, { key: 'removeLicences', label: 'Remove licences (yes/no)' }],
    permissions: ['User.EnableDisableAccount.All', 'User.RevokeSessions.All', 'UserAuthenticationMethod.ReadWrite.All', 'LicenseAssignment.ReadWrite.All'],
    async run(ctx) {
      const email = String(ctx.params.user || '').trim().toLowerCase();
      if (!email || email === ctx.requester?.email) throw new Error('Name the leaver (not yourself)');
      const u = await directoryUser(ctx, email);
      ctx.log(`Block sign-in for ${u.userPrincipalName}`); if (!ctx.dry) await G.setAccountEnabled(u.id, false);
      ctx.log('Revoke sessions'); if (!ctx.dry) await G.revokeSessions(u.id);
      ctx.log('Remove MFA methods'); if (!ctx.dry) await G.resetMfaMethods(u.id);
      if (/^(y|yes|true|1)$/i.test(String(ctx.params.removeLicences || ''))) {
        if (ctx.dry) ctx.log('Would remove all licences');
        else ctx.log(`Removed ${await G.removeAllLicenses(u.id)} licence(s)`);
      }
      run('UPDATE users SET active = 0 WHERE email = ?', email);
      return `${email} can no longer sign in.`;
    },
  },
  {
    id: 'new_starter', name: 'New starter: create account', privileged: true,
    description: 'Creates the Entra ID account with a temporary password, sets manager and department, and optionally adds groups and a licence.',
    params: [
      { key: 'displayName', label: 'Full name' }, { key: 'upn', label: 'Sign-in name (name@company.com)' },
      { key: 'department', label: 'Department' }, { key: 'jobTitle', label: 'Job title' },
      { key: 'usageLocation', label: 'Usage location (country code, e.g. SA)' },
      { key: 'groups', label: 'Group IDs (comma-separated)', fixed: true }, { key: 'sku', label: 'Licence SKU part number', fixed: true },
    ],
    permissions: ['User.ReadWrite.All', 'GroupMember.ReadWrite.All', 'LicenseAssignment.ReadWrite.All'],
    async run(ctx) {
      const p = ctx.params;
      const upn = String(p.upn || '').trim().toLowerCase();
      if (!p.displayName || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(upn)) throw new Error('Full name and a valid sign-in name are required');
      const pw = strongPassword();
      ctx.log(`Create ${upn} (${p.displayName}, ${p.department || 'no department'})`);
      let id = '(new object id)';
      if (!ctx.dry) {
        const created = await G.createUser({
          accountEnabled: true, displayName: p.displayName, mailNickname: upn.split('@')[0].replace(/[^a-z0-9._-]/g, ''),
          userPrincipalName: upn, department: p.department || undefined, jobTitle: p.jobTitle || undefined,
          usageLocation: p.usageLocation ? String(p.usageLocation).toUpperCase().slice(0, 2) : undefined,
          passwordProfile: { forceChangePasswordNextSignIn: true, password: pw },
        });
        id = created.id;
      }
      for (const gid of String(p.groups || '').split(',').map((x) => x.trim()).filter(Boolean)) {
        ctx.log(`Add to group ${gid}`); if (!ctx.dry) await G.addGroupMember(gid, id);
      }
      if (p.sku && p.usageLocation) {
        ctx.log(`Assign licence ${p.sku}`);
        if (!ctx.dry) {
          const sku = (await G.listSkus()).find((s) => s.skuPartNumber.toLowerCase() === String(p.sku).toLowerCase());
          if (sku) await G.assignLicense(id, sku.skuId); else ctx.log(`Licence ${p.sku} not found; skipped`);
        }
      }
      ctx.secret(ctx.dry ? '(dry-run: no account was created)' : pw);
      return `Account ${upn} created. Reveal the first-day password on the portal (shown once) and hand it over in person.`;
    },
  },
];

export const getRunbook = (id) => RUNBOOKS.find((r) => r.id === id) || null;

/**
 * Starts a runbook for a ticket. With requireApproval, a privileged run waits for an approver
 * (any admin other than the person starting it). Returns the run row.
 */
export function startRun({ runbookId, ticketId, params = {}, requestedBy, requireApproval = false }) {
  const rb = getRunbook(runbookId);
  if (!rb) throw new Error(`Unknown runbook ${runbookId}`);
  const needsApproval = requireApproval && rb.privileged;
  const id = Number(run(`INSERT INTO runs (ticket_id, runbook, params, status, mode, requested_by, created_at) VALUES (?,?,?,?,?,?,?)`,
    ticketId || null, rb.id, JSON.stringify(params), needsApproval ? 'awaiting_approval' : 'queued', automationMode(), requestedBy || null, now()).lastInsertRowid);
  const actor = requestedBy ? one('SELECT id, name, email FROM users WHERE id = ?', requestedBy) : 'automation';
  audit(actor, 'automation.requested', `run #${id} ${rb.id}`, { ticketId, params: redact(params) });
  if (ticketId) logActivity(ticketId, requestedBy || null, 'automation', `${rb.name} ${needsApproval ? 'requested (awaiting approval)' : 'started'}`);
  if (needsApproval) {
    const admins = all("SELECT id FROM users WHERE role = 'admin' AND active = 1 AND id != ?", requestedBy || 0).map((u) => u.id);
    if (!createChain('run', id, [{ approvers: admins, rule: 'any' }], { requestedBy })) {
      run("UPDATE runs SET status = 'failed', output = ?, finished_at = ? WHERE id = ?", 'No second administrator is available to approve this privileged action.', now(), id);
      return one('SELECT * FROM runs WHERE id = ?', id);
    }
  } else {
    setImmediate(() => execute(id).catch((e) => console.error('[automation]', e.message)));
  }
  return one('SELECT * FROM runs WHERE id = ?', id);
}

const redact = (p) => Object.fromEntries(Object.entries(p || {}).map(([k, v]) => [k, /password|secret/i.test(k) ? '***' : v]));

export async function execute(runId) {
  const r = one('SELECT * FROM runs WHERE id = ?', runId);
  if (!r || !['queued', 'awaiting_approval'].includes(r.status)) return r;
  const rb = getRunbook(r.runbook);
  const mode = automationMode();
  const dry = mode !== 'live';
  run("UPDATE runs SET status = 'running', mode = ? WHERE id = ?", mode, runId);
  const ticket = r.ticket_id ? getTicket(r.ticket_id) : null;
  const requester = ticket ? one('SELECT id, name, email FROM users WHERE id = ?', ticket.requester_id) : null;
  const lines = [];
  let secret = null;
  const ctx = {
    params: JSON.parse(r.params || '{}'), ticket, requester, dry,
    log: (l) => lines.push(`${dry ? '[dry-run] ' : ''}${l}`),
    secret: (v) => { secret = v; },
  };
  let status;
  let summary;
  try {
    summary = await rb.run(ctx);
    status = dry ? 'simulated' : 'succeeded';
  } catch (e) {
    status = 'failed';
    summary = e.message;
    lines.push(`Error: ${e.message}`);
  }
  run(`UPDATE runs SET status = ?, output = ?, secret = ?, secret_expires = ?, finished_at = ? WHERE id = ?`,
    status, lines.join('\n'), secret, secret ? new Date(Date.now() + 864e5).toISOString() : null, now(), runId);
  audit('automation', `automation.${status}`, `run #${runId} ${rb.id}`, lines.join('\n'));

  if (ticket) {
    const system = systemUser();
    addComment({ ticketId: ticket.id, authorId: system.id, isInternal: true, source: 'agent',
      body: `Automation "${rb.name}" ${status === 'failed' ? 'FAILED' : status === 'simulated' ? 'ran in dry-run mode (no changes made)' : 'completed'}.\n\n${lines.join('\n')}` }, { notify: false });
    if (status === 'failed') {
      updateTicket(ticket.id, { status: 'Open' }, null, { notify: false });
    } else {
      addComment({ ticketId: ticket.id, authorId: system.id, source: 'agent', body: summary }, { notify: true });
      run('UPDATE tickets SET automated = 1 WHERE id = ?', ticket.id);
      if (status === 'succeeded') updateTicket(ticket.id, { status: 'Resolved' }, null);
    }
  }
  const done = one('SELECT * FROM runs WHERE id = ?', runId);
  emit('run.completed', { run: done, ticket, summary });
  return done;
}

/** The "Nexus Automation" account that authors automation notes. Inactive: it cannot sign in or be assigned work. */
export function systemUser() {
  let u = one("SELECT id, name, email FROM users WHERE email = 'automation@nexus.local'");
  if (!u) {
    run("INSERT INTO users (name, email, role, department, is_system, active, created_at) VALUES ('Nexus Automation', 'automation@nexus.local', 'agent', 'IT', 1, 0, ?)", now());
    u = one("SELECT id, name, email FROM users WHERE email = 'automation@nexus.local'");
  }
  return u;
}

/** One-time reveal of a run's secret by the ticket's requester. */
export function revealSecret(runId, user) {
  const r = one('SELECT r.*, t.requester_id FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ?', runId);
  if (!r || r.requester_id !== user.id || !r.secret) return null;
  if (r.secret_expires && r.secret_expires < now()) { run('UPDATE runs SET secret = NULL WHERE id = ?', runId); return null; }
  run('UPDATE runs SET secret = NULL WHERE id = ?', runId);
  audit(user, 'automation.secret_revealed', `run #${runId}`);
  logActivity(r.ticket_id, user.id, 'automation', 'Requester revealed the one-time value');
  return r.secret;
}

export const clearExpiredSecrets = () => run('UPDATE runs SET secret = NULL WHERE secret IS NOT NULL AND secret_expires < ?', now()).changes;
export const runsForTicket = (ticketId) => all('SELECT r.*, u.name requested_by_name FROM runs r LEFT JOIN users u ON u.id = r.requested_by WHERE r.ticket_id = ? ORDER BY r.id DESC', ticketId);
