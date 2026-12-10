// First-run setup: default SLA policies, categories, canned responses and an admin account.
import crypto from 'node:crypto';
import { one, run, now } from './db.js';
import { hashPassword } from './auth.js';

export function bootstrap() {
  if (!one('SELECT 1 FROM sla_policies LIMIT 1')) {
    // Calendar minutes: response / resolution targets.
    const defaults = [['Critical', 30, 240], ['High', 60, 480], ['Medium', 240, 1440], ['Low', 480, 4320]];
    for (const [p, r, s] of defaults) run('INSERT INTO sla_policies VALUES (?,?,?)', p, r, s);
  }
  if (!one('SELECT 1 FROM categories LIMIT 1')) {
    const cats = [
      ['Hardware', 'Laptops, desktops, monitors, peripherals'],
      ['Software', 'Applications, installs, licences'],
      ['Network & VPN', 'Wi-Fi, VPN, internet connectivity'],
      ['Accounts & Access', 'Passwords, MFA, permissions, new accounts'],
      ['Email & Collaboration', 'Mailbox, calendar, Teams/Slack'],
      ['Printing', 'Printers, scanners'],
      ['Security', 'Phishing, suspicious activity, malware'],
      ['Other', 'Anything else'],
    ];
    for (const [n, d] of cats) run('INSERT INTO categories (name, description) VALUES (?,?)', n, d);
  }
  if (!one('SELECT 1 FROM canned_responses LIMIT 1')) {
    const canned = [
      ['Acknowledge – investigating', 'Thank you for reporting this. I am looking into it now and will update you shortly.'],
      ['Request more info', 'To help us investigate, could you please send:\n- A screenshot of the error\n- The time it happened\n- Your computer name (Settings > About)'],
      ['Password reset done', 'Your password has been reset. You will receive a temporary password by SMS. Please change it at first sign-in.'],
      ['Resolved – please confirm', 'We have applied a fix. Please confirm everything is working on your side; if not, just reply and we will pick it back up.'],
    ];
    for (const [t, b] of canned) run('INSERT INTO canned_responses (title, body) VALUES (?,?)', t, b);
  }
  if (!one("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1")) {
    const email = (process.env.ADMIN_EMAIL || 'admin@example.com').toLowerCase();
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    run('INSERT INTO users (name, email, password_hash, role, department, created_at) VALUES (?,?,?,?,?,?)',
      'Administrator', email, hashPassword(password), 'admin', 'IT', now());
    console.log('\n================ FIRST RUN ================');
    console.log(` Admin account created: ${email}`);
    if (!process.env.ADMIN_PASSWORD) console.log(` Temporary password:    ${password}`);
    console.log(' Change it under My profile after signing in.');
    console.log('===========================================\n');
  }
}
