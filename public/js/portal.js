// Suggest knowledge base articles while the user types a request subject (ticket deflection).
(() => {
  const subject = document.getElementById('subject');
  const box = document.getElementById('kb-suggest');
  if (!subject || !box) return;
  let timer;
  let last = '';
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  subject.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = subject.value.trim();
      if (q.length < 4 || q === last) return;
      last = q;
      const res = await fetch(`/api/kb/search?q=${encodeURIComponent(q)}`);
      const hits = await res.json();
      if (!hits.length) { box.classList.add('hidden'); return; }
      box.innerHTML = `<strong>These articles might solve it right away:</strong><ul>${hits.slice(0, 3)
        .map((h) => `<li><a href="/portal/kb/${h.id}" target="_blank">${esc(h.title)}</a></li>`).join('')}</ul>`;
      box.classList.remove('hidden');
    }, 350);
  });
})();
