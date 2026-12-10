// Service catalog: request types with their own form, approval rule and (optionally) a runbook
// that fulfils the request automatically once approved.
import { all, one, run, now } from './db.js';
import { createTicket, updateTicket, addComment, logActivity } from './tickets.js';
import { createChain } from './approvals.js';
import { startRun, getRunbook, systemUser } from './runbooks.js';

export const FIELD_TYPES = ['text', 'textarea', 'select', 'email', 'date', 'number', 'checkbox'];
export const APPROVAL_RULES = {
  none: 'No approval',
  manager: "Requester's manager",
  user: 'Named approver',
  manager_then_user: 'Manager, then named approver',
};
export const ITEM_ICONS = ['box', 'key', 'shield', 'users', 'mail', 'phone', 'wrench', 'star', 'bolt', 'chat', 'globe', 'list'];

const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const decorate = (i) => (i ? { ...i, fields: parse(i.fields, []), runbook_params: parse(i.runbook_params, {}) } : null);

export const listItems = ({ includeInactive = false } = {}) => all(`SELECT i.*, c.name category, tm.name team, u.name approver_name
  FROM catalog_items i LEFT JOIN categories c ON c.id = i.category_id LEFT JOIN teams tm ON tm.id = i.team_id
  LEFT JOIN users u ON u.id = i.approver_id ${includeInactive ? '' : 'WHERE i.active = 1'} ORDER BY i.sort, i.name`).map(decorate);
export const getItem = (id) => decorate(one('SELECT * FROM catalog_items WHERE id = ?', id));

const slugKey = (s, i) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || `field_${i + 1}`;

/** Parses the admin's field editor: one field per line, "Label | type | required | option1, option2". */
export function parseFieldSpec(spec) {
  return String(spec || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 20).map((line, i) => {
    const [label, type = 'text', req = '', opts = ''] = line.split('|').map((x) => x.trim());
    const t = FIELD_TYPES.includes(type.toLowerCase()) ? type.toLowerCase() : 'text';
    return {
      key: slugKey(label, i), label: label.slice(0, 120), type: t, required: /^(required|yes|y|true|\*)$/i.test(req),
      options: t === 'select' ? opts.split(',').map((o) => o.trim()).filter(Boolean).slice(0, 30) : [],
    };
  });
}
export const fieldSpec = (fields) => (fields || []).map((f) => [f.label, f.type, f.required ? 'required' : 'optional', (f.options || []).join(', ')]
  .join(' | ').replace(/\s\|\s$/, '')).join('\n');

