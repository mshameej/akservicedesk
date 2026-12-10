import nodemailer from 'nodemailer';
import { config } from './config.js';
import { run, now } from './db.js';

const smtpConfigured = !!config.smtp.host;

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

export const mailStatus = () => (smtpConfigured ? `SMTP ${config.smtp.host}` : 'SMTP not configured (emails logged only)');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderEmail({ heading, intro, body, ticket, cta }) {
  const rows = ticket ? `
    <table role="presentation" style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="padding:6px 0;color:#666;width:120px">Reference</td><td style="padding:6px 0"><strong>${esc(ticket.number)}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#666">Subject</td><td style="padding:6px 0">${esc(ticket.subject)}</td></tr>
      <tr><td style="padding:6px 0;color:#666">Priority</td><td style="padding:6px 0">${esc(ticket.priority)}</td></tr>
      <tr><td style="padding:6px 0;color:#666">Status</td><td style="padding:6px 0">${esc(ticket.status)}</td></tr>
    </table>` : '';
  const html = `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#191919">
  <div style="max-width:600px;margin:0 auto;padding:24px">
    <div style="background:#1b2a4a;color:#fff;padding:16px 24px;border-radius:8px 8px 0 0;font-weight:600">${esc(config.companyName)} · ${esc(config.deskName)}</div>
    <div style="background:#fff;padding:24px;border-radius:0 0 8px 8px">
      <h2 style="margin:0 0 12px;font-size:20px">${esc(heading)}</h2>
      ${intro ? `<p style="margin:0 0 12px;line-height:1.5">${esc(intro)}</p>` : ''}
      ${body ? `<div style="background:#f7f8fa;border-left:3px solid #257de0;padding:12px 16px;white-space:pre-wrap;line-height:1.5">${esc(body)}</div>` : ''}
      ${rows}
      ${cta ? `<p style="margin:20px 0 0"><a href="${esc(cta.url)}" style="background:#257de0;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block">${esc(cta.label)}</a></p>` : ''}
      <p style="margin:24px 0 0;font-size:12px;color:#666">Reply to this email to add a comment to your request. Please keep the reference ${ticket ? esc(ticket.number) : ''} in the subject line.</p>
    </div>
  </div></body></html>`;
  const text = [heading, '', intro, body ? `\n${body}\n` : '',
    ticket ? `Reference: ${ticket.number}\nSubject: ${ticket.subject}\nPriority: ${ticket.priority}\nStatus: ${ticket.status}` : '',
    cta ? `\n${cta.label}: ${cta.url}` : ''].filter((x) => x !== undefined).join('\n');
  return { html, text };
}

export async function sendMail({ to, subject, html, text, ticketId = null, inReplyTo = null }) {
  if (!to) return;
  const headers = { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' };
  try {
    await transport.sendMail({
      from: config.smtp.from, to, subject, html, text, headers,
      ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}),
    });
    run(`INSERT INTO email_log (direction,from_addr,to_addr,subject,ticket_id,status,body,created_at)
         VALUES ('out',?,?,?,?,?,?,?)`, config.smtp.from, to, subject, ticketId, smtpConfigured ? 'sent' : 'logged', text, now());
  } catch (err) {
    console.error('[mail] send failed:', err.message);
    run(`INSERT INTO email_log (direction,from_addr,to_addr,subject,ticket_id,status,error,body,created_at)
         VALUES ('out',?,?,?,?,'failed',?,?,?)`, config.smtp.from, to, subject, ticketId, err.message, text, now());
  }
}
