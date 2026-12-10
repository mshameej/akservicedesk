# Nexus · IT Service Desk

![Live dashboard](docs/screenshots/dashboard.png)

**Nexus** is a self-hosted service desk for receiving, acknowledging and resolving end-user requests through a **web portal**, **email**, **Microsoft Teams**, **WhatsApp**, an installable **mobile app** and an **AI chatbot**, with a service catalog and approvals, automation runbooks for Microsoft 365, AI triage, problem and change management, an asset register synced from Intune, monitoring alerts, SLA tracking, dashboards, KPIs and scheduled reports.

Built with Node.js 22, Express and SQLite (built into Node), so there is no separate database server to run.

## Features

**Your brand**
- Company logo, product name, tagline and colours set in **Admin → Branding**, with a live preview; used on every page, the sign-in screen and in emails

**Sign-in**
- **Microsoft Entra ID (Office 365) single sign-on**; profile, department and office location come from Microsoft 365
- Optional Microsoft-only mode, auto-provisioning, and roles from Entra app roles

**End-user portal**
- Submit requests with category, impact and attachments; knowledge-base articles are suggested while typing
- Track "My requests", reply, attach files, close a request, and rate the service (1–5 CSAT)
- Searchable knowledge base with "was this helpful?" feedback
- **Virtual agent chat** on every page: answers from the knowledge base, raises tickets, checks status, and adds updates to existing tickets

**Email channel**
- New emails become tickets automatically; the sender gets an acknowledgement with a reference (`[SD-1042]`)
- Replies containing the reference are threaded onto the ticket (quoted history is stripped), and a reply reopens a resolved ticket
- Notifications to requesters (reply, resolved + feedback link) and to agents (assigned, customer replied)
- Mail-loop protection (auto-replies, bounces and duplicate messages are ignored)
- Inbound via IMAP polling **or** a webhook for inbound-parse services; outbound via SMTP

**Agent console**
- **Live dashboard** (refreshes every minute): open backlog with its 30-day trend and priority split, KPI tiles with change against the previous 30 days and sparklines, created vs resolved, backlog age, a status board for each team (open now/closed, overdue, unassigned, SLA meters), agent workload, top categories and a live activity feed
- **Wall display** mode for a TV in the IT office
- Queues (mine / unassigned / open / overdue / resolved / all), filters, sorting, search, bulk updates
- Ticket view: public replies and internal notes, canned responses, suggested KB articles, requester history, SLA timers and an activity log
- **AI "Draft with AI"** reply and ticket summary (needs an API key)
- Log phone or walk-up tickets on behalf of users; turn a resolved ticket into a KB article

**SLA & routing**
- Response and resolution targets per priority (editable), counted in **business hours** (default Sunday–Thursday, 08:00–17:00) with public holidays
- **Regional IT teams**, each with its own working hours, agents and locations served
- Routing by requester location, then category, then the default team; auto-assignment to the category's default owner, otherwise load-balanced round-robin across the team
- Auto-close of resolved tickets after N days

**Reports**
- Any date range (7 d / 30 d / 90 d / 12 months / custom)
- KPIs: volume, backlog, first response and resolution times, SLA compliance, first-contact resolution, CSAT
- Charts: trend, category, priority, channel, backlog age, SLA by priority, weekday × hour heatmap
- Agent and team performance tables, departments and types
- Export to CSV (opens in Excel) and Print / Save as PDF

**Digital operations** (see the section below)
- **Service catalog** with per-item forms, manager / named / two-step approvals, and optional automatic fulfilment
- **Approvals** from the portal, email link or a Teams card; one rejection stops the chain
- **Automation runbooks** through Microsoft Graph: password reset (one-time reveal on the portal), MFA reset, group access / software, M365 licence, Intune device sync, new starter, leaver. Dry-run until an admin switches to live; privileged runs started by an agent need a second admin
- **AI triage** of every new ticket: category, priority, team, sentiment, likely duplicates and clusters (Claude, or rules without a key)
- **Teams bot** and **WhatsApp** channel using the same virtual agent; **PWA** with push notifications
- **Problems** (known errors, resolve linked incidents together), **changes** with a CAB and a change calendar, **assets** with Intune sync, **monitoring alerts** that open incidents and **major incidents** announced on the portal and in chat
- **KPI page** for the programme targets, **scheduled report emails**, **audit log** with CSV export, and a **ServiceDesk Plus history loader**

**Administration**: users and roles (requester / agent / admin), teams and regions, business-hours calendars and holidays, categories and routing, SLA targets, canned responses, and an email log with an inbound-email simulator.

## Screenshots

