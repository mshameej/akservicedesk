// ServiceDesk Plus (Cloud, API v3) → Nexus history loader. Used by scripts/migrate-sdp.js.
// Imported tickets keep their original dates, status and conversation, carry external_ref
// "SDP-<id>" (so re-running skips what is already there) and send no email or chat messages.
import { one, all, run, tx } from './db.js';
import { findOrCreateRequester, logActivity } from './tickets.js';

const STATUS = {
  open: 'Open', 'in progress': 'In Progress', assigned: 'Open', 'on hold': 'Pending', onhold: 'Pending', pending: 'Pending',
  'waiting for user': 'Pending', resolved: 'Resolved', closed: 'Closed', canceled: 'Closed', cancelled: 'Closed', completed: 'Closed',
};
const PRIORITY = { urgent: 'Critical', critical: 'Critical', high: 'High', medium: 'Medium', normal: 'Medium', low: 'Low' };

const name = (v) => (v && typeof v === 'object' ? v.name ?? v.value ?? '' : v ?? '');
const stripHtml = (s) => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\n{3,}/g, '\n\n').trim();

/** SDP time: {value: "1700000000000", display_value} | epoch ms | ISO | "dd/MM/yyyy hh:mm AM" (SDP_DATE_ORDER=mdy for MM/dd/yyyy). */
export function sdpTime(v, order = process.env.SDP_DATE_ORDER === 'mdy' ? 'mdy' : 'dmy') {
  if (v == null || v === '') return null;
  const raw = typeof v === 'object' ? v.value ?? v.display_value : v;
  if (raw == null || raw === '' || raw === '-1') return null;
  if (/^\d{11,}$/.test(String(raw))) return new Date(Number(raw)).toISOString();
  const m = String(raw).trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const [day, month] = order === 'mdy' ? [b, a] : [a, b];
    let h = Number(m[4] || 0);
    const ap = m[7]?.toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return new Date(Date.UTC(Number(m[3]), month - 1, day, h, Number(m[5] || 0), Number(m[6] || 0))).toISOString();
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Maps an SDP v3 request object (or a CSV row normalised to the same keys) to a Nexus record. */
export function mapRequest(r) {
  const requester = r.requester || {};
  const tech = r.technician || {};
  const status = STATUS[String(name(r.status)).toLowerCase()] || 'Open';
  const created = sdpTime(r.created_time) || new Date().toISOString();
  const resolved = sdpTime(r.resolved_time) || sdpTime(r.completed_time) || (['Resolved', 'Closed'].includes(status) ? sdpTime(r.last_updated_time) || created : null);
  const type = /request/i.test(name(r.request_type)) ? 'Service Request' : 'Incident';
  return {
    ref: `SDP-${r.id}`,
    subject: String(r.subject || '(no subject)').slice(0, 200),
    description: stripHtml(r.description) || '(no description)',
    requesterEmail: String(requester.email_id || requester.email || '').trim().toLowerCase(),
    requesterName: requester.name || '',
    technicianEmail: String(tech.email_id || tech.email || '').trim().toLowerCase() || null,
    status, priority: PRIORITY[String(name(r.priority)).toLowerCase()] || 'Medium', type,
    category: name(r.category) || null, group: name(r.group) || null,
    created, resolved: ['Resolved', 'Closed'].includes(status) ? resolved : null,
    closed: status === 'Closed' ? sdpTime(r.closed_time) || resolved : null,
    resolution: stripHtml(r.resolution?.content ?? r.resolution) || null,
    notes: (r.notes || []).map((n) => ({ body: stripHtml(n.description ?? n.content), at: sdpTime(n.created_time) || created,
      byEmail: String(n.created_by?.email_id || '').toLowerCase() || null, internal: n.show_to_requester === false })).filter((n) => n.body),
    satisfaction: Number(r.satisfaction || r.rating) || null,
  };
}

const HEADER_ALIASES = {
  id: ['request id', 'requestid', 'id', 'request_id'], subject: ['subject', 'title'], description: ['description'],
  requester_name: ['requester', 'requester name', 'requested by'], requester_email: ['requester email', 'requester email id', 'email', 'requester_email'],
  status: ['request status', 'status'], priority: ['priority'], category: ['category'], group: ['group', 'support group'],
  request_type: ['request type', 'type'], technician_email: ['technician email', 'technician email id', 'technician_email'],
  created_time: ['created time', 'created date', 'created on', 'created_time'], resolved_time: ['resolved time', 'resolved date', 'resolved_time'],
  closed_time: ['completed time', 'closed time', 'completed date', 'closed_time'], resolution: ['resolution'],
};

/** RFC 4180 CSV → array of objects keyed by the header row. */
export function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let q = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

/** Turns an SDP CSV export row into the v3 request shape mapRequest() reads. */
export function csvRowToRequest(row) {
  const lower = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase().trim(), v]));
  const get = (key) => { for (const a of HEADER_ALIASES[key]) if (lower[a] != null && lower[a] !== '') return lower[a]; return ''; };
  return {
    id: get('id'), subject: get('subject'), description: get('description'),
    requester: { name: get('requester_name'), email_id: get('requester_email') || (/@/.test(get('requester_name')) ? get('requester_name') : '') },
    technician: { email_id: get('technician_email') }, status: { name: get('status') }, priority: { name: get('priority') },
    category: { name: get('category') }, group: { name: get('group') }, request_type: { name: get('request_type') },
    created_time: get('created_time'), resolved_time: get('resolved_time'), closed_time: get('closed_time'), resolution: get('resolution'),
  };
}

