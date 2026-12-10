// Seeds demo agents, requesters, knowledge base articles and ~90 days of ticket history.
// Usage: npm run seed:demo   (safe to run once; refuses if demo data already exists)
import { one, all, run, now } from './db.js';
import { bootstrap } from './bootstrap.js';
import { hashPassword } from './auth.js';
import { createTicket, addComment, updateTicket, setSatisfaction } from './tickets.js';

bootstrap();
if (one("SELECT 1 FROM users WHERE email = 'sarah.chen@example.com'")) {
  console.log('Demo data already present. Delete data/servicedesk.db to start over.');
  process.exit(0);
}

// Deterministic PRNG so the demo looks the same every time.
let seed = 42;
const rand = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const weighted = (pairs) => { const t = pairs.reduce((a, [, w]) => a + w, 0); let r = rand() * t; for (const [v, w] of pairs) { if ((r -= w) <= 0) return v; } return pairs[0][0]; };

const DEMO_PASSWORD = 'Demo@12345';
const pw = hashPassword(DEMO_PASSWORD);
const addUser = (name, email, role, dept) => Number(run('INSERT INTO users (name, email, password_hash, role, department, created_at) VALUES (?,?,?,?,?,?)', name, email, pw, role, dept, now()).lastInsertRowid);

const agents = [
  addUser('Sarah Chen', 'sarah.chen@example.com', 'agent', 'IT'),
  addUser('Omar Haddad', 'omar.haddad@example.com', 'agent', 'IT'),
  addUser('Priya Nair', 'priya.nair@example.com', 'agent', 'IT'),
  addUser('Daniel Okafor', 'daniel.okafor@example.com', 'agent', 'IT'),
];
const depts = ['Finance', 'Sales', 'Marketing', 'HR', 'Operations', 'Engineering', 'Legal', 'Customer Success'];
const first = ['Aisha', 'Ben', 'Carla', 'David', 'Elena', 'Faisal', 'Grace', 'Hiro', 'Isabel', 'James', 'Karim', 'Lena', 'Mohammed', 'Nina', 'Oscar', 'Paula', 'Rami', 'Sofia', 'Tom', 'Usha', 'Victor', 'Wei', 'Yasmin', 'Zane'];
const last = ['Ahmed', 'Brown', 'Costa', 'Diaz', 'Evans', 'Fischer', 'Garcia', 'Hughes', 'Ito', 'Johnson', 'Khan', 'Lopez', 'Martin', 'Novak', 'Ortiz', 'Patel', 'Rossi', 'Smith', 'Tanaka', 'Usman', 'Varga', 'Wong', 'Young', 'Zimmer'];
const requesters = first.map((f, i) => addUser(`${f} ${last[i]}`, `${f.toLowerCase()}.${last[i].toLowerCase()}@example.com`, 'requester', depts[i % depts.length]));
addUser('Demo User', 'user@example.com', 'requester', 'Sales');

// Teams: head office (default calendar, Sun–Thu 08:00–17:00) and a regional team with its own hours.
const headTeam = one('SELECT id, schedule_id FROM teams WHERE is_default = 1');
const tz = one('SELECT timezone FROM schedules WHERE id = ?', headTeam.schedule_id).timezone;
run("UPDATE teams SET name = 'Head Office IT', locations = 'Head Office' WHERE id = ?", headTeam.id);
const regionalHours = Number(run("INSERT INTO schedules (name, timezone, work_days, start_time, end_time) VALUES ('Branch office hours', ?, '0,1,2,3,4,6', '07:30', '16:30')", tz).lastInsertRowid);
const regionalTeam = Number(run("INSERT INTO teams (name, description, schedule_id, locations) VALUES ('Regional IT – Branch', 'On-site support for branch offices', ?, 'Branch Office, Warehouse')", regionalHours).lastInsertRowid);
run('UPDATE users SET team_id = ? WHERE id IN (?, ?)', headTeam.id, agents[0], agents[1]);
run('UPDATE users SET team_id = ? WHERE id IN (?, ?)', regionalTeam, agents[2], agents[3]);
requesters.forEach((id, i) => run('UPDATE users SET location = ? WHERE id = ?', i % 3 === 0 ? 'Branch Office' : i % 7 === 0 ? 'Warehouse' : 'Head Office', id));
run("UPDATE users SET location = 'Head Office' WHERE email = 'user@example.com'");
const nextYear = new Date().getUTCFullYear();
run("INSERT INTO holidays (schedule_id, date, name) VALUES (?, ?, 'New Year holiday'), (?, ?, 'New Year holiday')",
  headTeam.schedule_id, `${nextYear + 1}-01-01`, regionalHours, `${nextYear + 1}-01-01`);

