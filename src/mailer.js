import nodemailer from 'nodemailer';
import { config } from './config.js';
import { run, now } from './db.js';
import { graphEnabled, sendMailGraph } from './graph.js';

const smtpConfigured = !!config.smtp.host;
// Exchange Online through Microsoft Graph (Exchange no longer accepts basic authentication).
export const graphMail = config.mailTransport === 'graph' && graphEnabled && !!config.graph.mailbox;

const transport = smtpConfigured
  ? nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    })
  // No SMTP configured: messages are rendered but not sent; they still appear
  // in Admin > Email log so the workflow can be tested end to end.
  : nodemailer.createTransport({ jsonTransport: true });

export const mailStatus = () => (graphMail ? `Microsoft Graph (${config.graph.mailbox})`
  : smtpConfigured ? `SMTP ${config.smtp.host}` : 'Not configured (emails logged only)');

import { brand } from './branding.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderEmail({ heading, intro, body, ticket, cta }) {
  const b = brand();
  // Outlook and Gmail don't show SVG images, so emails use only a bitmap logo.
  const logo = b.hasLogo && !b.logo.endsWith('.svg') ? `${config.baseUrl}${b.logoUrl}` : null;
  const rows = ticket ? `
    <table role="presentation" style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="padding:6px 0;color:#666;width:120px">Reference</td><td style="padding:6px 0"><strong>${esc(ticket.number)}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#666">Subject</td><td style="padding:6px 0">${esc(ticket.subject)}</td></tr>
      <tr><td style="padding:6px 0;color:#666">Priority</td><td style="padding:6px 0">${esc(ticket.priority)}</td></tr>
      <tr><td style="padding:6px 0;color:#666">Status</td><td style="padding:6px 0">${esc(ticket.status)}</td></tr>
    </table>` : '';
  const html = `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#191919">
  <div style="max-width:600px;margin:0 auto;padding:24px">
    <div style="background:#fff;padding:18px 24px;border-radius:10px 10px 0 0;border-bottom:3px solid ${b.accent}">
      <table role="presentation" style="border-collapse:collapse"><tr>
        ${logo ? `<td style="padding:0 12px 0 0;vertical-align:middle"><img src="${esc(logo)}" alt="${esc(b.company)}" height="36" style="display:block;max-height:36px;max-width:160px;border:0"></td>` : ''}
        <td style="vertical-align:middle;${logo ? 'border-left:1px solid #e3e7ed;padding-left:12px' : ''}"><div style="font-weight:700;font-size:15px;color:#191919">${esc(b.name)}</div><div style="font-size:12px;color:#5b6270">${esc(b.tagline || b.company)}</div></td>
      </tr></table>
    </div>
    <div style="background:#fff;padding:24px;border-radius:0 0 10px 10px">
      <h2 style="margin:0 0 12px;font-size:20px">${esc(heading)}</h2>
      ${intro ? `<p style="margin:0 0 12px;line-height:1.5">${esc(intro)}</p>` : ''}
      ${body ? `<div style="background:#f7f8fa;border-left:3px solid ${b.accent};padding:12px 16px;white-space:pre-wrap;line-height:1.5">${esc(body)}</div>` : ''}
      ${rows}
      ${cta ? `<p style="margin:20px 0 0"><a href="${esc(cta.url)}" style="background:${b.accent};color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">${esc(cta.label)}</a></p>` : ''}
      <p style="margin:24px 0 0;font-size:12px;color:#666">Reply to this email to add a comment to your request. Please keep the reference ${ticket ? esc(ticket.number) : ''} in the subject line.</p>
    </div>
    <p style="text-align:center;font-size:11px;color:#858c99;margin:14px 0 0">${esc(b.company)} · ${esc(b.name)} ${esc(b.tagline)}</p>
  </div></body></html>`;
  const text = [heading, '', intro, body ? `\n${body}\n` : '',
    ticket ? `Reference: ${ticket.number}\nSubject: ${ticket.subject}\nPriority: ${ticket.priority}\nStatus: ${ticket.status}` : '',
    cta ? `\n${cta.label}: ${cta.url}` : ''].filter((x) => x !== undefined).join('\n');
  return { html, text };
}

export async function sendMail({ to, subject, html, text, ticketId = null, inReplyTo = null }) {
  if (!to) return;
  const headers = { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' };
  const from = graphMail ? config.graph.mailbox : config.smtp.from;
  try {
    if (graphMail) {
      await sendMailGraph({ from: config.graph.mailbox, to, subject, html, text, inReplyTo });
    } else {
      await transport.sendMail({
        from: config.smtp.from, to, subject, html, text, headers,
        ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}),
      });
    }
    run(`INSERT INTO email_log (direction,from_addr,to_addr,subject,ticket_id,status,body,created_at)
         VALUES ('out',?,?,?,?,?,?,?)`, from, to, subject, ticketId, graphMail || smtpConfigured ? 'sent' : 'logged', text, now());
  } catch (err) {
    console.error('[mail] send failed:', err.message);
    run(`INSERT INTO email_log (direction,from_addr,to_addr,subject,ticket_id,status,error,body,created_at)
         VALUES ('out',?,?,?,?,'failed',?,?,?)`, from, to, subject, ticketId, err.message, text, now());
  }
}
