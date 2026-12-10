(() => {
  // Bulk selection in the ticket queue
  const all = document.getElementById('check-all');
  const bar = document.getElementById('bulkbar');
  const rows = () => [...document.querySelectorAll('.row-check')];
  const sync = () => {
    const n = rows().filter((c) => c.checked).length;
    if (bar) { bar.classList.toggle('hidden', n === 0); document.getElementById('bulk-count').textContent = n; }
  };
  if (all) all.addEventListener('change', () => { rows().forEach((c) => { c.checked = all.checked; }); sync(); });
  rows().forEach((c) => c.addEventListener('change', sync));

  // Reply composer helpers
  const body = document.getElementById('reply-body');
  const insert = (text) => {
    if (!body) return;
    body.value = body.value ? `${body.value.trimEnd()}\n\n${text}` : text;
    body.focus();
  };
  const canned = document.getElementById('canned');
  if (canned) canned.addEventListener('change', () => { if (canned.value) insert(canned.value); canned.value = ''; });
  document.querySelectorAll('.insert-link').forEach((b) => b.addEventListener('click', () => insert(b.dataset.text)));

  const internal = document.getElementById('internal');
  const composer = document.getElementById('composer');
  if (internal && composer) internal.addEventListener('change', () => composer.classList.toggle('internal', internal.checked));

  const ai = document.getElementById('ai-draft');
  const panel = document.getElementById('ai-panel');
  if (ai && panel) {
    ai.addEventListener('click', async () => {
      ai.disabled = true;
      ai.textContent = '✨ Drafting…';
      panel.classList.remove('hidden');
      panel.textContent = 'Reading the ticket and knowledge base…';
      try {
        const res = await fetch(ai.dataset.url, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        panel.textContent = data.summary ? `Summary: ${data.summary}` : 'Draft inserted below. Review before sending.';
        body.value = data.draft;
        body.focus();
      } catch (e) {
        panel.textContent = `AI draft unavailable: ${e.message}`;
      } finally {
        ai.disabled = false;
        ai.textContent = '✨ Draft with AI';
      }
    });
  }

  document.querySelectorAll('form.confirm').forEach((f) => f.addEventListener('submit', (e) => {
    if (!window.confirm(f.dataset.confirm || 'Are you sure?')) e.preventDefault();
  }));
  const rbSelect = document.getElementById('rb-select');
  if (rbSelect) {
    const sync = () => document.querySelectorAll('.rb-params').forEach((fs) => {
      const on = fs.dataset.runbook === rbSelect.value;
      fs.disabled = !on; fs.hidden = !on;
    });
    rbSelect.addEventListener('change', sync); sync();
  }
})();