const cat = Object.fromEntries(all('SELECT id, name FROM categories').map((c) => [c.name, c.id]));
run('UPDATE categories SET default_assignee_id = ? WHERE name = ?', agents[3], 'Security');

// ---------------------------------------------------------------- KB
const kb = [
  ['Reset your password or unlock your account', 'Accounts & Access', 'password, locked out, forgot, reset, expired, sspr',
    `If you have forgotten your password or your account is locked after too many attempts, you can reset it yourself in about two minutes.

## Self-service reset
1. Go to the password reset portal from any device (including your phone).
2. Enter your work email address and complete the CAPTCHA.
3. Verify your identity with the authenticator app or a code sent to your registered mobile.
4. Choose a new password: at least 12 characters, not used in the last 10 changes.
5. Wait 5 minutes, then sign in. On a laptop, connect to the VPN first so Windows picks up the new password.

## Still locked out?
- Accounts unlock automatically after **15 minutes**.
- If you never registered for self-service reset, raise a ticket under **Accounts & Access** and we will verify your identity by phone.`],
  ['Connect to the company VPN', 'Network & VPN', 'vpn, remote, globalprotect, anyconnect, connect, home, tunnel',
    `The VPN is required to reach internal systems (file shares, finance apps, intranet) from outside the office.

## Connect
1. Open the **VPN client** from the system tray (Windows) or menu bar (Mac).
2. Portal address: use the default pre-configured gateway.
3. Sign in with your work email and approve the MFA prompt on your phone.

## If it will not connect
- Check you have a working internet connection (open any public website).
- Restart the VPN client: right-click the tray icon > **Exit**, then open it again.
- Hotel and guest Wi-Fi sometimes block VPNs; try your phone's hotspot.
- If you see **"Gateway not responding"**, restart your laptop.
- Still failing? Raise a ticket and include a screenshot of the error and your location.`],
  ['VPN keeps disconnecting', 'Network & VPN', 'vpn, drops, disconnect, unstable, timeout',
    `Frequent VPN drops are usually caused by unstable Wi-Fi or power-saving settings.

1. Move closer to your router or use a network cable.
2. Windows: **Settings > Power > Never sleep when plugged in**.
3. Disable "Allow the computer to turn off this device to save power" for the Wi-Fi adapter in Device Manager.
4. Make sure the VPN client is up to date (Software Center > Updates).

If drops continue more than a few times a day, raise a ticket with the times it happened.`],
  ['Set up multi-factor authentication (MFA) on a new phone', 'Accounts & Access', 'mfa, 2fa, authenticator, new phone, two factor',
    `Moving to a new phone? Set up the authenticator **before** you wipe the old one.

1. On a computer, open your account security page and sign in.
2. Choose **Add sign-in method > Authenticator app**.
3. Install the authenticator app on the new phone and scan the QR code.
4. Approve the test notification, then delete the old phone from the list.

Lost or broken your old phone? Raise a **High** priority ticket; we will verify you by video call and issue a temporary access pass.`],
  ['Outlook keeps asking for my password', 'Email & Collaboration', 'outlook, password prompt, credentials, email, mailbox',
    `Repeated password prompts usually come from stale saved credentials.

1. Close Outlook.
2. Open **Credential Manager** (Windows search) > **Windows Credentials**.
3. Remove entries starting with *MicrosoftOffice* or *ADAL*.
4. Restart Outlook and sign in once with MFA.

If your password was changed recently, make sure you are using the new one, and connect to the VPN if you are remote.`],
  ['Add a printer in the office', 'Printing', 'printer, print, add printer, queue, offline',
    `1. Connect to the office network (Wi-Fi or cable).
2. Open **Settings > Bluetooth & devices > Printers & scanners > Add device**.
3. Pick the printer named after your floor, e.g. **FL3-MFP-01**.
4. Print using **Secure Print**: release the job at any printer by tapping your badge.

**Printer shows offline?** Restart the print spooler: search *Services*, find **Print Spooler**, choose Restart. If the device itself shows an error (paper jam, toner), raise a ticket with the printer name.`],
  ['Request new software', 'Software', 'install, software, licence, license, application, adobe, visio',
    `Most standard software can be installed yourself from **Software Center** (Windows) or **Self Service** (Mac) with no ticket needed.

For anything not listed there:
1. Submit a **Service Request** under **Software**.
2. Include the product name, version, business reason and your manager's name.
3. Paid licences need manager approval; we will request it for you.

Typical turnaround is 2 business days after approval.`],
  ['Report a phishing email', 'Security', 'phishing, suspicious, scam, spam, clicked link, malware',
    `If an email looks suspicious, **do not click links or open attachments**.

## Report it
- In Outlook, select the message and click **Report > Phishing**.

## Already clicked a link or entered your password?
1. Disconnect from the network (turn off Wi-Fi) if you downloaded or opened a file.
2. Change your password immediately from another device.
3. Raise a **High** priority ticket under **Security** or tell the virtual agent; the security team will contact you within 30 minutes.

Reporting quickly is never a problem, even if it turns out to be harmless.`],
  ['Laptop is slow', 'Hardware', 'slow, performance, freeze, laptop, memory, disk full',
    `1. **Restart** — many laptops have not been rebooted in weeks; updates finish on restart.
2. Close browser tabs you are not using; each can use hundreds of MB of memory.
3. Check free disk space: you need at least 15% free. Empty Downloads and the Recycle Bin.
4. Open Task Manager (Ctrl+Shift+Esc) to see what is using CPU.

If it is still slow after a restart, raise a ticket with the laptop's asset tag (sticker underneath).`],
  ['Connect to office Wi-Fi', 'Network & VPN', 'wifi, wi-fi, wireless, network, internet, guest',
    `- **CORP**: for company laptops. Connects automatically using your device certificate.
- **GUEST**: for personal devices and visitors; ask reception for the daily code.

Laptop cannot see or join CORP?
1. Toggle Wi-Fi off and on.
2. Choose **Forget** on CORP, then reconnect.
3. Restart the laptop while plugged into a network cable so it can renew its certificate.`],
  ['Request access to a shared drive or folder', 'Accounts & Access', 'access, permission, shared drive, folder, sharepoint, denied',
    `Access to shared folders is approved by the folder owner.

1. Submit a **Service Request** under **Accounts & Access**.
2. Include the full folder path or SharePoint link, and whether you need read or edit access.
3. We will request approval from the owner and grant access once approved (usually same day).`],
  ['Set up email on your mobile phone', 'Email & Collaboration', 'mobile, phone, email, outlook app, iphone, android',
    `1. Install **Microsoft Outlook** from the App Store or Google Play.
2. Add your work email account and sign in with MFA.
3. When prompted, allow the device management profile; this protects company data only and does not give IT access to your personal content.`],
];
for (const [title, c, tags, body] of kb) {
  run('INSERT INTO kb_articles (title, body, category_id, tags, published, views, helpful, author_id, created_at, updated_at) VALUES (?,?,?,?,1,?,?,?,?,?)',
    title, body, cat[c], tags, Math.floor(rand() * 400) + 20, Math.floor(rand() * 60), agents[0], now(), now());
}

