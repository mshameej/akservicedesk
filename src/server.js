import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import './db.js';
import { bootstrap } from './bootstrap.js';
import { loadUser, requireLogin, sameOrigin, isStaff } from './auth.js';
import { esc, markdown, nl2br, fmtDate, fmtDay, timeAgo, slug, fmtMins } from './util.js';
import { chat, resetConversation, aiEnabled } from './chatbot.js';
import { searchKb } from './kb.js';
import { processInboundEmail, startImapPolling } from './inbound.js';
import { autoCloseResolved } from './tickets.js';
import { mailStatus } from './mailer.js';
import authRoutes from './routes/auth.js';
import portalRoutes from './routes/portal.js';
import agentRoutes from './routes/agent.js';
import adminRoutes from './routes/admin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
bootstrap();

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(here, '..', 'views'));
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
  next();
});
app.use('/static', express.static(path.join(here, '..', 'public'), { maxAge: '1h' }));
app.get('/static/vendor/chart.js', (req, res) => res.sendFile(path.join(here, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(loadUser);
app.use(sameOrigin);

app.locals.config = config;
app.locals.h = { esc, markdown, nl2br, fmtDate, fmtDay, timeAgo, slug, fmtMins, isStaff };
app.locals.aiEnabled = aiEnabled;
app.use((req, res, next) => { res.locals.path = req.path; res.locals.title = ''; next(); });

app.use(authRoutes);
app.use(portalRoutes);
app.use(agentRoutes);
app.use(adminRoutes);

// ------------------------------------------------------------------ JSON API
app.post('/api/chat', requireLogin, async (req, res) => {
  try {
    res.json(await chat(req.user, req.body.message));
  } catch (e) {
    console.error('[chat]', e.message);
    res.status(503).json({ reply: e.message || 'The assistant is unavailable right now.', actions: [] });
  }
});
app.post('/api/chat/reset', requireLogin, (req, res) => { resetConversation(req.user.id); res.json({ ok: true }); });
app.get('/api/kb/search', requireLogin, (req, res) => {
  res.json(searchKb(req.query.q, { limit: 5 }).map(({ id, title, excerpt, category }) => ({ id, title, excerpt, category })));
});

// Inbound email webhook. Accepts JSON or form fields from common providers:
//   {from, fromName, subject, text}  (generic)
//   sender / from, subject, body-plain / stripped-text (Mailgun-style)
app.post('/inbound/email', (req, res) => {
  if (!config.inboundWebhookToken || req.query.token !== config.inboundWebhookToken) return res.status(401).json({ error: 'Invalid token' });
  const b = req.body || {};
  const fromRaw = String(b.from || b.sender || b.From || '');
  const m = fromRaw.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>/);
  const result = processInboundEmail({
    from: m ? m[2] : fromRaw, fromName: b.fromName || (m ? m[1].trim() : undefined),
    subject: b.subject || b.Subject, text: b.text || b['body-plain'] || b['stripped-text'] || b.TextBody || '',
    messageId: b.messageId || b['Message-Id'] || b.MessageID, headers: b.headers && typeof b.headers === 'object' ? b.headers : {},
  });
  res.json(result);
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use((req, res) => res.status(404).render('error', { title: 'Page not found', message: 'The page you were looking for does not exist.' }));
app.use((err, req, res, next) => {
  console.error(err);
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).render('error', { title: 'File too large', message: 'Attachments must be 10 MB or smaller.' });
  res.status(500).render('error', { title: 'Something went wrong', message: 'An unexpected error occurred. Please try again.' });
});

// Background jobs
setInterval(() => {
  const n = autoCloseResolved();
  if (n) console.log(`[jobs] auto-closed ${n} resolved ticket(s)`);
}, 15 * 60 * 1000).unref();
const imap = startImapPolling();

app.listen(config.port, () => {
  console.log(`${config.deskName} running at ${config.baseUrl}`);
  console.log(`  Email out: ${mailStatus()}`);
  console.log(`  Email in:  ${imap ? `IMAP polling ${config.imap.host}` : 'IMAP not configured'}${config.inboundWebhookToken ? ' + webhook /inbound/email' : ''}`);
  console.log(`  Chatbot:   ${aiEnabled ? `Claude (${config.ai.model})` : 'rule-based (set ANTHROPIC_API_KEY for AI)'}`);
});
