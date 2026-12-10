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

  // Default time zone for the first business-hours calendar and for displaying dates.
  // IANA name, e.g. Asia/Riyadh, Asia/Dubai, Europe/London.
  defaultTimezone: env.DEFAULT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',

  // Microsoft Entra ID (Azure AD / Office 365) single sign-on, OpenID Connect.
  entra: {
    tenantId: env.ENTRA_TENANT_ID || '',
    clientId: env.ENTRA_CLIENT_ID || '',
    clientSecret: env.ENTRA_CLIENT_SECRET || '',
    redirectUri: env.ENTRA_REDIRECT_URI || '',
    authority: (env.ENTRA_AUTHORITY || 'https://login.microsoftonline.com').replace(/\/$/, ''),
    graph: (env.ENTRA_GRAPH_URL || 'https://graph.microsoft.com').replace(/\/$/, ''),
    ssoOnly: (env.ENTRA_SSO_ONLY || 'false') === 'true',
    autoProvision: (env.ENTRA_AUTO_PROVISION || 'true') === 'true',
    syncRoles: (env.ENTRA_SYNC_ROLES || 'false') === 'true',
    roleAgent: env.ENTRA_ROLE_AGENT || 'ServiceDesk.Agent',
    roleAdmin: env.ENTRA_ROLE_ADMIN || 'ServiceDesk.Admin',
    locationField: env.ENTRA_LOCATION_FIELD || 'officeLocation',
  },

  // Microsoft Graph, app-only (client credentials). Used for the service desk mailbox, automation
  // runbooks and the Intune device sync. Defaults to the Entra sign-in app registration.
  graph: {
    tenantId: env.GRAPH_TENANT_ID || env.ENTRA_TENANT_ID || '',
    clientId: env.GRAPH_CLIENT_ID || env.ENTRA_CLIENT_ID || '',
    clientSecret: env.GRAPH_CLIENT_SECRET || env.ENTRA_CLIENT_SECRET || '',
    authority: (env.ENTRA_AUTHORITY || 'https://login.microsoftonline.com').replace(/\/$/, ''),
    url: (env.ENTRA_GRAPH_URL || 'https://graph.microsoft.com').replace(/\/$/, ''),
    mailbox: env.GRAPH_MAILBOX || '',                 // e.g. servicedesk@company.com
    mailPollSeconds: Number(env.GRAPH_MAIL_POLL_SECONDS || 60),
    intuneSyncHours: Number(env.INTUNE_SYNC_HOURS || 6),
  },
  // MAIL_TRANSPORT=graph sends and receives through Exchange Online (Microsoft Graph) instead of SMTP/IMAP.
  mailTransport: env.MAIL_TRANSPORT || (env.GRAPH_MAILBOX ? 'graph' : 'smtp'),

  // Microsoft Teams bot (Azure Bot Service, single-tenant app registration).
  teams: {
    appId: env.TEAMS_BOT_APP_ID || '',
    appPassword: env.TEAMS_BOT_APP_PASSWORD || '',
    tenantId: env.TEAMS_BOT_TENANT_ID || env.ENTRA_TENANT_ID || '',
    alertWebhook: env.TEAMS_ALERT_WEBHOOK_URL || '',   // Teams Workflows webhook for the agents' channel
  },

  // WhatsApp Business Platform (Cloud API).
  whatsapp: {
    token: env.WHATSAPP_TOKEN || '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    appSecret: env.WHATSAPP_APP_SECRET || '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    apiUrl: (env.WHATSAPP_API_URL || 'https://graph.facebook.com/v21.0').replace(/\/$/, ''),
    updateTemplate: env.WHATSAPP_UPDATE_TEMPLATE || '',  // approved template for updates after the 24-hour window
    templateLanguage: env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
  },

  // Monitoring alerts (Azure Monitor, Defender, Intune or any tool that can POST JSON).
  alertWebhookToken: env.ALERT_WEBHOOK_TOKEN || '',

  // Web push for the installable app. Keys are generated and stored automatically when unset.
  push: {
    publicKey: env.VAPID_PUBLIC_KEY || '',
    privateKey: env.VAPID_PRIVATE_KEY || '',
    subject: env.VAPID_SUBJECT || '',
  },

  // Automation runbooks start in dry-run (nothing is changed in Microsoft 365) until an admin switches
  // them to live under Admin > Automation. AUTOMATION_MODE sets the first-run default.
  automationMode: env.AUTOMATION_MODE === 'live' ? 'live' : 'dry-run',

  ai: {
    // The SDK reads ANTHROPIC_API_KEY (or an `ant auth login` profile) itself.
    enabled: (env.AI_ENABLED || 'auto'),
    model: env.AI_MODEL || 'claude-opus-5-5',
  },
};