| Sign-in | Help Centre |
|---|---|
| ![Sign-in](docs/screenshots/login.png) | ![Help Centre](docs/screenshots/portal.png) |
| **Service catalog** | **Approval** |
| ![Catalog](docs/screenshots/ops-portal-catalog.png) | ![Approval](docs/screenshots/ops-approval.png) |
| **Digital operations KPIs** | **Assets (Intune)** |
| ![KPIs](docs/screenshots/ops-kpis.png) | ![Assets](docs/screenshots/ops-assets.png) |
| **Changes & CAB** | **Integrations** |
| ![Changes](docs/screenshots/ops-changes.png) | ![Integrations](docs/screenshots/ops-integrations.png) |
| **Teams & regions** | **Business hours** |
| ![Teams](docs/screenshots/teams.png) | ![Business hours](docs/screenshots/hours.png) |

## Quick start

```bash
npm install
```

```bash
cp .env.example .env
```

Edit `.env` (at least `COMPANY_NAME`, `BASE_URL` and `ADMIN_PASSWORD`). To load demo data (agents, users, KB articles, 90 days of tickets):

```bash
npm run seed:demo
```

```bash
npm start
```

Open http://localhost:3000. Demo sign-ins after seeding:

| Role | Email | Password |
|---|---|---|
| Admin | `admin@example.com` | your `ADMIN_PASSWORD` (or the one printed on first start) |
| Agent | `sarah.chen@example.com` | `Demo@12345` |
| End user | `user@example.com` | `Demo@12345` |

For production, start from an empty database (skip `seed:demo`). Delete `data/servicedesk.db` to reset.

Run the tests:

```bash
npm test
```

## Configuration

All settings are environment variables; see `.env.example` for the full list.

### Branding: name, logo and colours

Open **Admin → Branding** to:

- upload your **company logo** (PNG, SVG, JPG or WebP, up to 2 MB; a transparent PNG at least 400 px wide looks best, and emails can only show PNG/JPG/WebP);
- set the **service desk name** (default *Nexus*), tagline, company name and the Help Centre welcome message;
- choose the **accent** and **sidebar** colours; the page warns if white text on the accent colour would be hard to read.

Changes apply immediately for everyone. Charts keep their own colour-blind-safe palette whatever brand colour you choose. `COMPANY_NAME` and `DESK_NAME` in `.env` are only first-run defaults.

![Branding settings](docs/screenshots/branding.png)

### Microsoft Entra ID (Office 365) sign-in

Staff sign in with their company Microsoft account; their name, email, department, phone and office location are taken from Microsoft 365 at each sign-in.

1. In the Azure portal open **Microsoft Entra ID → App registrations → New registration**.
   - Name: `IT Service Desk`; supported account types: **Accounts in this organizational directory only**.
   - Redirect URI: platform **Web**, `https://<your BASE_URL>/auth/entra/callback` (for local testing `http://localhost:3000/auth/entra/callback`).
2. Copy the **Application (client) ID** and **Directory (tenant) ID** into `ENTRA_CLIENT_ID` and `ENTRA_TENANT_ID`.
3. **Certificates & secrets → New client secret**; put the secret's *Value* in `ENTRA_CLIENT_SECRET`. Note its expiry date and renew it before then.
4. **API permissions**: the default delegated Microsoft Graph `User.Read` is all that is needed. Grant admin consent so staff don't see a consent prompt.
5. Restart the app. The sign-in page shows **Sign in with Microsoft**.

Options:

