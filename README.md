# IT Service Desk

A self-hosted service desk for receiving, acknowledging and resolving end-user requests through a **web portal**, **email** and an **AI chatbot**, with SLA tracking, an agent console, a knowledge base, and dashboards and reports.

Built with Node.js 22, Express and SQLite (built into Node), so there is no separate database server to run.

## Features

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
- Dashboard: live KPIs, created-vs-resolved trend, backlog, "my tickets" and SLA breaches
- Queues (mine / unassigned / open / overdue / resolved / all), filters, sorting, search, bulk updates
- Ticket view: public replies and internal notes, canned responses, suggested KB articles, requester history, SLA timers and an activity log
- **AI "Draft with AI"** reply and ticket summary (needs an API key)
- Log phone or walk-up tickets on behalf of users; turn a resolved ticket into a KB article

**SLA & routing**
- Response and resolution targets per priority (editable)
- Auto-assignment: the category's default owner, otherwise load-balanced round-robin across agents
- Auto-close of resolved tickets after N days

**Reports**
- Any date range (7 d / 30 d / 90 d / 12 months / custom)
- KPIs: volume, backlog, first response and resolution times, SLA compliance, first-contact resolution, CSAT
- Charts: trend, category, priority, channel, backlog age, SLA by priority, weekday × hour heatmap
- Agent performance table, departments and types
- Export to CSV (opens in Excel) and Print / Save as PDF

**Administration**: users and roles (requester / agent / admin), categories and routing, SLA targets, canned responses, and an email log with an inbound-email simulator.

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

### Email

1. **Outgoing**: set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM` (for example, Microsoft 365: `smtp.office365.com:587`). Until SMTP is set, emails are not sent but are recorded under **Admin → Email log**.
2. **Incoming, option A (IMAP)**: create a mailbox such as `servicedesk@yourcompany.com` and set the `IMAP_*` variables. Unread messages are imported every `IMAP_POLL_SECONDS` and marked as read.
3. **Incoming, option B (webhook)**: set `INBOUND_WEBHOOK_TOKEN` and point your provider's inbound-parse webhook at `https://<host>/inbound/email?token=<token>`. It accepts generic JSON (`from`, `subject`, `text`) and Mailgun/Postmark-style fields.

Microsoft 365 and Gmail usually require an app password, or OAuth, for IMAP and SMTP. Check what your tenant allows.

### AI chatbot and agent assist

Set `ANTHROPIC_API_KEY` (from https://console.anthropic.com). The chatbot then uses Claude with tools that work on this application's own data: knowledge-base search, ticket creation, ticket status, and adding a comment. It runs at low effort for fast replies, with Anthropic's server-side refusal fallback enabled. Without a key, or if the API is unreachable, the widget falls back automatically to a built-in rule-based assistant (KB search, raise a ticket, ticket status), so the chat always works.

Agents get a **✨ Draft with AI** button on tickets that writes a suggested reply plus a one-line summary for the agent to review.

### Deployment

```bash
docker compose up -d --build
```

Data (database and attachments) lives in `./data`; back up that folder. Put the app behind HTTPS (for example nginx, Caddy, or your load balancer) and set `SECURE_COOKIES=true` and `BASE_URL=https://...`.

## Security notes

- Passwords are hashed with scrypt; session cookies are HttpOnly and SameSite=Lax; state-changing requests must come from the same origin; there is a strict Content-Security-Policy and login rate limiting.
- Requesters can only see their own tickets and never see internal notes or their attachments; attachments are served only to authorised users, and executable file types are rejected.
- CSV exports neutralise spreadsheet formulas.
- Single sign-on (Microsoft Entra ID / Google) is not included yet; it is a natural next step for a company rollout.

## Project layout

```
src/
  server.js        app setup, JSON API, inbound webhook, background jobs
  tickets.js       ticket lifecycle, SLA, assignment, notifications
  inbound.js       email → ticket (IMAP poller and parser)
  mailer.js        outgoing email templates and SMTP
  chatbot.js       virtual agent (Claude + tools, rule-based fallback), AI reply drafts
  reports.js       KPI and report queries, CSV export
  kb.js            knowledge-base search
  routes/          auth, portal, agent, admin pages
views/             EJS templates
public/            CSS and browser scripts (chat widget, charts)
test/              unit tests (node --test)
```