export function saveItem(id, body) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name) throw new Error('Give the item a name.');
  const approval = APPROVAL_RULES[body.approval] ? body.approval : 'none';
  const approverId = body.approver_id ? Number(body.approver_id) : null;
  if (['user', 'manager_then_user'].includes(approval) && !approverId) throw new Error('Choose the named approver for this approval rule.');
  const runbook = body.runbook && getRunbook(body.runbook) ? body.runbook : null;
  let params = {};
  if (runbook) {
    for (const p of getRunbook(runbook).params.filter((x) => x.fixed)) {
      const v = String(body[`rp_${p.key}`] || '').trim();
      if (v) params[p.key] = v;
    }
  }
  if (body.software === 'on') params.software = true;
  const vals = [name, String(body.description || '').slice(0, 2000), ITEM_ICONS.includes(body.icon) ? body.icon : 'box',
    body.category_id || null, body.team_id || null, JSON.stringify(parseFieldSpec(body.fields)), approval, approverId, runbook,
    JSON.stringify(params), ['Critical', 'High', 'Medium', 'Low'].includes(body.priority) ? body.priority : 'Medium',
    body.active === 'on' ? 1 : 0, Number(body.sort) || 100];
  if (id) {
    run(`UPDATE catalog_items SET name=?, description=?, icon=?, category_id=?, team_id=?, fields=?, approval=?, approver_id=?, runbook=?,
         runbook_params=?, priority=?, active=?, sort=? WHERE id=?`, ...vals, id);
    return id;
  }
  return Number(run(`INSERT INTO catalog_items (name, description, icon, category_id, team_id, fields, approval, approver_id, runbook,
    runbook_params, priority, active, sort, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...vals, now()).lastInsertRowid);
}

/** Validates submitted answers against the item's form. */
export function readAnswers(item, body) {
  const answers = {};
  const errors = [];
  for (const f of item.fields) {
    let v = body[`f_${f.key}`];
    if (f.type === 'checkbox') v = v === 'on' || v === true || v === 'yes' ? 'Yes' : 'No';
    v = String(v ?? '').trim().slice(0, f.type === 'textarea' ? 4000 : 500);
    if (f.required && (!v || (f.type === 'checkbox' && v === 'No'))) errors.push(`${f.label} is required.`);
    if (v && f.type === 'email' && !/^[^@\s]+@[^@\s]+$/.test(v)) errors.push(`${f.label} must be an email address.`);
    if (v && f.type === 'select' && f.options.length && !f.options.includes(v)) errors.push(`Choose a valid option for ${f.label}.`);
    if (v && f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) errors.push(`${f.label} must be a date.`);
    if (v && f.type === 'number' && !Number.isFinite(Number(v))) errors.push(`${f.label} must be a number.`);
    answers[f.key] = v;
  }
  return { answers, errors };
}

function approversFor(item, requester) {
  const manager = requester.manager_id ? one('SELECT id FROM users WHERE id = ? AND active = 1', requester.manager_id)?.id : null;
  switch (item.approval) {
    case 'manager': return [{ approvers: [manager || item.approver_id], rule: 'any' }];
    case 'user': return [{ approvers: [item.approver_id], rule: 'any' }];
    case 'manager_then_user': return [{ approvers: [manager], rule: 'any' }, { approvers: [item.approver_id], rule: 'any' }];
    default: return [];
  }
}

// Runbook parameters: the item's fixed values, plus answers whose key matches a runbook parameter.
function runParams(item, answers) {
  const rb = getRunbook(item.runbook);
  const p = { ...item.runbook_params, _answers: answers };
  for (const def of rb?.params || []) if (!def.fixed && answers[def.key]) p[def.key] = answers[def.key];
  if (answers.user_email && !p.user) p.user = answers.user_email;
  return p;
}

/** Submits a catalog request: creates the ticket, then starts approvals or fulfilment. */
export function submitRequest(item, requester, answers, { source = 'portal', note = '' } = {}) {
  const lines = item.fields.map((f) => `${f.label}: ${answers[f.key] || '—'}`);
  const steps = approversFor(item, requester);
  const needsApproval = steps.some((s) => s.approvers.filter(Boolean).length);
  const first = item.fields.find((f) => f.type !== 'checkbox' && answers[f.key]);
  const t = createTicket({
    subject: `${item.name}${first ? `: ${answers[first.key]}` : ''}`.slice(0, 200),
    description: `${item.description ? `${item.description}\n\n` : ''}${lines.join('\n')}${note ? `\n\n${note}` : ''}`,
    type: 'Service Request', priority: item.priority, categoryId: item.category_id, teamId: item.team_id || null,
    requesterId: requester.id, source, catalogItemId: item.id, formData: answers,
    approvalStatus: needsApproval ? 'pending' : (item.approval === 'none' ? null : 'not required'),
    status: needsApproval ? 'Pending' : 'New',
  });
  if (needsApproval) {
    const n = createChain('ticket', t.id, steps, { requestedBy: requester.id });
    if (!n) {
      run("UPDATE tickets SET approval_status = 'not required', status = 'New' WHERE id = ?", t.id);
      logActivity(t.id, null, 'approval', 'No approver available (no manager on file); sent to the service desk');
    }
  }
  if ((!needsApproval || one("SELECT approval_status FROM tickets WHERE id = ?", t.id).approval_status === 'not required') && item.runbook) {
    startRun({ runbookId: item.runbook, ticketId: t.id, params: runParams(item, answers), requestedBy: requester.id });
  }
  return t;
}

/** Called when a catalog ticket's approval chain completes. */
export function onApprovalOutcome(ticketId, outcome, by, comment) {
  const t = one('SELECT * FROM tickets WHERE id = ?', ticketId);
  if (!t) return;
  const system = systemUser();
  if (outcome === 'rejected') {
    run("UPDATE tickets SET approval_status = 'rejected' WHERE id = ?", ticketId);
    addComment({ ticketId, authorId: system.id, source: 'agent', body: `Your request was not approved by ${by.name}.${comment ? `\n\nReason: ${comment}` : ''}\n\nReply to this request if you have questions.` });
    updateTicket(ticketId, { status: 'Closed' }, by.id, { notify: false });
    return;
  }
  run("UPDATE tickets SET approval_status = 'approved' WHERE id = ?", ticketId);
  updateTicket(ticketId, { status: 'Open' }, by.id, { notify: false });
  const item = t.catalog_item_id ? getItem(t.catalog_item_id) : null;
  if (item?.runbook) {
    startRun({ runbookId: item.runbook, ticketId, params: runParams(item, parse(t.form_data, {})), requestedBy: t.requester_id });
  } else {
    addComment({ ticketId, authorId: system.id, source: 'agent', body: `Approved by ${by.name}. The service desk will now fulfil your request.` });
  }
}

/** Starter catalog for a new installation (dry-run safe: group/licence IDs are left for the admin). */
export function seedCatalog() {
  if (one('SELECT 1 FROM catalog_items LIMIT 1')) return;
  const cat = (n) => one('SELECT id FROM categories WHERE name = ?', n)?.id || null;
  const items = [
    { name: 'Reset my password', icon: 'key', category_id: cat('Accounts & Access'), approval: 'none', runbook: 'password_reset', sort: 10,
      description: 'Locked out or forgot your password? Get a temporary password in minutes. You reveal it here once, then change it at sign-in.',
      fields: 'Confirm this is for your own account | checkbox | required' },
    { name: 'New phone: reset MFA', icon: 'phone', category_id: cat('Accounts & Access'), approval: 'none', runbook: 'mfa_reset', sort: 20,
      description: 'Changed or lost your phone? Clears your Microsoft Authenticator registration so you can set it up again.',
      fields: 'What happened to the old phone? | select | required | Replaced, Lost, Stolen, Reset\nConfirm this is for your own account | checkbox | required' },
    { name: 'Install software', icon: 'box', category_id: cat('Software'), approval: 'manager', runbook: 'group_add', sort: 30, software: true,
      description: 'Request an approved application. After your manager approves, Intune installs it on your device automatically.',
      fields: 'Application | select | required | Microsoft Visio, Microsoft Project, Power BI Desktop, Adobe Acrobat Pro, Zoom\nBusiness reason | textarea | required' },
    { name: 'Access to a shared mailbox or folder', icon: 'mail', category_id: cat('Accounts & Access'), approval: 'manager_then_user', sort: 40,
      description: 'Request access to a shared mailbox, SharePoint site or network folder. Your manager and the resource owner approve.',
      fields: 'Mailbox, site or folder | text | required\nAccess level | select | required | Read, Read and write, Send as\nBusiness reason | textarea | required' },
    { name: 'Microsoft 365 licence', icon: 'star', category_id: cat('Software'), approval: 'manager', runbook: 'license_assign', sort: 50,
      description: 'Request an add-on licence such as Power BI Pro or Visio.',
      fields: 'Licence | select | required | Power BI Pro, Visio Plan 2, Project Plan 3\nBusiness reason | textarea | required' },
    { name: 'New starter', icon: 'users', category_id: cat('Accounts & Access'), approval: 'user', runbook: 'new_starter', sort: 60,
      description: 'Managers: set up an account, licence and equipment for a new team member.',
      fields: 'Full name | text | required\nSign-in name | email | required\nDepartment | text | required\nJob title | text\nStart date | date | required\nLaptop needed | checkbox' },
    { name: 'Leaver', icon: 'shield', category_id: cat('Accounts & Access'), approval: 'user', runbook: 'leaver', sort: 70,
      description: 'Managers: disable the account of someone leaving and recover their licences and equipment.',
      fields: 'Leaver email | email | required\nLast working day | date | required\nRemove licences | select | required | yes, no' },
    { name: 'New laptop or accessory', icon: 'wrench', category_id: cat('Hardware'), approval: 'manager', sort: 80,
      description: 'Request a replacement laptop, monitor, headset or docking station.',
      fields: 'Item | select | required | Laptop, Monitor, Headset, Docking station, Keyboard and mouse\nReason | textarea | required' },
  ];
  const admin = one("SELECT id FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1");
  for (const it of items) {
    const fields = parseFieldSpec(it.fields);
    // Map well-known answers onto runbook parameters.
    for (const f of fields) {
      if (f.label === 'Sign-in name') f.key = 'upn';
      if (f.label === 'Full name') f.key = 'displayName';
      if (f.label === 'Department') f.key = 'department';
      if (f.label === 'Job title') f.key = 'jobTitle';
      if (f.label === 'Leaver email') f.key = 'user';
      if (f.label === 'Remove licences') f.key = 'removeLicences';
    }
    run(`INSERT INTO catalog_items (name, description, icon, category_id, fields, approval, approver_id, runbook, runbook_params, priority, active, sort, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)`, it.name, it.description, it.icon, it.category_id, JSON.stringify(fields), it.approval,
    ['user', 'manager_then_user'].includes(it.approval) || it.approval === 'manager' ? admin?.id || null : null,
    it.runbook || null, JSON.stringify(it.software ? { software: true } : {}), 'Medium', it.sort, now());
  }
}

/** A ticket's catalog answers keyed by the field labels, for display. */
export function formRows(t) {
  const answers = parse(t?.form_data, null);
  if (!answers) return null;
  const item = t.catalog_item_id ? getItem(t.catalog_item_id) : null;
  const label = Object.fromEntries((item?.fields || []).map((f) => [f.key, f.label]));
  return Object.fromEntries(Object.entries(answers).map(([k, v]) => [label[k] || k.replace(/_/g, ' '), v]));
}