- `ENTRA_SSO_ONLY=true` hides the password form and closes self-registration. Administrators can still use a password at `/login?local=1` as a break-glass route if Microsoft sign-in is unavailable.
- `ENTRA_AUTO_PROVISION=true` (default) creates a requester account on first sign-in. Set it to `false` to admit only people an admin has already added under **Admin → Users** (matched by email).
- **Roles from Entra (optional)**: under **App roles** create `ServiceDesk.Agent` and `ServiceDesk.Admin` (allowed member types: Users/Groups), assign people or groups under **Enterprise applications → IT Service Desk → Users and groups**, and set `ENTRA_SYNC_ROLES=true`. Roles are then updated at each sign-in. Otherwise manage roles under **Admin → Users**.
- Only accounts from your tenant are accepted (the token's tenant, audience, issuer, nonce and expiry are checked; the sign-in uses PKCE and a browser-bound state).

### Business hours and regional teams

SLA response and resolution targets count **working time only**, on the calendar of the team that owns the ticket. Out-of-hours tickets start counting at the next opening; weekends and public holidays are skipped.

- **Admin → Business hours**: the default calendar is **Sunday–Thursday, 08:00–17:00**. Set its time zone (for example `Asia/Riyadh`, `Asia/Dubai`, `Asia/Kolkata`), add more calendars, and add public holidays and closures (single days or ranges).
- **Admin → Teams & regions**: create a team for each regional IT group, choose its calendar, its agents and the **locations it serves** (for example `Jeddah Branch, Warehouse`).
- **Routing**: a new ticket goes to the team serving the requester's location (from Microsoft 365 *Office location*, the Users page, or the request form); otherwise to the team set on its category (**Settings & SLA**); otherwise to the default team. It is then assigned to the least-busy agent in that team.
- Agents see a **My team** queue, can move tickets between teams (due dates are recalculated on the new team's hours), and **Reports** include a per-team performance table.
- `DEFAULT_TIMEZONE` sets the time zone for the first calendar and for dates shown in the app.

### Email

1. **Outgoing**: set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM` (for example, Microsoft 365: `smtp.office365.com:587`). Until SMTP is set, emails are not sent but are recorded under **Admin → Email log**.
2. **Incoming, option A (IMAP)**: create a mailbox such as `servicedesk@yourcompany.com` and set the `IMAP_*` variables. Unread messages are imported every `IMAP_POLL_SECONDS` and marked as read.
3. **Incoming, option B (webhook)**: set `INBOUND_WEBHOOK_TOKEN` and point your provider's inbound-parse webhook at `https://<host>/inbound/email?token=<token>`. It accepts generic JSON (`from`, `subject`, `text`) and Mailgun/Postmark-style fields.

Microsoft 365 and Gmail usually require an app password, or OAuth, for IMAP and SMTP. Check what your tenant allows.

### AI chatbot and agent assist

Set `ANTHROPIC_API_KEY` (from https://console.anthropic.com). The chatbot then uses Claude with tools that work on this application's own data: knowledge-base search, ticket creation, ticket status, and adding a comment. It runs at low effort for fast replies, with Anthropic's server-side refusal fallback enabled. Without a key, or if the API is unreachable, the widget falls back automatically to a built-in rule-based assistant (KB search, raise a ticket, ticket status), so the chat always works.

Agents get a **✨ Draft with AI** button on tickets that writes a suggested reply plus a one-line summary for the agent to review.

### Digital operations

All of these work out of the box in a safe mode and switch on as you add credentials. **Admin → Integrations** shows what is connected and the URLs to register.

**One app registration for Microsoft Graph.** Use the Entra sign-in app or a separate one (`GRAPH_*`), add a client secret, grant these **application** permissions and give admin consent. Only add what you use:

| Feature | Graph application permissions |
|---|---|
| Service desk mailbox (`GRAPH_MAILBOX`) | `Mail.ReadWrite`, `Mail.Send` (limit to the one mailbox with an Exchange application access policy) |
| Users and managers | `User.Read.All` |
| Password reset runbook | `User-PasswordProfile.ReadWrite.All`, `User.RevokeSessions.All` |
| MFA reset runbook | `UserAuthenticationMethod.ReadWrite.All` |
| Group access / software runbook | `GroupMember.ReadWrite.All`, `Group.Read.All` |
| Licence runbook | `LicenseAssignment.ReadWrite.All`, `Organization.Read.All` |
| New starter / leaver | `User.ReadWrite.All`, `User.EnableDisableAccount.All` (and the above) |
| Intune assets and device sync | `DeviceManagementManagedDevices.Read.All`, `DeviceManagementManagedDevices.PrivilegedOperations.All` |

Password changes by an app also need the app's service principal to hold the **User Administrator** (or Helpdesk Administrator) directory role. Use **Test connection and permissions** on the Integrations page to check.

**Automation safety.** Runbooks run in **dry-run** (they log what they would do) until Graph is configured and an admin types `LIVE` under **Admin → Automation**. Catalog runbooks run once the item's approvals are complete; a privileged runbook started by an agent waits for a second administrator. Temporary passwords are shown once on the requester's portal page for 24 hours and are never sent by email, Teams or WhatsApp. Everything is recorded in **Admin → Audit log**.

**Service catalog.** Eight starter items are created on first run (password reset, MFA reset, software, shared mailbox access, licence, new starter, leaver, hardware). Edit them under **Admin → Service catalog**: form fields are one per line (`Label | type | required | options`), approval can be the requester's manager (from Entra ID, or set under Users), a named approver, or both in sequence. For "group per option" items, map answers to group IDs, e.g. `Finance share=<group id>; HR share=<group id>`.

**Microsoft Teams.** Create an **Azure Bot** (single tenant) using an app registration, set `TEAMS_BOT_APP_ID`, `TEAMS_BOT_APP_PASSWORD` and the messaging endpoint `https://<host>/api/teams/messages`, then download the app package from **Admin → Integrations** and upload it in the Teams admin centre. Employees chat with the virtual agent, get ticket updates, and approvers approve or reject from an Adaptive Card. For agent alerts (critical tickets, SLA breaches, monitoring), create a Teams Workflows "post to a channel when a webhook request is received" flow and put its URL in `TEAMS_ALERT_WEBHOOK_URL`.

**WhatsApp.** In a Meta Business app with the WhatsApp product, set `WHATSAPP_TOKEN` (a system-user token), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` and a `WHATSAPP_VERIFY_TOKEN` of your choice; register `https://<host>/api/whatsapp/webhook` and subscribe to `messages`. People are recognised by the mobile number on their profile (from Entra ID or **Admin → Users**); unknown numbers are asked to use the portal. Updates more than 24 hours after a user's last message need an approved template (`WHATSAPP_UPDATE_TEMPLATE`, one body parameter).

**Mobile app.** The portal installs as an app ("Install app" in the browser or Add to Home Screen). Tap the bell to turn on push notifications. Push keys are generated automatically.

**Monitoring.** Set `ALERT_WEBHOOK_TOKEN` and add `https://<host>/inbound/alerts?token=<token>` as a webhook in an Azure Monitor action group (enable the common alert schema), or post any JSON with `title`, `severity` and `status`. Each alert opens one incident; repeats update it, a clear adds a note, and critical alerts become **major incidents**, shown as a banner on the portal and mentioned by the virtual agent.

**KPIs and reports.** **KPIs** in the agent console measures the programme targets (self-resolution, automated fulfilment, SLA, MTTR against a baseline, CSAT, digital-channel share, triage accuracy). Record your ServiceDesk Plus baselines there before go-live. **Admin → Scheduled reports** emails a daily, weekly or monthly summary.

**Migrating from ServiceDesk Plus.** Load history so reports and KPIs have a baseline. Imports keep original dates, status and notes, send no emails, and can be re-run safely:

```bash
npm run migrate:sdp -- --csv requests.csv --dry-run
```

```bash
SDP_BASE_URL=https://sdpondemand.manageengine.com/app/<portal>/api/v3 SDP_TOKEN=<token> npm run migrate:sdp -- --since 2024-01-01
```

### Deployment

```bash
docker compose up -d --build
```

Data (database and attachments) lives in `./data`; back up that folder. Put the app behind HTTPS (for example nginx, Caddy, or your load balancer) and set `SECURE_COOKIES=true` and `BASE_URL=https://...`.

## Security notes

- Passwords are hashed with scrypt; session cookies are HttpOnly and SameSite=Lax; state-changing requests must come from the same origin; there is a strict Content-Security-Policy and login rate limiting.
- Requesters can only see their own tickets and never see internal notes or their attachments; attachments are served only to authorised users, and executable file types are rejected.
- CSV exports neutralise spreadsheet formulas.
- Microsoft Entra ID sign-in uses the authorization-code flow with PKCE and a client secret; see the section above.
- Teams requests are verified against the Bot Framework signing keys, audience and service URL; WhatsApp webhooks against the app secret's HMAC signature; the alert webhook needs its token.
- Automation is dry-run by default, privileged runs need a second admin, temporary passwords are revealed once and expire after 24 hours, and an audit log records sign-ins, approvals, automation and configuration changes.

## Project layout

```
src/
  app.js           app setup, JSON API, inbound webhook
  server.js        starts the server and background jobs
  entra.js         Microsoft Entra ID sign-in (OIDC + PKCE, Graph profile)
  businessHours.js working-hours calendars, holidays, team routing
  branding.js      name, logo and colours (Admin → Branding)
  icons.js         line-icon set used by the templates
  tickets.js       ticket lifecycle, SLA, assignment, notifications
  inbound.js       email → ticket (IMAP poller and parser)
  mailer.js        outgoing email templates and SMTP
  chatbot.js       virtual agent (Claude + tools, rule-based fallback), AI reply drafts
  reports.js       KPI and report queries, CSV export
  kb.js            knowledge-base search
  graph.js         Microsoft Graph app-only client (mail, directory, Intune)
  catalog.js       service catalog and request submission
  approvals.js     approval chains (catalog, CAB, privileged automation)
  runbooks.js      automation runbooks, dry-run / live, one-time secrets
  triage.js        AI and rule-based triage, duplicates and clusters
  itsm.js          problems, changes, assets + Intune sync, monitoring alerts
  teams.js         Teams bot (Bot Framework), Adaptive Cards, app package
  whatsapp.js      WhatsApp Cloud API channel
  push.js          web push for the installable app
  wire.js          event wiring: notifications across channels, SLA alerts
  reportJobs.js    scheduled report emails
  migrate.js       ServiceDesk Plus import (scripts/migrate-sdp.js)
  audit.js         audit log
  routes/          auth, portal, agent, admin pages
views/             EJS templates
public/            CSS and browser scripts (chat widget, charts)
test/              unit tests (node --test)
```
