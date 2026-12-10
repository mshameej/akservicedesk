/* global Chart */
// Live agent dashboard. Colours: categorical blue/orange for the two trend series, one blue hue for
// single-series bars, an ordinal blue ramp for priority (an ordered scale), status colours only for SLA state.
(() => {
  const root = document.getElementById('dash');
  if (!root) return;

  const C = {
    s1: '#257de0', s2: '#f47230', text: '#191919', text2: '#5b6270', grid: '#eceef2', deemph: '#a3abb8', surface: '#ffffff',
    good: '#006c10', bad: '#c22f30',
    prio: { Critical: '#0e3d7e', High: '#1b64be', Medium: '#338ced', Low: '#84b9f3' },
    meter: { ok: ['#257de0', '#cce3fd'], warn: ['#fbb315', '#feedc4'], crit: ['#dc3c3d', '#f8d4d4'] },
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (id) => document.getElementById(id);
  const fmtInt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
  const fmtMins = (m) => (m == null ? '–' : m < 60 ? `${m}m` : m < 2880 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`);
  const ICON = {
    alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17.5v.01"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/>',
    reply: '<path d="M4 5h16v11H9l-5 4z"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    star: '<path d="m12 3 2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1L3.2 9.4l6.1-.8z"/>',
    team: '<circle cx="12" cy="8" r="3"/><path d="M6 20a6 6 0 0 1 12 0"/>',
    flag: '<path d="M5 21V4h11l-2 4 2 4H5"/>',
  };
  const icon = (n, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[n] || ''}</svg>`;
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const inkOn = (hex) => (lum(hex) > 0.3 ? '#0b0b0b' : '#ffffff');
  const timeAgo = (iso) => {
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  };

  // ---- greeting
  const hr = new Date().getHours();
  $('greeting').textContent = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  if (root.classList.contains('tv')) document.body.classList.add('tv-mode');

  // ---- sparkline: de-emphasised line, last 7 days in the accent, end dot with a surface ring
  function spark(svg, series, w, h) {
    if (!svg || !series?.length) return;
    const max = Math.max(1, ...series); const min = Math.min(0, ...series);
    const x = (i) => 3 + (i / Math.max(1, series.length - 1)) * (w - 6);
    const y = (v) => h - 4 - ((v - min) / (max - min || 1)) * (h - 8);
    const pts = series.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    const recent = pts.slice(-7);
    const last = series.length - 1;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.innerHTML = `<polygon points="${x(0)},${h} ${pts.join(' ')} ${x(last)},${h}" fill="${C.s1}" opacity=".08"/>`
      + `<polyline points="${pts.join(' ')}" fill="none" stroke="${C.deemph}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`
      + `<polyline points="${recent.join(' ')}" fill="none" stroke="${C.s1}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
      + `<circle cx="${x(last)}" cy="${y(series[last])}" r="4" fill="${C.s1}" stroke="${C.surface}" stroke-width="2"/>`;
  }

  // ---- delta chip: direction × whether up is good
  function delta(cur, prev, { upGood = true, unit = '%', points = false } = {}) {
    if (cur == null || prev == null) return '<span class="delta flat">no earlier data</span>';
    let diff; let text;
    if (points) { diff = Math.round((cur - prev) * 10) / 10; text = `${Math.abs(diff)} ${unit}`; }
    else {
      if (!prev) return '<span class="delta flat">new this period</span>';
      diff = Math.round(((cur - prev) / prev) * 100); text = `${Math.abs(diff)}%`;
    }
    if (diff === 0) return '<span class="delta flat">no change</span>';
    const up = diff > 0;
    const tone = upGood == null ? 'flat' : (up === upGood ? 'good' : 'bad');
    return `<span class="delta ${tone}" aria-label="${up ? 'up' : 'down'} ${text} on the previous 30 days">${up ? '▲' : '▼'} ${text}</span>`;
  }

  function hero(d) {
    const k = d.kpis;
    $('hero-value').textContent = fmtInt(k.openNow);
    spark($('hero-spark'), d.backlogSeries, 160, 44);
    const total = d.openByPriority.reduce((a, r) => a + r.n, 0);
    const seg = $('hero-seg'); const legend = $('hero-seg-legend');
    seg.setAttribute('aria-label', `Open tickets by priority: ${d.openByPriority.map((r) => `${r.label} ${r.n}`).join(', ')}`);
    if (!total) { seg.innerHTML = '<div class="seg-empty">No open tickets</div>'; legend.innerHTML = ''; }
    else {
      const parts = d.openByPriority.filter((r) => r.n > 0).map((r) => ({ ...r, share: r.n / total }));
      seg.innerHTML = parts.map((r) => {
        const fits = r.share >= 0.1;
        return `<div class="seg-part" tabindex="0" style="flex:${r.n};background:${C.prio[r.label]};color:${inkOn(C.prio[r.label])}"
          data-tip="${esc(r.label)}: ${r.n} open (${Math.round(r.share * 100)}%)">${fits ? r.n : ''}</div>`;
      }).join('');
      legend.innerHTML = d.openByPriority.map((r) => {
        const printed = r.n > 0 && r.n / total >= 0.1;
        return `<span><i style="background:${C.prio[r.label]}"></i>${esc(r.label)}${printed ? '' : ` <b>${r.n}</b>`}</span>`;
      }).join('');
    }
    $('mini-stats').innerHTML = [
      ['/agent/tickets?view=unassigned', 'user', 'Unassigned', k.unassigned, k.unassigned > 0 ? 'warn' : ''],
      ['/agent/tickets?view=overdue', 'alert', 'SLA overdue', k.overdueNow, k.overdueNow > 0 ? 'crit' : ''],
      ['/agent/tickets?view=open&sort=due', 'clock', 'Due in 24 h', d.dueSoon, ''],
    ].map(([href, ic, label, n, tone]) => `<a class="mini ${tone}" href="${href}">${icon(ic)}<span class="mini-n">${fmtInt(n)}</span><span class="mini-l">${label}</span></a>`).join('');
  }

  function kpiTiles(d) {
    const k = d.kpis; const p = d.prev;
    const tiles = [
      { label: 'Tickets created', value: fmtInt(k.created), delta: delta(k.created, p.created, { upGood: null }), spark: d.trend.created, sub: 'raised in the last 30 days' },
      { label: 'Tickets resolved', value: fmtInt(k.resolved), delta: delta(k.resolved, p.resolved), spark: d.trend.resolved, sub: `${k.created ? Math.round((k.resolved / k.created) * 100) : 0}% of created` },
      { label: 'First response', value: fmtMins(k.avgFirstResponseMins), delta: delta(k.avgFirstResponseMins, p.avgFirstResponseMins, { upGood: false }), sub: `${k.responseSla ?? '–'}% within SLA` },
      { label: 'Resolved within SLA', value: k.resolutionSla == null ? '–' : `${k.resolutionSla}%`, delta: delta(k.resolutionSla, p.resolutionSla, { points: true, unit: 'pts' }), sub: `average ${k.avgResolutionHours ?? '–'} h to resolve`, meter: k.resolutionSla },
      { label: 'Customer satisfaction', value: k.csatAvg == null ? '–' : `${k.csatAvg}`, unit: '/ 5', delta: delta(k.csatAvg, p.csatAvg, { points: true, unit: '' }), sub: `${k.csatResponses} ratings · ${k.csatPct ?? '–'}% happy`, stars: k.csatAvg },
      { label: 'First-contact resolution', value: k.fcrPct == null ? '–' : `${k.fcrPct}%`, delta: delta(k.fcrPct, p.fcrPct, { points: true, unit: 'pts' }), sub: 'solved with one reply or fewer' },
    ];
    $('kpi-grid').innerHTML = tiles.map((t, i) => `<div class="stat">
      <div class="stat-label">${esc(t.label)}</div>
      <div class="stat-row"><div class="stat-value">${esc(t.value)}${t.unit ? `<span class="stat-unit">${t.unit}</span>` : ''}</div>
        ${t.spark ? `<svg class="spark sm" id="sp-${i}" role="img" aria-label="${esc(t.label)} per day, last 30 days"></svg>` : ''}
        ${t.stars != null ? `<div class="stars-mini" aria-hidden="true">${[1, 2, 3, 4, 5].map((s) => `<span class="${t.stars >= s - 0.25 ? 'on' : ''}">★</span>`).join('')}</div>` : ''}</div>
      ${t.meter != null ? meter(t.meter, '', true) : ''}
      <div class="stat-foot">${t.delta}<span class="stat-sub">${esc(t.sub)}</span></div></div>`).join('');
    tiles.forEach((t, i) => t.spark && spark($(`sp-${i}`), t.spark.slice(-14), 96, 30));
  }

  function meter(pct, label, compact = false) {
    if (pct == null) return compact ? '' : `<div class="meter-row"><span>${esc(label)}</span><span class="muted">no data</span></div>`;
    const tone = pct >= 90 ? 'ok' : pct >= 75 ? 'warn' : 'crit';
    const [fill, track] = C.meter[tone];
    const bar = `<div class="meter" style="background:${track}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(label || 'Share')}"><div style="width:${Math.min(100, pct)}%;background:${fill}"></div></div>`;
    if (compact) return bar;
    const flag = tone === 'ok' ? '' : `<span class="tone-${tone}">${icon('alert')}${tone === 'warn' ? 'watch' : 'below target'}</span>`;
    return `<div class="meter-row"><span>${esc(label)}</span><span><strong>${pct}%</strong> ${flag}</span></div>${bar}`;
  }

  function teams(d) {
    $('team-board').innerHTML = d.teams.map((t) => `<article class="team-card">
      <header><div><h3>${esc(t.name)}</h3><div class="small muted">${esc(t.hours)}</div></div>
        ${t.openNowFlag == null ? '' : `<span class="pill ${t.openNowFlag ? 'pill-open' : 'pill-closed'}">${t.openNowFlag ? 'Open now' : 'Closed'}</span>`}</header>
      <div class="team-stats">
        <a href="/agent/tickets?view=open&team=${t.id}"><b>${t.open_now}</b><span>Open</span></a>
        <a href="/agent/tickets?view=overdue&team=${t.id}" class="${t.overdue ? 'crit' : ''}"><b>${t.overdue}</b><span>Overdue</span></a>
        <a href="/agent/tickets?view=unassigned&team=${t.id}" class="${t.unassigned ? 'warn' : ''}"><b>${t.unassigned}</b><span>Unassigned</span></a>
        <div><b>${t.urgent}</b><span>High+</span></div>
      </div>
      ${meter(t.resp_sla, 'First response within SLA')}
      ${meter(t.res_sla, 'Resolved within SLA')}
      <footer><span>${icon('team')}${t.members} agent${t.members === 1 ? '' : 's'}</span><span>${t.resolved} resolved · 30 days</span>
        <span>${icon('star')}${t.csat ?? '–'} CSAT</span></footer>
    </article>`).join('') || '<div class="empty">No teams yet.</div>';
  }

  function hbars(el, rows, { value, label, sub, tip, extra, href } = {}) {
    const max = Math.max(1, ...rows.map(value));
    el.innerHTML = rows.map((r) => {
      const v = value(r);
      const tag = href ? 'a' : 'div';
      return `<${tag} class="hbar" ${href ? `href="${href(r)}"` : ''} tabindex="0" data-tip="${esc(tip(r))}">
        <div class="hbar-label">${label(r)}${sub ? `<small>${esc(sub(r))}</small>` : ''}</div>
        <div class="hbar-track"><div class="hbar-fill" style="width:${Math.max(v ? 2 : 0, (v / max) * 100)}%"></div><span class="hbar-val">${fmtInt(v)}</span></div>
        ${extra ? `<div class="hbar-extra">${extra(r)}</div>` : ''}
      </${tag}>`;
    }).join('') || '<div class="empty">Nothing to show.</div>';
  }

  function workload(d) {
    hbars($('workload'), d.workload, {
      value: (r) => r.open,
      label: (r) => `<span class="avatar sm">${esc(r.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join(''))}</span><span>${esc(r.name)}</span>`,
      sub: (r) => r.team || 'No team',
      tip: (r) => `${r.name}: ${r.open} open, ${r.urgent} high priority or above, ${r.overdue} overdue`,
      extra: (r) => (r.overdue ? `<span class="tone-crit">${icon('alert')}${r.overdue} overdue</span>` : ''),
      href: (r) => `/agent/tickets?view=open&assignee=${r.id}`,
    });
  }

  function categories(d) {
    const total = d.categories.reduce((a, r) => a + r.n, 0) || 1;
    hbars($('categories'), d.categories, {
      value: (r) => r.n, label: (r) => `<span>${esc(r.label)}</span>`,
      tip: (r) => `${r.label}: ${r.n} tickets (${Math.round((r.n / total) * 100)}% of the top ${d.categories.length})`,
    });
  }

  function feed(d) {
    const verb = (a) => {
      const who = esc(a.actor || 'System');
      const num = `<a href="/agent/tickets/${a.ticket_id}">${esc(a.number)}</a>`;
      switch (a.action) {
        case 'created': return [icon('plus'), 'f-new', `${who} raised ${num} <span class="muted">${esc(a.detail || '')}</span>`];
        case 'assigned': return [icon('user'), '', `${num} ${esc((a.detail || '').replace(/^Auto-assigned/, 'auto-assigned').replace(/^Assigned/, 'assigned'))}`];
        case 'status': return /Resolved$/.test(a.detail || '') ? [icon('check'), 'f-done', `${who} resolved ${num}`] : [icon('flag'), '', `${who} moved ${num}: ${esc(a.detail)}`];
        case 'reply': return [icon('reply'), '', `${who} replied on ${num}`];
        case 'feedback': return [icon('star'), 'f-star', `${num}: ${esc(a.detail)}`];
        case 'team': return [icon('team'), '', `${who} moved ${num} to ${esc((a.detail || '').replace(/^Team → /, ''))}`];
        default: return [icon('flag'), '', `${who} changed ${esc(a.action)} on ${num}: ${esc(a.detail || '')}`];
      }
    };
    $('feed').innerHTML = d.activity.map((a) => {
      const [ic, cls, html] = verb(a);
      return `<li><span class="feed-icon ${cls}">${ic}</span><div><div class="feed-text">${html}</div>
        <div class="feed-meta">${esc(a.subject)} · ${timeAgo(a.created_at)}</div></div></li>`;
    }).join('') || '<li class="empty">No activity yet.</li>';
  }

  // ---- Chart.js charts (kept between refreshes and updated in place)
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  Chart.defaults.font.size = 12;
  Chart.defaults.color = C.text2;
  Chart.defaults.maintainAspectRatio = false;
  Object.assign(Chart.defaults.plugins.tooltip, { backgroundColor: '#191919', padding: 10, cornerRadius: 6 });
  Object.assign(Chart.defaults.plugins.legend.labels, { boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 2 });
  const axis = (extra = {}) => ({ grid: { color: C.grid, drawTicks: false }, border: { display: false }, ticks: { padding: 6, precision: 0 }, beginAtZero: true, ...extra });
  const noGrid = (extra = {}) => ({ grid: { display: false }, border: { color: '#d5d9e0' }, ticks: { padding: 4 }, ...extra });
  const shortDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const charts = {};

  function trendChart(d) {
    const data = { labels: d.trend.labels.map(shortDate), created: d.trend.created, resolved: d.trend.resolved };
    if (charts.trend) {
      charts.trend.data.labels = data.labels;
      charts.trend.data.datasets[0].data = data.created;
      charts.trend.data.datasets[1].data = data.resolved;
      return charts.trend.update('none');
    }
    charts.trend = new Chart($('c-trend'), {
      type: 'line',
      data: {
        labels: data.labels,
        datasets: [
          { label: 'Created', data: data.created, borderColor: C.s1, backgroundColor: 'rgba(37,125,224,.10)', fill: 'origin', borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHoverBorderColor: C.surface, pointHoverBorderWidth: 2, tension: 0.3, cubicInterpolationMode: 'monotone' },
          { label: 'Resolved', data: data.resolved, borderColor: C.s2, backgroundColor: C.s2, borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHoverBorderColor: C.surface, pointHoverBorderWidth: 2, tension: 0.3, cubicInterpolationMode: 'monotone' },
        ],
      },
      options: {
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { position: 'top', align: 'end', labels: { generateLabels: (ch) => Chart.defaults.plugins.legend.labels.generateLabels(ch).map((l) => ({ ...l, fillStyle: ch.data.datasets[l.datasetIndex].borderColor })) } } },
        scales: { y: axis(), x: noGrid({ ticks: { maxTicksLimit: 8, autoSkip: true, maxRotation: 0 } }) },
      },
    });
  }

  function agingChart(d) {
    const labels = d.aging.map((r) => r.label); const values = d.aging.map((r) => r.n);
    if (charts.aging) { charts.aging.data.datasets[0].data = values; return charts.aging.update('none'); }
    charts.aging = new Chart($('c-aging'), {
      type: 'bar',
      data: { labels, datasets: [{ label: 'Open tickets', data: values, backgroundColor: C.s1, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: 'start', maxBarThickness: 24 }] },
      options: { plugins: { legend: { display: false } }, scales: { y: axis(), x: noGrid({ ticks: { maxRotation: 0, font: { size: 11 } } }) } },
    });
  }

  function render(d) {
    hero(d); kpiTiles(d); teams(d); workload(d); categories(d); feed(d); trendChart(d); agingChart(d);
    $('updated').textContent = `Live · updated ${new Date(d.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }

  // ---- shared tooltip for HTML marks (hover and keyboard focus)
  const tip = $('tip');
  const show = (el, x, y) => {
    tip.textContent = el.dataset.tip; tip.classList.remove('hidden');
    const r = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(window.innerWidth - r.width - 8, Math.max(8, x - r.width / 2))}px`;
    tip.style.top = `${Math.max(8, y - r.height - 12)}px`;
  };
  root.addEventListener('mousemove', (e) => { const el = e.target.closest('[data-tip]'); if (el) show(el, e.clientX, e.clientY); else tip.classList.add('hidden'); });
  root.addEventListener('mouseleave', () => tip.classList.add('hidden'));
  root.addEventListener('focusin', (e) => { const el = e.target.closest('[data-tip]'); if (el) { const r = el.getBoundingClientRect(); show(el, r.left + r.width / 2, r.top); } });
  root.addEventListener('focusout', () => tip.classList.add('hidden'));

  render(JSON.parse($('dash-data').textContent));

  // ---- auto-refresh (the previous figures stay on screen while new ones load)
  const every = root.classList.contains('tv') ? 30000 : 60000;
  setInterval(async () => {
    if (document.hidden) return;
    try {
      const res = await fetch(root.dataset.src, { headers: { Accept: 'application/json' } });
      if (res.status === 401 || res.redirected) return;
      render(await res.json());
      $('live').classList.remove('stale');
    } catch { $('live').classList.add('stale'); $('updated').textContent = 'Reconnecting…'; }
  }, every);
})();
