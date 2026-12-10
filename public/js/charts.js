/* global Chart */
// Dashboard & report charts. Colours follow a validated categorical order (blue, orange)
// and a single-hue sequential blue ramp for magnitude; status colours are reserved for SLA.
(() => {
  const root = document.getElementById('charts');
  if (!root || typeof Chart === 'undefined') return;

  const C = {
    s1: '#257de0', s2: '#f47230', text: '#191919', text2: '#5b6270', grid: '#eceef2', surface: '#ffffff',
    seq: ['#eef4fc', '#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac', '#0e3d7e'],
  };
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  Chart.defaults.font.size = 12;
  Chart.defaults.color = C.text2;
  Chart.defaults.plugins.legend.labels.boxWidth = 10;
  Chart.defaults.plugins.legend.labels.boxHeight = 10;
  Chart.defaults.plugins.legend.labels.useBorderRadius = true;
  Chart.defaults.plugins.legend.labels.borderRadius = 2;
  Chart.defaults.plugins.tooltip.backgroundColor = '#191919';
  Chart.defaults.plugins.tooltip.padding = 10;
  Chart.defaults.plugins.tooltip.cornerRadius = 6;
  Chart.defaults.maintainAspectRatio = false;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const axis = (extra = {}) => ({ grid: { color: C.grid, drawTicks: false }, border: { display: false }, ticks: { padding: 6 }, ...extra });
  const noGrid = (extra = {}) => ({ grid: { display: false }, border: { color: C.grid }, ticks: { padding: 4 }, ...extra });
  const shortDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

  function bar(id, labels, data, { horizontal = false, label = 'Tickets', suffix = '' } = {}) {
    const el = document.getElementById(id);
    if (!el) return;
    new Chart(el, {
      type: 'bar',
      data: { labels, datasets: [{ label, data, backgroundColor: C.s1, borderRadius: 4, borderSkipped: 'start', maxBarThickness: 28 }] },
      options: {
        indexAxis: horizontal ? 'y' : 'x',
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (ctx) => ` ${ctx.formattedValue}${suffix} ${label.toLowerCase()}` } } },
        scales: horizontal ? { x: axis({ beginAtZero: true, ticks: { precision: 0 } }), y: noGrid() }
          : { y: axis({ beginAtZero: true, ticks: { precision: 0 } }), x: noGrid() },
      },
    });
  }

  function trend(d) {
    const el = document.getElementById('c-trend');
    if (!el) return;
    const many = d.labels.length > 45;
    new Chart(el, {
      type: 'line',
      data: {
        labels: d.labels.map(shortDate),
        datasets: [
          { label: 'Created', data: d.created, borderColor: C.s1, backgroundColor: C.s1, borderWidth: 2, pointRadius: many ? 0 : 3, pointHoverRadius: 5, tension: many ? 0 : 0.25 },
          { label: 'Resolved', data: d.resolved, borderColor: C.s2, backgroundColor: C.s2, borderWidth: 2, pointRadius: many ? 0 : 3, pointHoverRadius: 5, tension: many ? 0 : 0.25 },
        ],
      },
      options: {
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { position: 'top', align: 'end' } },
        scales: { y: axis({ beginAtZero: true, ticks: { precision: 0 } }), x: noGrid({ ticks: { maxTicksLimit: 10, autoSkip: true } }) },
      },
    });
  }

  function sla(rows) {
    const el = document.getElementById('c-sla');
    if (!el) return;
    new Chart(el, {
      type: 'bar',
      data: {
        labels: rows.map((r) => `${r.priority} (${r.resolved})`),
        datasets: [
          { label: 'First response', data: rows.map((r) => r.responsePct), backgroundColor: C.s1, borderRadius: 4, maxBarThickness: 26 },
          { label: 'Resolution', data: rows.map((r) => r.resolutionPct), backgroundColor: C.s2, borderRadius: 4, maxBarThickness: 26 },
        ],
      },
      options: {
        plugins: { legend: { position: 'top', align: 'end' }, tooltip: { callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${ctx.raw ?? '—'}% within SLA` } } },
        scales: { y: axis({ min: 0, max: 100, ticks: { callback: (v) => `${v}%` } }), x: noGrid() },
        datasets: { bar: { categoryPercentage: 0.7, barPercentage: 0.9 } },
      },
    });
  }

  function heatmap({ grid, timezone }) {
    const el = document.getElementById('heatmap');
    if (!el) return;
    const sub = document.getElementById('heatmap-sub');
    if (sub) sub.textContent = `Created by weekday and hour (${timezone})`;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const max = Math.max(1, ...grid.flat());
    const color = (n) => (n === 0 ? C.seq[0] : C.seq[Math.min(C.seq.length - 1, 1 + Math.floor((n / max) * (C.seq.length - 2)))]);
    let html = '<table class="heat"><thead><tr><th></th>';
    for (let hh = 0; hh < 24; hh++) html += `<th>${hh % 3 === 0 ? String(hh).padStart(2, '0') : ''}</th>`;
    html += '</tr></thead><tbody>';
    grid.forEach((row, i) => {
      html += `<tr><th>${days[i]}</th>`;
      row.forEach((n, hh) => {
        html += `<td style="background:${color(n)};${n / max > 0.55 ? 'color:#fff' : ''}" title="${days[i]} ${String(hh).padStart(2, '0')}:00 – ${n} ticket${n === 1 ? '' : 's'}">${n}</td>`;
      });
      html += '</tr>';
    });
    html += '</tbody></table>';
    html += `<div class="legend-scale">Fewer ${C.seq.slice(1).map((c) => `<span class="sw" style="background:${c}"></span>`).join('')} More (max ${max}/hour)</div>`;
    el.innerHTML = html;
  }

  const fmtMins = (m) => (m == null ? '—' : m < 60 ? `${m}m` : m < 2880 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`);
  const dash = (v, s = '') => (v == null ? '—' : `${v}${s}`);

  function kpis(k) {
    const el = document.getElementById('kpis');
    if (!el) return;
    const tiles = [
      ['Tickets created', k.created, `${k.resolved} resolved in period`],
      ['Open backlog', k.openNow, `${k.unassigned} unassigned`],
      ['SLA overdue now', k.overdueNow, 'response or resolution', k.overdueNow > 0],
      ['Avg first response', fmtMins(k.avgFirstResponseMins), `${dash(k.responseSla, '%')} within SLA`],
      ['Avg resolution', dash(k.avgResolutionHours, 'h'), `${dash(k.resolutionSla, '%')} within SLA`],
      ['First-contact resolution', dash(k.fcrPct, '%'), 'resolved with ≤ 1 reply'],
      ['Customer satisfaction', dash(k.csatAvg, ' / 5'), `${k.csatResponses} ratings · ${dash(k.csatPct, '%')} positive`],
    ];
    el.innerHTML = tiles.map(([label, value, sub, alert]) => `<div class="kpi ${alert ? 'alert-kpi' : ''}"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="sub">${esc(sub)}</div></div>`).join('');
  }

  function agentsTable(rows) {
    const tb = document.querySelector('#agents-table tbody');
    if (!tb) return;
    const max = Math.max(1, ...rows.map((r) => r.resolved));
    tb.innerHTML = rows.map((r) => `<tr><td><strong>${esc(r.name)}</strong></td><td class="num">${r.assigned}</td>
      <td><div class="bar-cell"><div class="bar" style="width:${Math.round((r.resolved / max) * 120)}px"></div><span>${r.resolved}</span></div></td>
      <td class="num">${r.open_now}</td><td class="num">${fmtMins(r.avg_resp_mins)}</td><td class="num">${dash(r.avg_res_hours, 'h')}</td>
      <td class="num">${dash(r.sla_pct, '%')}</td><td class="num">${dash(r.csat)}</td><td class="num">${r.replies}</td></tr>`).join('')
      || '<tr><td colspan="9" class="empty">No agent activity in this period.</td></tr>';
  }

  function teamsTable(rows) {
    const tb = document.querySelector('#teams-table tbody');
    if (!tb) return;
    tb.innerHTML = rows.map((r) => `<tr><td><strong>${esc(r.name)}</strong></td><td class="small muted">${esc(r.hours)}</td><td class="num">${r.members}</td>
      <td class="num">${r.created}</td><td class="num">${r.resolved}</td><td class="num">${r.open_now}</td>
      <td class="num">${dash(r.resp_sla, '%')}</td><td class="num">${dash(r.res_sla, '%')}</td><td class="num">${dash(r.avg_res_hours, 'h')}</td><td class="num">${dash(r.csat)}</td></tr>`).join('');
  }

  function simpleTable(sel, rows) {
    const tb = document.querySelector(`${sel} tbody`);
    if (!tb) return;
    const total = rows.reduce((a, r) => a + r.n, 0) || 1;
    const max = Math.max(1, ...rows.map((r) => r.n));
    tb.innerHTML = rows.map((r) => `<tr><td>${esc(r.label)}</td><td><div class="bar-cell"><div class="bar" style="width:${Math.round((r.n / max) * 140)}px"></div><span>${r.n}</span></div></td>
      <td class="num muted">${Math.round((r.n / total) * 100)}%</td></tr>`).join('') || '<tr><td class="empty">No data</td></tr>';
  }

  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  fetch(root.dataset.src).then((r) => r.json()).then((d) => {
    trend(d.trend);
    bar('c-backlog', d.backlogByStatus.map((r) => r.label), d.backlogByStatus.map((r) => r.n));
    if (root.dataset.set !== 'reports') return;
    kpis(d.kpis);
    bar('c-category', d.byCategory.map((r) => r.label), d.byCategory.map((r) => r.n), { horizontal: true });
    bar('c-priority', d.byPriority.map((r) => r.label), d.byPriority.map((r) => r.n));
    bar('c-source', d.bySource.map((r) => cap(r.label)), d.bySource.map((r) => r.n));
    bar('c-aging', d.aging.map((r) => r.label), d.aging.map((r) => r.n), { label: 'Open tickets' });
    sla(d.slaByPriority);
    heatmap(d.heatmap);
    agentsTable(d.agents);
    teamsTable(d.teams);
    simpleTable('#dept-table', d.byDepartment);
    simpleTable('#type-table', d.byType);
  });

  const printBtn = document.getElementById('print-btn');
  if (printBtn) printBtn.addEventListener('click', () => window.print());
})();