// ---------------------------------------------------------------- tickets
const templates = [
  ['Hardware', 'Incident', ['Laptop will not turn on', 'Second monitor not detected', 'Keyboard keys not working', 'Laptop battery drains very fast', 'Docking station not charging laptop', 'Laptop is very slow']],
  ['Hardware', 'Service Request', ['Request for a new headset', 'New starter laptop needed', 'Replacement charger required', 'Request additional monitor']],
  ['Software', 'Incident', ['Excel crashes when opening large files', 'Teams not loading', 'Adobe Acrobat licence expired', 'ERP client error on login']],
  ['Software', 'Service Request', ['Install Visio', 'Need Power BI Pro licence', 'Install Python for data analysis', 'Request Zoom webinar licence']],
  ['Network & VPN', 'Incident', ['VPN not connecting from home', 'VPN keeps disconnecting', 'Cannot connect to office Wi-Fi', 'Internet very slow on 3rd floor']],
  ['Accounts & Access', 'Incident', ['Account locked out', 'Forgot my password', 'MFA not working on new phone']],
  ['Accounts & Access', 'Service Request', ['Access to Finance shared drive', 'New user account for starter', 'Add me to Sales distribution list', 'SharePoint site permissions']],
  ['Email & Collaboration', 'Incident', ['Outlook keeps asking for password', 'Emails stuck in outbox', 'Calendar not syncing on phone', 'Shared mailbox not showing']],
  ['Printing', 'Incident', ['Printer on 2nd floor offline', 'Cannot add printer', 'Print jobs stuck in queue']],
  ['Security', 'Incident', ['Suspicious email received', 'I clicked a link in a phishing email', 'Lost my company phone']],
  ['Other', 'Question', ['How do I book a meeting room screen?', 'Who approves software purchases?', 'Question about equipment policy']],
];
const catWeights = [[0, 14], [1, 6], [2, 10], [3, 8], [4, 14], [5, 12], [6, 8], [7, 12], [8, 7], [9, 4], [10, 5]];
const replies = [
  'Thanks for reporting this. I am looking into it now.',
  'Could you send a screenshot of the error message, please?',
  'I have remotely checked your device and applied a fix. Can you try again?',
  'This has been approved and is now being set up for you.',
  'I have reset the configuration on our side; please restart and test.',
  'Hardware replacement has been ordered and will be at reception tomorrow.',
];
const userReplies = ['Thanks, attached the screenshot.', 'Tried again and it works now, thank you!', 'Still happening after restart.', 'That fixed it, much appreciated.'];
const notes = ['Checked logs: certificate expired on device.', 'Escalated to network team.', 'Known issue with last update; applying workaround.'];

