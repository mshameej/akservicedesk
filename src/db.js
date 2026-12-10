import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });

export const db = new DatabaseSync(process.env.DB_PATH || path.join(config.dataDir, 'servicedesk.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'requester' CHECK (role IN ('requester','agent','admin')),
  department TEXT,
  phone TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  default_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS sla_policies (
  priority TEXT PRIMARY KEY CHECK (priority IN ('Critical','High','Medium','Low')),
  response_mins INTEGER NOT NULL,
  resolution_mins INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New','Open','In Progress','Pending','Resolved','Closed')),
  priority TEXT NOT NULL DEFAULT 'Medium' CHECK (priority IN ('Critical','High','Medium','Low')),
  type TEXT NOT NULL DEFAULT 'Incident' CHECK (type IN ('Incident','Service Request','Question','Problem','Change')),
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  requester_id INTEGER NOT NULL REFERENCES users(id),
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'portal' CHECK (source IN ('portal','email','chat','phone','agent')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  first_response_at TEXT,
  resolved_at TEXT,
  closed_at TEXT,
  response_due TEXT,
  resolution_due TEXT,
  satisfaction INTEGER CHECK (satisfaction BETWEEN 1 AND 5),
  satisfaction_comment TEXT,
  email_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_id);
CREATE INDEX IF NOT EXISTS idx_tickets_requester ON tickets(requester_id);
CREATE INDEX IF NOT EXISTS idx_tickets_created ON tickets(created_at);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id INTEGER REFERENCES users(id),
  body TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'portal',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_ticket ON comments(ticket_id);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_ticket ON activity(ticket_id);

CREATE TABLE IF NOT EXISTS kb_articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  tags TEXT,
  published INTEGER NOT NULL DEFAULT 1,
  views INTEGER NOT NULL DEFAULT 0,
  helpful INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS canned_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  from_addr TEXT,
  to_addr TEXT,
  subject TEXT,
  ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  error TEXT,
  body TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
`);

// ---- v2: business-hours calendars, teams, Entra ID sign-in -------------------
db.exec(`
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL,
  work_days TEXT NOT NULL DEFAULT '0,1,2,3,4',   -- 0 = Sunday … 6 = Saturday
  start_time TEXT NOT NULL DEFAULT '08:00',
  end_time TEXT NOT NULL DEFAULT '17:00'
);
CREATE TABLE IF NOT EXISTS holidays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  date TEXT NOT NULL,                             -- YYYY-MM-DD in the calendar's time zone
  name TEXT,
  UNIQUE (schedule_id, date)
);
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
  locations TEXT,                                 -- comma-separated requester locations this team serves
  is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS oidc_states (
  state TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  next TEXT,
  created_at TEXT NOT NULL
);
`);

// Add columns to tables created by earlier versions (SQLite has no ADD COLUMN IF NOT EXISTS).
function addColumn(table, column, ddl) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
addColumn('users', 'entra_oid', 'TEXT');
addColumn('users', 'location', 'TEXT');
addColumn('users', 'team_id', 'INTEGER REFERENCES teams(id) ON DELETE SET NULL');
addColumn('tickets', 'team_id', 'INTEGER REFERENCES teams(id) ON DELETE SET NULL');
addColumn('categories', 'team_id', 'INTEGER REFERENCES teams(id) ON DELETE SET NULL');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_entra_oid ON users(entra_oid) WHERE entra_oid IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_tickets_team ON tickets(team_id);`);

