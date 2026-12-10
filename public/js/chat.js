(() => {
  const panel = document.getElementById('chat-panel');
  if (!panel) return;
  const launcher = document.getElementById('chat-launcher');
  const log = document.getElementById('chat-log');
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  const name = panel.dataset.name;
  const STORE = 'sd-chat-history';
  let busy = false;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Small safe markdown: escape first, then bold, code, links (relative or http/https), lists, paragraphs.
  function md(src) {
    const inline = (s) => s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]*)\)/g, (_, t, u) => `<a href="${u}"${/^https?:/.test(u) ? ' target="_blank" rel="noopener noreferrer"' : ''}>${t}</a>`);
    const out = [];
    let list = null;
    const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
    for (const line of esc(src).split('\n')) {
      let m;
      if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); }
      else if ((m = line.match(/^#{1,4}\s+(.*)$/))) { close(); out.push(`<p><strong>${inline(m[1])}</strong></p>`); }
      else if (line.trim()) { close(); out.push(`<p>${inline(line)}</p>`); }
      else close();
    }
    close();
    return out.join('');
  }

  function bubble(role, text, actions = []) {
    const div = document.createElement('div');
    div.className = `bubble ${role === 'user' ? 'me' : 'bot'}`;
    div.innerHTML = role === 'user' ? esc(text).replace(/\n/g, '<br>') : md(text);
    log.appendChild(div);
    const links = actions.filter((a, i, arr) => arr.findIndex((b) => b.url === a.url) === i);
    if (links.length) {
      const wrap = document.createElement('div');
      wrap.className = 'chat-actions';
      for (const a of links) {
        const el = document.createElement('a');
        el.href = a.url;
        el.textContent = a.type === 'ticket' ? `🎫 ${a.number}` : `📖 ${a.title}`;
        wrap.appendChild(el);
      }
      log.appendChild(wrap);
    }
    log.scrollTop = log.scrollHeight;
  }

  function chips(options) {
    const wrap = document.createElement('div');
    wrap.className = 'chips';
    for (const o of options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = o;
      b.addEventListener('click', () => { wrap.remove(); send(o); });
      wrap.appendChild(b);
    }
    log.appendChild(wrap);
  }

  const history = () => { try { return JSON.parse(sessionStorage.getItem(STORE)) || []; } catch { return []; } };
  const save = (h) => sessionStorage.setItem(STORE, JSON.stringify(h.slice(-60)));

  function greet() {
    bubble('bot', `Hi ${name}! 👋 I'm the virtual agent. I can help fix common problems, answer how-to questions, raise a ticket for you, or check on an existing request. What can I help with?`);
    chips(['I forgot my password', 'VPN is not connecting', 'Check my open requests', 'Talk to a person']);
  }

  function restore() {
    log.innerHTML = '';
    const h = history();
    if (!h.length) return greet();
    for (const m of h) bubble(m.role, m.text, m.actions || []);
  }

  async function send(text) {
    text = text.trim();
    if (!text || busy) return;
    busy = true;
    log.querySelectorAll('.chips').forEach((c) => c.remove());
    bubble('user', text);
    const h = history();
    h.push({ role: 'user', text });
    save(h);
    const typing = document.createElement('div');
    typing.className = 'typing';
    typing.innerHTML = 'Virtual agent is typing <span>●</span><span>●</span><span>●</span>';
    log.appendChild(typing);
    log.scrollTop = log.scrollHeight;
    try {
      const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text }) });
      const data = await res.json();
      typing.remove();
      bubble('bot', data.reply, data.actions || []);
      h.push({ role: 'bot', text: data.reply, actions: data.actions || [] });
      save(h);
    } catch {
      typing.remove();
      bubble('bot', 'Sorry, I could not reach the server. Please try again, or [submit a request](/portal/new).');
    } finally {
      busy = false;
      input.focus();
    }
  }

  function open() {
    panel.classList.remove('hidden');
    launcher.textContent = '✕';
    if (!log.children.length) restore();
    input.focus();
    sessionStorage.setItem('sd-chat-open', '1');
  }
  function close() {
    panel.classList.add('hidden');
    launcher.textContent = '💬';
    sessionStorage.removeItem('sd-chat-open');
  }

  launcher.addEventListener('click', () => (panel.classList.contains('hidden') ? open() : close()));
  document.getElementById('chat-close').addEventListener('click', close);
  document.getElementById('chat-reset').addEventListener('click', async () => {
    sessionStorage.removeItem(STORE);
    await fetch('/api/chat/reset', { method: 'POST' }).catch(() => {});
    log.innerHTML = '';
    greet();
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); const t = input.value; input.value = ''; send(t); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  input.addEventListener('input', () => { input.style.height = '40px'; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; });
  if (sessionStorage.getItem('sd-chat-open')) open();
})();