const DAY = 864e5;
const nowMs = Date.now();
const iso = (ms) => new Date(ms).toISOString();
let count = 0;

for (let d = 90; d >= 0; d--) {
  const dayStart = nowMs - d * DAY;
  const dow = new Date(dayStart).getUTCDay();
  const weekend = dow === 5 || dow === 6; // Friday–Saturday weekend
  const n = weekend ? Math.floor(rand() * 2) : 2 + Math.floor(rand() * 5) + (dow === 0 ? 2 : 0);
  for (let i = 0; i < n; i++) {
    const hour = weekend ? 9 + Math.floor(rand() * 8) : weighted([[8, 6], [9, 12], [10, 10], [11, 8], [12, 4], [13, 6], [14, 8], [15, 7], [16, 5], [17, 2], [18, 1]]);
    const createdMs = new Date(dayStart).setUTCHours(hour, Math.floor(rand() * 60), 0, 0);
    if (createdMs > nowMs - 10 * 60000) continue;
    const [catName, type, subjects] = templates[weighted(catWeights)];
    const subject = pick(subjects);
    const priority = catName === 'Security' ? weighted([['Critical', 2], ['High', 3]]) : weighted([['Critical', 1], ['High', 6], ['Medium', 14], ['Low', 6]]);
    const source = weighted([['portal', 45], ['email', 35], ['chat', 12], ['phone', 8]]);
    const requester = pick(requesters);
    const t = createTicket({
      subject, description: `${subject}.\n\nHappened today around ${hour}:00. Please help as this is affecting my work.`,
      priority, type, categoryId: cat[catName], requesterId: requester, source, createdAt: iso(createdMs),
    }, { notify: false });
    count++;

    const ageH = (nowMs - createdMs) / 3600000;
    const slow = rand() < 0.12; // some tickets miss SLA
    const respMins = { Critical: 15, High: 40, Medium: 150, Low: 300 }[priority] * (slow ? 3 : 0.3 + rand());
    const respMs = createdMs + respMins * 60000;
    if (respMs > nowMs) continue; // still waiting for first response
    const agent = t.assignee_id;
    addComment({ ticketId: t.id, authorId: agent, body: pick(replies.slice(0, 3)), source: 'agent', createdAt: iso(respMs) }, { notify: false });
    if (rand() < 0.25) addComment({ ticketId: t.id, authorId: agent, body: pick(notes), isInternal: true, source: 'agent', createdAt: iso(respMs + 20 * 60000) }, { notify: false });

    const resHours = { Critical: 3, High: 6, Medium: 18, Low: 48 }[priority] * (slow ? 2.2 : 0.2 + rand() * 0.9);
    const resMs = createdMs + resHours * 3600000;
    if (resMs > nowMs || (ageH < 72 && rand() < 0.35)) {
      updateTicket(t.id, { status: weighted([['In Progress', 5], ['Pending', 2], ['Open', 3]]) }, agent, { notify: false, at: iso(respMs + 60000) });
      continue;
    }
    if (rand() < 0.4) addComment({ ticketId: t.id, authorId: requester, body: pick(userReplies), source, createdAt: iso((respMs + resMs) / 2) }, { notify: false });
    if (rand() < 0.5) addComment({ ticketId: t.id, authorId: agent, body: pick(replies.slice(2)), source: 'agent', createdAt: iso(resMs - 60000) }, { notify: false });
    updateTicket(t.id, { status: 'Resolved' }, agent, { notify: false, at: iso(resMs) });
    if (rand() < 0.45) {
      const r = weighted([[5, 55], [4, 28], [3, 9], [2, 5], [1, 3]]);
      setSatisfaction(t.id, slow ? Math.max(1, r - 2) : r, r >= 4 ? pick(['Quick and helpful!', 'Great service', '']) : 'Took longer than expected.');
    }
    if (nowMs - resMs > 3 * DAY) updateTicket(t.id, { status: 'Closed' }, null, { notify: false, at: iso(resMs + 3 * DAY) });
  }
}
// A few unassigned new tickets
for (const s of ['Projector in boardroom not working', 'Need access to HR system']) {
  createTicket({ subject: s, description: `${s}. Thanks.`, requesterId: pick(requesters), source: 'email', priority: 'Medium' }, { notify: false, autoAssign: false });
  count++;
}