// ---- v3: digital IT operations (catalog, approvals, automation, ITIL modules, channels) ---------
// Ticket sources grew (Teams, WhatsApp, monitoring, mobile, migration). SQLite cannot alter a CHECK
// constraint, so the table is rebuilt once with the wider list; column order and data are kept.
export const TICKET_SOURCES = ['portal', 'email', 'chat', 'phone', 'agent', 'teams', 'whatsapp', 'monitor', 'mobile', 'catalog', 'import'];
function widenTicketSources() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tickets'").get();
  if (!row || row.sql.includes("'whatsapp'")) return;
  const newSql = row.sql
    .replace(/CHECK \(source IN \([^)]*\)\)/, `CHECK (source IN (${TICKET_SOURCES.map((x) => `'${x}'`).join(',')}))`)
    .replace(/^CREATE TABLE "?tickets"?/, 'CREATE TABLE tickets_v3');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(newSql);
    db.exec('INSERT INTO tickets_v3 SELECT * FROM tickets');
    db.exec('DROP TABLE tickets');
    db.exec('ALTER TABLE tickets_v3 RENAME TO tickets');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
      CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_id);
      CREATE INDEX IF NOT EXISTS idx_tickets_requester ON tickets(requester_id);
      CREATE INDEX IF NOT EXISTS idx_tickets_created ON tickets(created_at);
      CREATE INDEX IF NOT EXISTS idx_tickets_team ON tickets(team_id);`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
widenTicketSources();

db.exec(`
CREATE TABLE IF NOT EXISTS catalog_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  icon TEXT NOT NULL DEFAULT 'box',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  fields TEXT NOT NULL DEFAULT '[]',          -- JSON: [{key,label,type,required,options,help}]
  approval TEXT NOT NULL DEFAULT 'none' CHECK (approval IN ('none','manager','user','manager_then_user')),
  approver_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  runbook TEXT,                               -- runbook id run after approval (optional)
  runbook_params TEXT NOT NULL DEFAULT '{}',  -- JSON: fixed parameters, e.g. {"groupId": "..."}
  priority TEXT NOT NULL DEFAULT 'Medium',
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
  change_id INTEGER REFERENCES changes(id) ON DELETE CASCADE,
  run_id INTEGER REFERENCES runs(id) ON DELETE CASCADE,
  step INTEGER NOT NULL DEFAULT 1,
  rule TEXT NOT NULL DEFAULT 'any' CHECK (rule IN ('any','all')),  -- per step: one approver suffices, or all must approve
  approver_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('waiting','pending','approved','rejected','cancelled')),
  comment TEXT,
  token TEXT NOT NULL UNIQUE,
  decided_at TEXT,
  decided_via TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approvals_approver ON approvals(approver_id, status);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  runbook TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval','queued','running','succeeded','failed','rejected','simulated')),
  mode TEXT NOT NULL DEFAULT 'dry-run',
  output TEXT,
  secret TEXT,                                -- one-time value (temporary password), shown once to the requester
  secret_expires TEXT,
  requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS problems (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Investigating','Known Error','Resolved','Closed')),
  priority TEXT NOT NULL DEFAULT 'Medium',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  root_cause TEXT,
  workaround TEXT,
  resolution TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  change_type TEXT NOT NULL DEFAULT 'Normal' CHECK (change_type IN ('Standard','Normal','Emergency')),
  risk TEXT NOT NULL DEFAULT 'Medium' CHECK (risk IN ('Low','Medium','High')),
  impact TEXT,
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Awaiting CAB','Approved','Rejected','Scheduled','In Progress','Implemented','Failed','Cancelled','Closed')),
  planned_start TEXT,
  planned_end TEXT,
  implementation_plan TEXT,
  backout_plan TEXT,
  test_plan TEXT,
  outcome TEXT,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  problem_id INTEGER REFERENCES problems(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS itsm_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('problem','change','asset')),
  record_id INTEGER NOT NULL,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_itsm_activity ON itsm_activity(kind, record_id);
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  asset_tag TEXT,
  asset_type TEXT NOT NULL DEFAULT 'Laptop',
  status TEXT NOT NULL DEFAULT 'In use' CHECK (status IN ('In use','In stock','In repair','Retired','Lost')),
  manufacturer TEXT,
  model TEXT,
  serial TEXT,
  os TEXT,
  os_version TEXT,
  compliance TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  location TEXT,
  purchase_date TEXT,
  warranty_end TEXT,
  notes TEXT,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','intune','import')),
  intune_id TEXT UNIQUE,
  last_seen TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assets_user ON assets(user_id);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  title TEXT NOT NULL,
  severity TEXT,
  state TEXT NOT NULL DEFAULT 'firing' CHECK (state IN ('firing','resolved')),
  ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_key ON alerts(alert_key, state);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
CREATE TABLE IF NOT EXISTS report_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  recipients TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  weekday INTEGER NOT NULL DEFAULT 0,          -- weekly: 0 = Sunday
  hour INTEGER NOT NULL DEFAULT 8,             -- local hour in the default calendar's time zone
  range_days INTEGER NOT NULL DEFAULT 7,
  team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_sent TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL CHECK (channel IN ('teams','whatsapp','push')),
  external_id TEXT NOT NULL,                   -- Teams user id / WhatsApp number / push endpoint
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data TEXT,                                   -- JSON: Teams conversation reference / push subscription
  last_inbound_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (channel, external_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_links_user ON channel_links(user_id, channel);
`);
addColumn('users', 'manager_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
addColumn('users', 'cab_member', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'is_system', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'catalog_item_id', 'INTEGER REFERENCES catalog_items(id) ON DELETE SET NULL');
addColumn('tickets', 'form_data', 'TEXT');
addColumn('tickets', 'approval_status', 'TEXT');
addColumn('tickets', 'problem_id', 'INTEGER REFERENCES problems(id) ON DELETE SET NULL');
addColumn('tickets', 'change_id', 'INTEGER REFERENCES changes(id) ON DELETE SET NULL');
addColumn('tickets', 'asset_id', 'INTEGER REFERENCES assets(id) ON DELETE SET NULL');
addColumn('tickets', 'triage', 'TEXT');
addColumn('tickets', 'triage_accepted', 'INTEGER');
addColumn('tickets', 'sentiment', 'TEXT');
addColumn('tickets', 'major_incident', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tickets', 'duplicate_of', 'INTEGER REFERENCES tickets(id) ON DELETE SET NULL');
addColumn('tickets', 'external_ref', 'TEXT');
addColumn('tickets', 'automated', 'INTEGER NOT NULL DEFAULT 0');
addColumn('chat_log', 'channel', "TEXT NOT NULL DEFAULT 'web'");
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_external_ref ON tickets(external_ref) WHERE external_ref IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_tickets_problem ON tickets(problem_id);
         CREATE INDEX IF NOT EXISTS idx_tickets_change ON tickets(change_id);`);

export function getSetting(key, fallback = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : fallback;
}
export function setSetting(key, value) {
  if (value === null || value === undefined) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export const now = () => new Date().toISOString();

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const one = (sql, ...p) => db.prepare(sql).get(...p);
export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);
