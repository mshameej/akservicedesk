// Central configuration, read from environment variables (see .env.example).
const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  baseUrl: (env.BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  companyName: env.COMPANY_NAME || 'Acme Corp',
  deskName: env.DESK_NAME || 'IT Service Desk',
  dataDir: env.DATA_DIR || 'data',
  ticketPrefix: env.TICKET_PREFIX || 'SD',
  allowSelfRegistration: (env.ALLOW_SELF_REGISTRATION || 'true') === 'true',
  autoCloseDays: Number(env.AUTO_CLOSE_DAYS || 3),
  secureCookies: (env.SECURE_COOKIES || 'false') === 'true',

  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT || 587),
    secure: (env.SMTP_SECURE || 'false') === 'true',
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || 'IT Service Desk <servicedesk@example.com>',
  },
  imap: {
    host: env.IMAP_HOST || '',
    port: Number(env.IMAP_PORT || 993),
    secure: (env.IMAP_SECURE || 'true') === 'true',
    user: env.IMAP_USER || '',
    pass: env.IMAP_PASS || '',
    mailbox: env.IMAP_MAILBOX || 'INBOX',
    pollSeconds: Number(env.IMAP_POLL_SECONDS || 60),
  },
  // Shared secret for the inbound-email webhook (for SendGrid/Mailgun/Postmark-style
  // inbound parse services). Leave empty to disable the webhook.
  inboundWebhookToken: env.INBOUND_WEBHOOK_TOKEN || '',

  ai: {
    // The SDK reads ANTHROPIC_API_KEY (or an `ant auth login` profile) itself.
    enabled: (env.AI_ENABLED || 'auto'),
    model: env.AI_MODEL || 'claude-opus-5-5',
  },
};
