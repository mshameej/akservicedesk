// Web push notifications for the installable app (PWA) on phones and desktops.
// VAPID keys come from VAPID_* variables, or are generated once and kept in the settings table.
import * as webpush from 'web-push';
import { config } from './config.js';
import { all, one, run, now, getSetting, setSetting } from './db.js';
import { brand } from './branding.js';

let ready = false;
export function initPush() {
  let { publicKey, privateKey } = config.push;
  if (!publicKey || !privateKey) {
    publicKey = getSetting('push.vapid_public');
    privateKey = getSetting('push.vapid_private');
    if (!publicKey || !privateKey) {
      const keys = webpush.generateVAPIDKeys();
      ({ publicKey, privateKey } = keys);
      setSetting('push.vapid_public', publicKey);
      setSetting('push.vapid_private', privateKey);
    }
  }
  // The subject identifies the sender to push services: a mailto: or https: URL of the deployment.
  const subject = config.push.subject || (config.baseUrl.startsWith('https://') ? config.baseUrl : 'mailto:servicedesk@example.com');
  webpush.setVapidDetails(subject, publicKey, privateKey);
  ready = true;
  return publicKey;
}

export const vapidPublicKey = () => config.push.publicKey || getSetting('push.vapid_public');

export function saveSubscription(userId, sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw new Error('Invalid push subscription');
  }
  const data = JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } });
  run(`INSERT INTO channel_links (channel, external_id, user_id, data, created_at) VALUES ('push', ?, ?, ?, ?)
       ON CONFLICT(channel, external_id) DO UPDATE SET user_id = excluded.user_id, data = excluded.data`, sub.endpoint, userId, data, now());
}

export const removeSubscription = (userId, endpoint) => run("DELETE FROM channel_links WHERE channel = 'push' AND user_id = ? AND external_id = ?", userId, endpoint);
export const hasPush = (userId) => !!one("SELECT 1 FROM channel_links WHERE channel = 'push' AND user_id = ?", userId);

/** Sends to every device the user enabled. Returns the number delivered. */
export async function pushToUser(userId, { title, body, url, tag }) {
  if (!ready) return 0;
  const subs = all("SELECT id, external_id, data FROM channel_links WHERE channel = 'push' AND user_id = ?", userId);
  let sent = 0;
  const payload = JSON.stringify({ title: title || brand().name, body: String(body || '').slice(0, 240), url: url || '/', tag });
  for (const s of subs) {
    try {
      await webpush.sendNotification(JSON.parse(s.data), payload, { TTL: 24 * 3600, urgency: 'normal' });
      sent++;
    } catch (e) {
      // 404/410: the browser dropped the subscription.
      if (e.statusCode === 404 || e.statusCode === 410) run('DELETE FROM channel_links WHERE id = ?', s.id);
      else console.error('[push] send failed:', e.statusCode || '', e.message);
    }
  }
  return sent;
}