// ---- Digital operations demo: managers, CAB, catalog requests, approvals, automation, ITIL records, assets, alerts
{
  const { seedCatalog, listItems, submitRequest } = await import('./catalog.js');
  const { decide, chainFor } = await import('./approvals.js');
  const { systemUser } = await import('./runbooks.js');
  const { saveProblem, saveChange, submitChange, setChangeStatus, syncIntune, ingestAlert } = await import('./itsm.js');
  const { triageTicket } = await import('./triage.js');
  const { wire } = await import('./wire.js');
  seedCatalog(); systemUser(); wire();
  const [sarah, omar] = agents;
  run('UPDATE users SET cab_member = 1 WHERE id IN (?, ?)', sarah, omar);
  run("UPDATE users SET cab_member = 1 WHERE role = 'admin'");
  for (const [i, r] of requesters.entries()) run('UPDATE users SET manager_id = ?, phone = ? WHERE id = ?', i % 2 ? sarah : omar, `+9665${String(10000000 + i * 7919).slice(0, 8)}`, r);
  const demoUser = one("SELECT * FROM users WHERE email = 'user@example.com'");
  run('UPDATE users SET manager_id = ? WHERE id = ?', sarah, demoUser.id);
  const u = (id) => one('SELECT * FROM users WHERE id = ?', id);
  const items = Object.fromEntries(listItems().map((i) => [i.name, i]));
  const answer = (item, overrides = {}) => Object.fromEntries(item.fields.map((f) => [f.key, overrides[f.key] ?? (f.type === 'checkbox' ? 'Yes' : f.options[0] || 'Needed for my role')]));
  const reqs = [
    ['Reset my password', requesters[3], null], ['New phone: reset MFA', requesters[5], null],
    ['Install software', requesters[1], 'approved'], ['Microsoft 365 licence', requesters[2], 'approved'],
    ['Install software', requesters[4], 'rejected'], ['New laptop or accessory', demoUser.id, null],
    ['Access to a shared mailbox or folder', requesters[6], null],
  ];
  for (const [name, who, outcome] of reqs) {
    if (!items[name]) continue;
    const t = submitRequest(items[name], u(who), answer(items[name]), { source: 'catalog' });
    count++;
    const a = chainFor('ticket', t.id).find((x) => x.status === 'pending');
    if (a && outcome) decide(a.id, outcome, u(a.approver_id), outcome === 'rejected' ? 'Please use the standard image instead' : 'Approved', 'web');
  }
  for (const t of all("SELECT id FROM tickets WHERE status IN ('New','Open','In Progress') AND triage IS NULL ORDER BY id DESC LIMIT 25")) await triageTicket(t.id);

  const admin = one("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1");
  const vpnTickets = all("SELECT id FROM tickets WHERE subject LIKE '%VPN%' ORDER BY id DESC LIMIT 4");
  const prb = saveProblem(null, { title: 'VPN disconnects every 60 minutes', description: 'Repeated VPN drops across Head Office since the gateway update.', priority: 'High',
    status: 'Known Error', workaround: 'Reconnect, or use the backup gateway profile.', root_cause: 'Idle timeout on the new gateway firmware is 60 minutes.' }, u(sarah));
  for (const t of vpnTickets) run('UPDATE tickets SET problem_id = ? WHERE id = ?', prb, t.id);
  saveProblem(null, { title: 'Outlook crashes when opening shared calendars', priority: 'Medium', status: 'Investigating' }, u(omar));
  const in3 = (d, h) => new Date(Date.now() + d * DAY + h * 3600000).toISOString();
  const chg = saveChange(null, { title: 'Raise VPN gateway idle timeout to 8 hours', change_type: 'Normal', risk: 'Medium', problem_id: prb,
    planned_start: in3(3, 2), planned_end: in3(3, 3), impact: 'VPN users reconnect once', implementation_plan: 'Change the idle timeout in the gateway policy; restart the service.',
    backout_plan: 'Restore the previous policy', test_plan: 'Stay connected for 2 hours from a test laptop' }, u(sarah));
  submitChange(chg, u(sarah));
  const chain = chainFor('change', chg).filter((x) => x.status === 'pending');
  if (chain[0]) decide(chain[0].id, 'approved', u(chain[0].approver_id), 'Low impact, out of hours', 'web');
  const fw = saveChange(null, { title: 'Core switch firmware upgrade', change_type: 'Normal', risk: 'High', planned_start: in3(9, 20), planned_end: in3(9, 23),
    implementation_plan: 'Upgrade standby, fail over, upgrade primary', backout_plan: 'Boot previous image' }, u(omar));
  submitChange(fw, u(omar));
  const std = saveChange(null, { title: 'Add floor 3 printer to print server', change_type: 'Standard', risk: 'Low', planned_start: in3(1, 1) }, u(sarah));
  submitChange(std, u(sarah)); setChangeStatus(std, 'Scheduled', u(sarah));

  const models = [['Lenovo', 'ThinkPad T14 Gen 4', 'Windows', '10.0.22631'], ['Dell', 'Latitude 7440', 'Windows', '10.0.22631'], ['Apple', 'MacBook Air M3', 'macOS', '14.5'], ['Apple', 'iPhone 15', 'iOS', '17.5'], ['Samsung', 'Galaxy S24', 'Android', '14']];
  const devices = [];
  [...requesters, demoUser.id].forEach((rid, i) => {
    const email = one('SELECT email FROM users WHERE id = ?', rid).email;
    for (const m of [models[i % 3], ...(i % 2 ? [models[3 + (i % 4 === 1 ? 0 : 1)]] : [])]) {
      devices.push({ id: `demo-${rid}-${m[1]}`, deviceName: `${m[2] === 'Windows' ? 'LT' : m[2] === 'macOS' ? 'MB' : 'PH'}-${String(1000 + devices.length)}`, userPrincipalName: email,
        manufacturer: m[0], model: m[1], operatingSystem: m[2], osVersion: m[3], serialNumber: `SN${100000 + devices.length * 37}`,
        complianceState: devices.length % 9 === 4 ? 'noncompliant' : 'compliant', lastSyncDateTime: new Date(Date.now() - (devices.length % 7) * 3600000).toISOString() });
    }
  });
  await syncIntune(null, devices);
  ingestAlert({ data: { essentials: { alertRule: 'ERP application response time > 5s', severity: 'Sev0', monitorCondition: 'Fired', monitoringService: 'Application Insights', alertTargetIDs: ['/erp-prod'] } } });
  ingestAlert({ data: { essentials: { alertRule: 'Backup job failed: FS01', severity: 'Sev3', monitorCondition: 'Fired', monitoringService: 'Log Analytics', alertTargetIDs: ['/fs01'] } } });
  ingestAlert({ data: { essentials: { alertRule: 'Backup job failed: FS01', severity: 'Sev3', monitorCondition: 'Resolved', monitoringService: 'Log Analytics', alertTargetIDs: ['/fs01'] } } });
  run('INSERT INTO report_schedules (name, recipients, frequency, weekday, hour, range_days, active, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    'Weekly IT operations summary', 'it-leads@example.com', 'weekly', 0, 8, 7, 1, admin.id, now());
  await new Promise((r) => setTimeout(r, 500)); // let dry-run automation finish
  console.log('Digital operations demo: catalog requests, approvals, automation runs, a problem, 3 changes, Intune devices and monitoring alerts.');
}

console.log(`Demo data created: ${agents.length} agents, ${requesters.length + 1} requesters, ${kb.length} articles, ${count} tickets.`);
console.log(`Sign in as agent  sarah.chen@example.com / ${DEMO_PASSWORD}`);
console.log(`Sign in as user   user@example.com / ${DEMO_PASSWORD}`);
console.log('Teams: Head Office IT (Sun–Thu 08:00–17:00) and Regional IT – Branch (Sun–Thu + Sat 07:30–16:30).');
