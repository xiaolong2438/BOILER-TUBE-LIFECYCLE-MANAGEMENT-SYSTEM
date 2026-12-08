/* Workbench charts: proportions plus exact counts, paired to their source queries. */
(() => {
  'use strict';
  const fmt = value => value.toLocaleString('zh-CN');
  const ratio = (value, total) => total ? value / total * 100 : 0;
  const el = id => document.getElementById(id);
  const esc = value => escapeHTML(value);

  function renderDashboard(coverage, risk, unit) {
    const chart = el('dashboardGapChart');
    if (!chart) return;
    const rows = coverage.bySurface.slice().sort((a, b) => b.gaps - a.gaps || a.sys.localeCompare(b.sys));
    const riskRows = risk?.bySurface || [];
    const riskMap = new Map(riskRows.map(r => [r.sys, r]));
    const hits = riskRows.reduce((sum, row) => sum + row.hits, 0);
    const highHits = riskRows.reduce((sum, row) => sum + (row.high || 0), 0);
    const spans = riskRows.reduce((sum, row) => sum + row.screened, 0);
    const covPct = coverage.total ? (coverage.seen / coverage.total * 100) : 0;
    const covDisplay = coverage.total
      ? (coverage.seen > 0 && covPct < 0.1 ? '<0.1%' : covPct < 10 && covPct > 0 ? `${covPct.toFixed(1)}%` : `${Math.round(covPct)}%`)
      : '—';

    if (el('dashboard-inspect-rate')) el('dashboard-inspect-rate').textContent = coverage.total ? `${fmt(coverage.seen)} / ${fmt(coverage.total)}` : '—';
    if (el('dashboard-risk-hit-rate')) el('dashboard-risk-hit-rate').textContent = spans ? `${fmt(hits)} / ${fmt(spans)}` : '—';

    const ring = el('dashboardHealthRing');
    const ringVal = el('dashboard-overall-health');
    const ringCap = el('dashboard-ring-caption');
    const right = el('dashboardCoreRightMetrics');
    if (ring && ringVal) {
      const ringPct = Math.max(0, Math.min(100, Math.round(covPct)));
      const tone = highHits > 0 ? 'var(--danger)' : hits > 0 ? 'var(--warn)' : coverage.seen > 0 ? 'var(--accent)' : 'var(--warn)';
      ring.style.setProperty('--health-value', coverage.seen > 0 ? Math.max(4, ringPct) : 0);
      ring.style.setProperty('--health-color', tone);
      ring.setAttribute('aria-label', `实际检查覆盖 ${covDisplay}（${coverage.seen} / ${coverage.total} 根）`);
      ringVal.textContent = covDisplay;
      ringVal.dataset.raw = ringPct;
      if (ringCap) ringCap.textContent = `已检 ${fmt(coverage.seen)} / ${fmt(coverage.total)}`;
    }
    if (right) {
      right.style.display = 'contents';
      const replaceCount = Number(risk?.replaceCount || 0);
      right.innerHTML = `<div class="health-side-metric hl" style="--metric-color:${replaceCount > 0 ? 'var(--danger)' : 'var(--accent)'};grid-column:1;grid-row:1;align-self:center"><span>换管预警</span><strong>${fmt(replaceCount)}</strong><small>壁厚触阈/逼近</small></div><div class="health-side-metric" style="--metric-color:${hits > 0 ? 'var(--warn)' : 'var(--ok)'};grid-column:3;grid-row:1;align-self:center"><span>风险命中</span><strong>${spans ? `${fmt(hits)}/${fmt(spans)}` : '0'}</strong><small>有筛查依据管位</small></div>`;
    }

    const svgW = 540, svgH = 248, padL = 78, padR = 66, padT = 34, padB = 20;
    const plotW = svgW - padL - padR, plotH = svgH - padT - padB;
    const shown = rows.slice(0, 8);
    const step = shown.length ? plotH / shown.length : plotH;
    const barH = Math.min(14, Math.max(8, step * 0.48));
    const maxTotal = Math.max(1, ...shown.map(r => r.total));
    const grid = [0, 0.25, 0.5, 0.75, 1].map(f => {
      const x = (padL + plotW * f).toFixed(1);
      const val = Math.round(maxTotal * f);
      return `<line x1="${x}" y1="${padT - 4}" x2="${x}" y2="${svgH - padB}" stroke="var(--chart-grid, var(--line))" stroke-opacity="0.18" stroke-dasharray="${f === 0 ? '' : '3 3'}" /><text x="${x}" y="${svgH - 6}" text-anchor="middle" fill="var(--chart-label, var(--text-dim))" font-size="9.5">${fmt(val)}</text>`;
    }).join('');
    const barsSvg = shown.map((row, idx) => {
      const cy = padT + step * idx + step / 2;
      const y = (cy - barH / 2).toFixed(1);
      const totalW = Math.max(2, (row.total / maxTotal) * plotW);
      const seenW = row.seen ? Math.max(3, (row.seen / maxTotal) * plotW) : 0;
      const rInfo = riskMap.get(row.sys);
      const hasRisk = rInfo && rInfo.hits > 0;
      const label = row.label.replace(/过热器$/, '过热').replace(/再热器$/, '再热');
      return `<g class="op-svg-row" data-gap-sys="${esc(row.sys)}" role="button" tabindex="0" aria-label="${esc(row.label)}，已实际检查 ${row.seen} 根，未见记录 ${row.gaps} 根，台账共 ${row.total} 根，点击进入检修清单">
        <title>${esc(row.label)}：已检 ${fmt(row.seen)} / 台账 ${fmt(row.total)} 根（待核对 ${fmt(row.gaps)} 根）${hasRisk ? ` · 风险命中 ${rInfo.hits}/${rInfo.screened}` : ''}</title>
        <rect x="0" y="${(padT + step * idx).toFixed(1)}" width="${svgW}" height="${step.toFixed(1)}" fill="transparent" class="op-svg-hit" />
        <text x="${padL - 8}" y="${(cy + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-hi, var(--text))" font-size="11" font-weight="600">${esc(label)}</text>
        <rect x="${padL}" y="${y}" width="${totalW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="url(#opGapTrack)" stroke="var(--line)" stroke-opacity="0.45" />
        ${seenW ? `<rect x="${padL}" y="${y}" width="${seenW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="url(#opSeenFill)" />` : ''}
        ${hasRisk ? `<circle cx="${(padL + Math.min(totalW, Math.max(seenW, 6)) + 6).toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5" fill="${rInfo.high > 0 ? 'var(--danger)' : 'var(--warn)'}" />` : ''}
        <text x="${svgW - 6}" y="${(cy + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-dim)" font-size="10" font-variant-numeric="tabular-nums">${fmt(row.seen)}/${fmt(row.total)}</text>
      </g>`;
    }).join('');

    chart.innerHTML = shown.length ? `<svg class="op-dash-svg" viewBox="0 0 ${svgW} ${svgH}" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient id="opGapTrack" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" style="stop-color:var(--accent)" stop-opacity="0.16" />
          <stop offset="100%" style="stop-color:var(--accent)" stop-opacity="0.06" />
        </linearGradient>
        <linearGradient id="opSeenFill" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" style="stop-color:var(--ok)" stop-opacity="0.92" />
          <stop offset="100%" style="stop-color:var(--accent)" stop-opacity="0.95" />
        </linearGradient>
      </defs>
      <text x="10" y="18" fill="var(--chart-title, var(--text-hi))" font-size="12" font-weight="700">受热面实际检查覆盖与台账规模</text>
      <text x="${svgW - 8}" y="18" text-anchor="end" fill="var(--text-dim)" font-size="10">实色=已检 · 浅条=未检缺口 · 点击下钻</text>
      ${grid}
      ${barsSvg}
    </svg>` : '<p class="op-empty" style="padding:24px;text-align:center;">当前范围没有台账管位。</p>';

    chart.onclick = event => {
      const target = event.target.closest('[data-gap-sys]');
      if (target) openDashboardMaintenance(target.dataset.gapSys, unit);
    };
    chart.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target.closest('[data-gap-sys]');
      if (target) { event.preventDefault(); openDashboardMaintenance(target.dataset.gapSys, unit); }
    };

    const risks = el('dashboardSurfaceList');
    if (!risks) return;
    const labels = new Map(rows.map(row => [row.sys, row.label]));
    const ranked = rows.map(row => {
      const rInfo = riskMap.get(row.sys) || { screened: 0, hits: 0, high: 0 };
      const rate = rInfo.screened ? Math.round(rInfo.hits / rInfo.screened * 100) : 0;
      const tone = rInfo.high > 0 ? 'danger' : rInfo.hits > 0 ? 'warn' : rInfo.screened > 0 ? 'ok' : '';
      return { ...row, ...rInfo, rate, tone };
    }).sort((a, b) => b.high - a.high || b.hits - a.hits || b.screened - a.screened || b.gaps - a.gaps).slice(0, 5);

    risks.innerHTML = ranked.map(item => `
      <button type="button" class="surface-item ${item.tone}" onclick="openDashboardMaintenance('${esc(item.sys)}','${esc(unit)}')">
        <span class="surface-name">${esc(labels.get(item.sys) || item.sys)} · ${esc(item.sys)}</span>
        <span class="surface-bar"><span style="width:${item.screened ? Math.max(8, item.rate) : 0}%"></span></span>
        <span class="surface-score">${item.screened ? `${item.hits}/${item.screened}` : '待检'}</span>
        <span class="surface-meta">${item.screened ? (item.high ? `高风险 ${item.high} 根 · 已检 ${fmt(item.seen)}` : `命中 ${item.hits} 根 · 已检 ${fmt(item.seen)}`) : `未见实际检查 · 台账 ${fmt(item.total)} 根`}</span>
      </button>`).join('') || '<p class="op-empty">当前机组暂无受热面台账。</p>';
  }

  function number(value) {
    const text = String(value ?? '').trim();
    return /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : null;
  }
  function stockModel(rows, metric) {
    const groups = new Map();
    let filled = 0;
    rows.forEach((row, index) => {
      const n = number(row[metric]);
      if (n === null || (metric === 'stockQty' && !Number.isInteger(n))) return;
      filled++;
      const name = [row.spec, row.material].filter(Boolean).join(' · ') || '未填写规格/材质';
      if (!groups.has(name)) groups.set(name, { name, value: 0, indices: [] });
      const group = groups.get(name);
      group.value += n;
      group.indices.push(index);
    });
    return { filled, groups: [...groups.values()].sort((a,b) => b.value - a.value || a.name.localeCompare(b.name)) };
  }
  function renderStock(host, rows) {
    if (!host) return;
    const state = { metric: 'stockQty' };
    if (!stockModel(rows, state.metric).filled && stockModel(rows, 'totalLengthM').filled) state.metric = 'totalLengthM';
    function draw() {
      const {filled, groups} = stockModel(rows, state.metric);
      const unit = state.metric === 'stockQty' ? '根' : '米';
      const max = groups[0]?.value || 1;
      host.innerHTML = `<header class="op-chart-head"><div><h3>已登记备件库存</h3><p>${filled} / ${rows.length} 项有有效填报 · 未填写不计作零</p></div><label>单位 <select aria-label="库存单位"><option value="stockQty">根数</option><option value="totalLengthM">长度</option></select></label></header>
        <div class="op-bars">${groups.map(g => `<button type="button" class="op-bar" data-stock-row="${g.indices.join(',')}"><span>${esc(g.name)}</span><span class="op-track"><i style="--op-value:${ratio(g.value, max)}%"></i></span><b>${fmt(g.value)} ${unit}</b></button>`).join('') || '<p class="op-empty">当前单位暂无有效库存填报。可展开材料明细维护。</p>'}</div>`;
      const select = host.querySelector('select');
      select.value = state.metric;
      select.onchange = () => { state.metric = select.value; draw(); host.querySelector('select').focus(); };
    }
    host.onclick = event => {
      const button = event.target.closest('[data-stock-row]');
      const details = el('material-records');
      if (!button || !details) return;
      const indices = new Set(button.dataset.stockRow.split(','));
      details.open = true;
      details.querySelectorAll('[data-material-row]').forEach(row => { row.hidden = !indices.has(row.dataset.materialRow); });
      el('material-clear-selection').hidden = false;
      details.scrollIntoView({ block: 'start' });
    };
    draw();
  }
  window.BTOperationalCharts = { renderDashboard, renderStock, stockModel };
})();
