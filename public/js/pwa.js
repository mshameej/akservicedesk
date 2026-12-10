// Registers the service worker, offers "Install app", and manages push notification opt-in.
(function () {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});

  const install = document.getElementById('install-app');
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); deferred = e;
    if (install) install.classList.add('show');
  });
  if (install) install.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt(); await deferred.userChoice; deferred = null; install.classList.remove('show');
  });

  const btn = document.getElementById('push-toggle');
  if (!btn || !('PushManager' in window) || !('Notification' in window)) return;
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: JSON.stringify(body), credentials: 'same-origin' });
  const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, (c) => c.charCodeAt(0)); };

  async function state() {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    btn.classList.remove('hidden');
    btn.classList.toggle('active', !!sub);
    btn.title = sub ? 'Notifications are on (click to turn off)' : 'Turn on notifications';
    btn.setAttribute('aria-label', btn.title);
    return { reg, sub };
  }
  if (Notification.permission === 'denied') return;
  state().catch(() => {});
  btn.addEventListener('click', async () => {
    const { reg, sub } = await state();
    if (sub) { await post('/api/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); return state(); }
    const res = await fetch('/api/push/key', { credentials: 'same-origin' });
    const { key } = await res.json();
    if (!key || (await Notification.requestPermission()) !== 'granted') return;
    const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) });
    await post('/api/push/subscribe', s.toJSON());
    state();
  });
})();
