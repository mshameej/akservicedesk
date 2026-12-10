import { config } from './config.js';
import { app } from './app.js';
import { startImapPolling, startGraphMailPolling } from './inbound.js';
import { checkSlaBreaches } from './wire.js';
import { runDueReports } from './reportJobs.js';
import { clearExpiredSecrets } from './runbooks.js';
import { syncIntune } from './itsm.js';
import { graphEnabled } from './graph.js';
import { setSetting } from './db.js';
import { teamsEnabled } from './teams.js';
import { whatsappEnabled } from './whatsapp.js';
import { autoCloseResolved } from './tickets.js';
import { mailStatus } from './mailer.js';
import { aiEnabled } from './chatbot.js';
import { entraEnabled } from './entra.js';

// Background jobs
setInterval(() => {
  const n = autoCloseResolved();
  if (n) console.log(`[jobs] auto-closed ${n} resolved ticket(s)`);
}, 15 * 60 * 1000).unref();
const imap = config.mailTransport === 'graph' ? false : startImapPolling();
const graphMailOn = startGraphMailPolling();
const every = (mins, fn, label) => setInterval(async () => {
  try { const n = await fn(); if (n) console.log(`[jobs] ${label}: ${typeof n === 'object' ? JSON.stringify(n) : n}`); } catch (e) { console.error(`[jobs] ${label} failed:`, e.message); }
}, mins * 60 * 1000).unref();
every(5, checkSlaBreaches, 'SLA breach alerts');
every(10, runDueReports, 'scheduled reports');
every(60, clearExpiredSecrets, 'expired one-time values cleared');
if (graphEnabled && config.graph.intuneSyncHours > 0) {
  every(config.graph.intuneSyncHours * 60, async () => { const r = await syncIntune(); setSetting('intune.last_sync', new Date().toISOString()); return r; }, 'Intune sync');
}

app.listen(config.port, () => {
  console.log(`${config.deskName} running at ${config.baseUrl}`);
  console.log(`  Email out: ${mailStatus()}`);
  console.log(`  Email in:  ${graphMailOn ? `Microsoft Graph (${config.graph.mailbox})` : imap ? `IMAP polling ${config.imap.host}` : 'not configured'}${config.inboundWebhookToken ? ' + webhook /inbound/email' : ''}`);
  console.log(`  Teams:     ${teamsEnabled ? 'bot at /api/teams/messages' : 'not configured (TEAMS_BOT_*)'}${config.teams.alertWebhook ? ' + channel alerts' : ''}`);
  console.log(`  WhatsApp:  ${whatsappEnabled ? 'webhook at /api/whatsapp/webhook' : 'not configured (WHATSAPP_*)'}`);
  console.log(`  Graph:     ${graphEnabled ? 'app-only access configured' : 'not configured (automation runs in dry-run)'}`);
  console.log(`  Sign-in:   ${entraEnabled ? `Microsoft Entra ID${config.entra.ssoOnly ? ' only' : ' + passwords'}` : 'passwords (set ENTRA_* for Microsoft sign-in)'}`);
  console.log(`  Chatbot:   ${aiEnabled ? `Claude (${config.ai.model})` : 'rule-based (set ANTHROPIC_API_KEY for AI)'}`);
});
