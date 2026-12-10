import { config } from './config.js';
import { app } from './app.js';
import { startImapPolling } from './inbound.js';
import { autoCloseResolved } from './tickets.js';
import { mailStatus } from './mailer.js';
import { aiEnabled } from './chatbot.js';
import { entraEnabled } from './entra.js';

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
  console.log(`  Sign-in:   ${entraEnabled ? `Microsoft Entra ID${config.entra.ssoOnly ? ' only' : ' + passwords'}` : 'passwords (set ENTRA_* for Microsoft sign-in)'}`);
  console.log(`  Chatbot:   ${aiEnabled ? `Claude (${config.ai.model})` : 'rule-based (set ANTHROPIC_API_KEY for AI)'}`);
});