/**
 * Writes mapped records. Returns {imported, skipped, failed, errors}. With dryRun nothing is written.
 * No email, triage or notifications run for imported tickets.
 */
export function importRecords(records, { dryRun = false, fallbackRequester = 'migrated-user@nexus.local' } = {}) {
  const out = { imported: 0, skipped: 0, failed: 0, errors: [] };
  const catByName = Object.fromEntries(all('SELECT id, name FROM categories').map((c) => [c.name.toLowerCase(), c.id]));
  const teamByName = Object.fromEntries(all('SELECT id, name FROM teams').map((t) => [t.name.toLowerCase(), t.id]));
  const defaultTeam = one('SELECT id FROM teams WHERE is_default = 1')?.id || null;
  const staff = (email) => (email ? one("SELECT id FROM users WHERE email = ? AND role IN ('agent','admin')", email)?.id || null : null);
  for (const m of records) {
    if (one('SELECT 1 FROM tickets WHERE external_ref = ?', m.ref)) { out.skipped++; continue; }
    if (dryRun) { out.imported++; continue; }
    try {
      tx(() => {
        const requester = findOrCreateRequester(m.requesterEmail || fallbackRequester, m.requesterName || undefined);
        const id = Number(run(`INSERT INTO tickets (subject, description, status, priority, type, category_id, requester_id, assignee_id, source,
            created_at, updated_at, first_response_at, resolved_at, closed_at, team_id, external_ref, satisfaction)
            VALUES (?,?,?,?,?,?,?,?,'import',?,?,?,?,?,?,?,?)`,
        m.subject, m.description, m.status, m.priority, m.type, catByName[String(m.category || '').toLowerCase()] || null, requester.id,
        staff(m.technicianEmail), m.created, m.closed || m.resolved || m.created, m.notes[0]?.at || m.resolved || null, m.resolved, m.closed,
        teamByName[String(m.group || '').toLowerCase()] || defaultTeam, m.ref, m.satisfaction && m.satisfaction <= 5 ? m.satisfaction : null).lastInsertRowid);
        logActivity(id, null, 'created', `Imported from ServiceDesk Plus (${m.ref})`, m.created);
        for (const n of m.notes) {
          const author = staff(n.byEmail) || requester.id;
          run('INSERT INTO comments (ticket_id, author_id, body, is_internal, source, created_at) VALUES (?,?,?,?,?,?)',
            id, author, n.body, n.internal && author !== requester.id ? 1 : 0, 'agent', n.at);
        }
        if (m.resolution) {
          run('INSERT INTO comments (ticket_id, author_id, body, is_internal, source, created_at) VALUES (?,?,?,?,?,?)',
            id, staff(m.technicianEmail) || requester.id, `Resolution: ${m.resolution}`, 0, 'agent', m.resolved || m.created);
        }
      });
      out.imported++;
    } catch (e) {
      out.failed++;
      if (out.errors.length < 20) out.errors.push(`${m.ref}: ${e.message}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- SDP Cloud API v3 client
export function sdpClient({ baseUrl, token, fetchImpl = fetch }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(base)) throw new Error('SDP_BASE_URL must be the https API URL, e.g. https://sdpondemand.manageengine.com/app/<portal>/api/v3');
  const get = async (path, input) => {
    const url = `${base}${path}${input ? `?input_data=${encodeURIComponent(JSON.stringify(input))}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.manageengine.sdp.v3+json', Authorization: `Zoho-oauthtoken ${token}` } });
      if ((res.status === 429 || res.status >= 500) && attempt < 4) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); continue; }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`SDP ${res.status} on ${path}: ${JSON.stringify(body.response_status || body).slice(0, 300)}`);
      return body;
    }
  };
  return {
    /** Async iterator over full request objects (with notes), oldest first. */
    async *requests({ since = null, limit = Infinity, withNotes = true } = {}) {
      let start = 1; let n = 0;
      for (;;) {
        const listInfo = { row_count: 100, start_index: start, sort_field: 'created_time', sort_order: 'asc' };
        if (since) listInfo.search_criteria = [{ field: 'created_time', condition: 'greater than', value: String(new Date(since).getTime()) }];
        const page = await get('/requests', { list_info: listInfo });
        for (const summary of page.requests || []) {
          if (n++ >= limit) return;
          const full = (await get(`/requests/${summary.id}`)).request || summary;
          if (withNotes) full.notes = (await get(`/requests/${summary.id}/notes`, { list_info: { row_count: 100 } }).catch(() => ({}))).notes || [];
          yield full;
        }
        if (!page.list_info?.has_more_rows) return;
        start += 100;
      }
    },
  };
}
