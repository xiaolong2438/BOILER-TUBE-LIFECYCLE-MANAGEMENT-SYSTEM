/* 只读分析：图形、下钻和报告共用同一组原始行，不改变录入、批量操作及导出范围。 */
(function (root) {
  'use strict';
  const INSPECTIONS = ['测厚', '硬度', '无损检测', '金相分析', '割管取样', '检修维护', '其他检测'];
  const REPLACEMENT = '更换登记';
  const AGES = ['未见记录', '<6年', '6–<8年', '8–<10年', '10–<12年', '≥12年'];
  const UNKNOWN_AGE = '年限待核实';
  const MONTH_TONES = ['cyan', 'violet', 'green', 'blue', 'pink', 'mint', 'gray', 'replacement'];
  const AGE_TONES = ['missing', 'mint', 'cyan', 'blue', 'warn', 'danger', 'unknown'];
  const PAGE_SIZE = 25;

  const UNBATCHED = '未标明检修批次';

  function batchOf(record) {
    const raw = String(record.batch || '').trim();
    if (raw) return raw;
    const src = String(record.sourceId || '').trim();
    const bang = src.indexOf('!');
    if (bang > 0 && /(?:[A-Za-z]修|检修|大修|小修|临修)/.test(src.slice(0, bang))) return src.slice(0, bang).trim();
    return UNBATCHED;
  }
  function batchSortKey(label) {
    if (label === UNBATCHED) return '9999-zz';
    const y = label.match(/(20\d{2}|19\d{2})/)?.[1] || '9998';
    return `${y}-${label}`;
  }
  function inspectionType(r) {
    const type = String(r.type || '').trim();
    // 只以登记类型归类，不从一条描述中推断多项工作；计划行与生命周期事件不计作实绩。
    if (/报废|安装投运|更换|换管|计划/.test(type) || /^计划项[：:]/.test(String(r.desc || '').trim())) return '';
    if (/测厚|壁厚|厚度/.test(type)) return INSPECTIONS[0];
    if (/硬度/.test(type)) return INSPECTIONS[1];
    if (/无损|射线|超声|渗透|磁粉|涡流|\b(?:UT|RT|PT|MT|ET|NDT)\b/i.test(type)) return INSPECTIONS[2];
    if (/金相/.test(type)) return INSPECTIONS[3];
    if (/割管|取样/.test(type)) return INSPECTIONS[4];
    if (/检修|维护/.test(type)) return INSPECTIONS[5];
    return /检|测|试验|探伤|外观|防磨防爆/.test(type) ? INSPECTIONS[6] : '';
  }
  function add(groups, key, label, column, row) {
    if (!groups.has(key)) groups.set(key, { key, label, cells: new Map(), total: 0 });
    const group = groups.get(key);
    if (!group.cells.has(column)) group.cells.set(column, []);
    group.cells.get(column).push(row);
    group.total++;
  }
  function batchData(events, replacements) {
    const groups = new Map(), present = new Set();
    let unbatched = 0, excluded = 0, total = 0;
    function collect(record, type) {
      if (!type) { excluded++; return; }
      const batch = batchOf(record);
      if (batch === UNBATCHED) unbatched++;
      add(groups, batch, batch, type, record);
      present.add(type); total++;
    }
    events.forEach(r => collect(r, inspectionType(r)));
    replacements.forEach(r => collect(r, REPLACEMENT));
    return {
      groups: [...groups.values()].sort((a,b) => batchSortKey(a.key).localeCompare(batchSortKey(b.key), 'zh-CN')),
      columns: [...INSPECTIONS.filter(c => present.has(c)), REPLACEMENT],
      total, unbatched, excluded
    };
  }
  const monthlyData = batchData;
  function heatData(rows, surface) {
    const groups = new Map();
    let total = 0, invalid = false;
    for (const r of rows) {
      if (surface !== 'all' && r.sys !== surface) continue;
      // 复用检修模块已经判定的 threshold，不重新计算年差或舍入边界。
      const column = !r.hasRecord ? AGES[0] : !Number.isFinite(r.yearsSince) ? UNKNOWN_AGE : ({0:AGES[1],6:AGES[2],8:AGES[3],10:AGES[4],12:AGES[5]})[r.threshold] || UNKNOWN_AGE;
      if (column === UNKNOWN_AGE) invalid = true;
      add(groups, r.sys, [r.sys, r.label].filter(Boolean).join(' · '), column, r); total++;
    }
    return { groups: [...groups.values()].sort((a,b) => a.key.localeCompare(b.key)), columns: invalid ? [...AGES, UNKNOWN_AGE] : AGES, total };
  }
  const boilerLabel = b => b === 'all' ? '全部机组' : `${b}号机组`;
  function monthlyScope(o) {
    return [boilerLabel(o.boiler), o.sys.length ? o.sys.join('、') : '全部受热面', o.codeQuery && `管码包含 ${o.codeQuery}`, o.typeFilter && `事件类型：${o.typeFilter}`, o.dateRange.from || o.dateRange.to ? `日期：${o.dateRange.from || '不限起日'} 至 ${o.dateRange.to || '不限止日'}` : '全部日期'].filter(Boolean).join(' · ');
  }
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = String(text);
    if (cls) node.className = cls;
    return node;
  }
  function button(text, click, cls = 'btn btn-outline') {
    const node = el('button', text, cls); node.type = 'button'; node.addEventListener('click', click); return node;
  }
  function hostBefore(id, anchorId) {
    let host = document.getElementById(id);
    if (!host) {
      const anchor = document.getElementById(anchorId)?.closest('.card');
      if (!anchor) return null;
      host = el('section', null, 'card wv-panel'); host.id = id; anchor.before(host);
    }
    return host;
  }
  function codeLink(code) {
    if (!code) return el('span', '—');
    const link = button(code, () => root.openTubeProfile(code, { profileOnly: true }), 'wv-code');
    link.setAttribute('aria-label', `打开 ${code} 管段档案`); return link;
  }
  function addCell(tr, tag, value, scope) {
    const node = el(tag);
    if (scope) node.scope = scope;
    if (value && typeof value === 'object') node.append(value); else node.textContent = value == null || value === '' ? '—' : String(value);
    tr.append(node); return node;
  }
  function tableWithHeaders(headers, label) {
    const wrap = el('div', null, 'wv-scroll'), table = el('table'), head = el('thead'), tr = el('tr'), body = el('tbody');
    table.setAttribute('aria-label', label); headers.forEach(h => addCell(tr, 'th', h, 'col'));
    head.append(tr); table.append(head, body); wrap.append(table); return { wrap, body };
  }
  function detailsFields(r, heat) {
    const boiler = r.boiler || String(r.code || r.oldCode || r.newCode || '').match(/^[12]/)?.[0];
    const unit = boiler ? `${boiler}号` : '未指定';
    if (heat) return [unit, codeLink(r.code), r.location, r.lastDate || '未见记录', r.lastType, r.lastSource, Number.isFinite(r.yearsSince) ? r.yearsSince.toFixed(1) : '—'];
    const codes = el('span');
    if (r.oldCode || r.newCode) codes.append(codeLink(r.oldCode), ' → ', codeLink(r.newCode)); else codes.append(codeLink(r.code));
    return [r.date, unit, codes, r.type || REPLACEMENT, r.thickness, r.hardness, r.desc || r.reason, r.sourceId || r.ts];
  }
  const countOf = (group, column) => column === null ? group.total : group.cells.get(column)?.length || 0;
  function percent(count, total) {
    const value = (100 * count / total).toFixed(1);
    if (count > 0 && value === '0.0') return '<0.1%';
    if (count < total && value === '100.0') return '>99.9%';
    return `${value}%`;
  }
  const fmt = n => n.toLocaleString();
  const peakGroup = model => model.groups.reduce((best, g) => !best || g.total > best.total ? g : best, null);
  function toneFor(column, heat) {
    return heat ? AGE_TONES[[...AGES, UNKNOWN_AGE].indexOf(column)] : MONTH_TONES[column === REPLACEMENT ? MONTH_TONES.length - 1 : INSPECTIONS.indexOf(column)];
  }
  function countScale(peak) {
    // 以整条/根为最小刻度，较大数量用统一的 1/2/5 × 10ⁿ 刻度。
    const rough = Math.max(1, peak / 4), magnitude = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 5, 10].find(n => n * magnitude >= rough) * magnitude;
    const steps = Math.ceil(peak / step);
    return Array.from({ length: steps + 1 }, (_, i) => i * step);
  }
  function heatOverview(model) {
    const total = model.total;
    const missing = model.groups.reduce((n, g) => n + countOf(g, AGES[0]), 0);
    const covered = total - missing;
    const recent = model.groups.reduce((n, g) => n + countOf(g, AGES[1]), 0);
    const overdue = Math.max(0, covered - recent);
    const covRatio = total ? covered / total : 0;
    const r = 34, c = 2 * Math.PI * r;
    const dash = (covRatio * c).toFixed(2);
    const box = el('div', null, 'wv-kpi-hero');
    const donut = el('div', null, 'wv-kpi-ring');
    donut.innerHTML = `<svg viewBox="0 0 88 88" aria-hidden="true">
      <circle class="wv-ring-bg" cx="44" cy="44" r="${r}" />
      <circle class="wv-ring-fg" cx="44" cy="44" r="${r}" stroke-dasharray="${dash} ${c.toFixed(2)}" />
    </svg><div class="wv-ring-center"><strong>${total ? percent(covered, total) : '—'}</strong><span>已检覆盖</span></div>`;
    const cards = el('div', null, 'wv-kpi-cards');
    const items = [
      ['台账管位总量', fmt(total), '当前筛选范围', 'accent'],
      ['已有检查记录', fmt(covered), total ? `占比 ${percent(covered, total)}` : '—', 'ok'],
      ['未见检查记录', fmt(missing), total ? `占比 ${percent(missing, total)}` : '—', 'muted'],
      ['6年以上超期', fmt(overdue), overdue ? '需优先安排复测' : '当前已检管位均在6年内', overdue ? 'warn' : 'ok']
    ];
    for (const [k, v, subText, tone] of items) {
      const card = el('div', null, `wv-kpi-card wv-tone-${tone}`);
      card.append(el('span', k, 'wv-kpi-k'), el('strong', v, 'wv-kpi-v'), el('small', subText, 'wv-kpi-s'));
      cards.append(card);
    }
    box.append(donut, cards);
    return box;
  }
  function legend(model, heat) {
    const list = el('ul', null, 'wv-legend'); list.setAttribute('aria-label', heat ? '年限分档图例' : '登记类别图例');
    for (const column of model.columns) {
      const item = el('li'), swatch = el('span', null, 'wv-swatch');
      swatch.dataset.tone = toneFor(column, heat); swatch.setAttribute('aria-hidden', 'true');
      const sum = model.groups.reduce((n, g) => n + countOf(g, column), 0);
      item.append(swatch, column, el('em', fmt(sum), 'wv-legend-num')); list.append(item);
    }
    return list;
  }
  function monthlySummary(model) {
    const peak = peakGroup(model);
    const peaks = model.groups.filter(g => g.total === peak.total);
    const counts = model.columns.map(column => model.groups.reduce((n, g) => n + countOf(g, column), 0));
    const highest = Math.max(...counts);
    const leaders = model.columns.filter((_, i) => counts[i] === highest).join('、');
    const batch = peaks.length === 1 ? peak.label : `${peak.label} 等 ${peaks.length} 个批次并列`;
    return `工作量最高：${batch}，${fmt(peak.total)} 条；当前范围主要类别：${leaders}（${leaders.includes('、') ? '各 ' : ''}${fmt(highest)} 条）。`;
  }
  function monthlyChart(model, mark) {
    const ticks = countScale(peakGroup(model).total), max = ticks[ticks.length - 1];
    const chart = el('div', null, 'wv-month-chart');
    chart.setAttribute('role', 'group'); chart.setAttribute('aria-label', '检修批次分类堆叠柱图');
    chart.append(el('div', '登记数量（条）', 'wv-axis-name'));
    const layout = el('div', null, 'wv-month-layout');
    const axis = el('div', null, 'wv-month-axis'); axis.setAttribute('aria-hidden', 'true');
    for (const value of ticks) {
      const label = el('span', fmt(value)); label.style.setProperty('--wv-pos', `${value / max * 100}%`); axis.append(label);
    }
    const scroll = el('div', null, 'wv-month-scroll'), timeline = el('div', null, 'wv-month-timeline');
    timeline.style.setProperty('--wv-months', model.groups.length);
    const grid = el('div', null, 'wv-month-grid'); grid.setAttribute('aria-hidden', 'true');
    for (const value of ticks) {
      const line = el('span', null, 'wv-gridline');
      line.style.setProperty('--wv-pos', `${value / max * 100}%`); grid.append(line);
    }
    timeline.append(grid);
    for (const g of model.groups) {
      const item = el('div', null, 'wv-month-item'), plot = el('div', null, 'wv-month-plot');
      const totalHit = mark(g, null, '', 'wv-month-hit');
      const stack = el('div', null, 'wv-month-stack');
      stack.style.setProperty('--wv-size', `${g.total / max * 100}%`);
      for (const column of model.columns) {
        const count = countOf(g, column); if (!count) continue;
        const segment = mark(g, column, '', 'wv-segment', `${fmt(count)} 条`);
        segment.dataset.tone = toneFor(column, false); segment.style.setProperty('--wv-size', `${count / g.total * 100}%`);
        stack.append(segment);
      }
      const totalLabel = el('span', fmt(g.total), 'wv-month-value');
      totalLabel.setAttribute('aria-hidden', 'true'); totalLabel.style.setProperty('--wv-ratio', g.total / max);
      const monthLabel = el('span', g.label, 'wv-month-label'); monthLabel.setAttribute('aria-hidden', 'true');
      totalHit.append(totalLabel, monthLabel);
      plot.append(totalHit, stack); item.append(plot);
      timeline.append(item);
    }
    scroll.append(timeline); layout.append(axis, scroll); chart.append(layout); return chart;
  }
  function heatChart(model, mode, mark) {
    const share = mode === 'share';
    const ticks = share ? [0, 25, 50, 75, 100] : countScale(peakGroup(model).total);
    const max = ticks[ticks.length - 1];
    const chart = el('div', null, 'wv-heat-chart');
    chart.setAttribute('role', 'group'); chart.setAttribute('aria-label', share ? '受热面年限分档 · 按各受热面管位总数归一化' : '受热面年限分档 · 按管数');
    chart.append(el('div', share ? '占本受热面台账管位比例（%）' : '同一数量尺度（根）', 'wv-axis-name'));
    const axis = el('div', null, 'wv-heat-axis'); axis.setAttribute('aria-hidden', 'true');
    for (const value of ticks) axis.append(el('span', share ? `${value}%` : fmt(value)));
    chart.append(axis);
    for (const g of model.groups) {
      const item = el('div', null, 'wv-heat-item');
      const label = mark(g, null, g.label, 'wv-heat-label');
      const covered = g.total - countOf(g, AGES[0]);
      label.append(el('span', `已检 ${fmt(covered)}（${percent(covered, g.total)}） · 共 ${fmt(g.total)} 根`, 'wv-heat-total'));
      const track = el('div', null, 'wv-heat-track'), stack = el('div', null, 'wv-heat-stack');
      stack.style.setProperty('--wv-size', `${share ? 100 : g.total / max * 100}%`);
      for (const column of model.columns) {
        const count = countOf(g, column); if (!count) continue;
        const slice = count / g.total, value = share ? percent(count, g.total) : fmt(count);
        const segment = mark(g, column, '', 'wv-segment', `${fmt(count)} / ${fmt(g.total)} 根（${percent(count, g.total)}）`);
        segment.dataset.tone = toneFor(column, true); segment.style.setProperty('--wv-size', `${slice * 100}%`);
        if ((share ? slice : count / max) >= .09) {
          const segmentValue = el('span', value); segmentValue.setAttribute('aria-hidden', 'true'); segment.append(segmentValue);
        }
        stack.append(segment);
      }
      track.append(stack); item.append(label, track); chart.append(item);
    }
    return chart;
  }
  const views = new WeakMap();
  function render(host, model, config) {
    const { heat, title, scope, note } = config;
    const unit = heat ? '根' : '条', dim = heat ? '受热面' : '检修批次';
    const previous = views.get(host);
    const state = previous?.scope === scope ? previous : { scope, key: null, column: null, page: 0, mode: previous?.mode || 'share', breakdownOpen: false };
    views.set(host, state);
    host.classList.add('wv-panel'); host.setAttribute('aria-label', title);
    const heading = el('div', null, 'wv-heading'); heading.append(el('h3', title));
    const sub = el('p', `${scope} · 共 ${model.total.toLocaleString()} ${unit}`, 'wv-scope');
    const hint = el('p', note, 'wv-note');
    const drill = el('div', null, 'wv-drill');
    let selectedButton = null;
    const activeMarks = [], modeButtons = new Map();
    const selectedGroup = () => model.groups.find(g => g.key === state.key);
    const rowsOf = g => state.column === null ? [...g.cells.values()].flat() : g.cells.get(state.column) || [];
    if (!selectedGroup() || !countOf(selectedGroup(), state.column)) { state.key = null; state.column = null; state.page = 0; }
    const selectionName = g => `${g.label} · ${state.column || '合计'}`;
    const reportButton = button('加入报告', () => {
      const g = selectedGroup(), share = heat && state.mode === 'share';
      const value = (group, column) => {
        const count = countOf(group, column);
        return share ? `${percent(count, group.total)}（${count} 根）` : String(count);
      };
      const report = g ? {
        columns: [dim, heat ? '距上次检查年限' : '登记类别', `数量（${unit}）`, ...(heat ? ['台账管位分母（根）', '占本受热面比例'] : [])],
        rows: [[g.label, state.column || '合计', String(countOf(g, state.column)), ...(heat ? [String(g.total), percent(countOf(g, state.column), g.total)] : [])]]
      } : {
        columns: [dim, ...model.columns, `合计（${unit}）`],
        rows: model.groups.map(row => [row.label, ...model.columns.map(c => value(row, c)), String(row.total)])
      };
      const display = heat ? (share ? '按比例（各受热面台账管位为分母）；' : '按管数；') : '';
      root.addOperationalVizToReport({ title, scope: `${scope}；${display}${g ? '选中：' + selectionName(g) + '。' : ''}${note}`, unit: share ? '% / 根' : unit, ...report });
    });
    reportButton.disabled = !model.total || typeof root.addOperationalVizToReport !== 'function'; heading.append(reportButton);
    const announce = el('div', '', 'wv-sr-only'); announce.setAttribute('role', 'status');
    function setPressed() {
      for (const mark of activeMarks) {
        const active = state.key === mark.key && state.column === mark.column;
        mark.node.setAttribute('aria-pressed', String(active));
        if (active && !selectedButton) selectedButton = mark.node;
      }
    }
    function drawDetails() {
      drill.replaceChildren(); const g = selectedGroup();
      if (!g) return;
      const rows = rowsOf(g), pages = Math.ceil(rows.length / PAGE_SIZE);
      state.page = Math.max(0, Math.min(state.page, pages - 1));
      const start = state.page * PAGE_SIZE;
      const tools = el('div', null, 'wv-tools');
      const amount = heat ? `${fmt(rows.length)} / ${fmt(g.total)} 根（${percent(rows.length, g.total)}）` : `共 ${fmt(rows.length)} ${unit}`;
      const heading = el('strong', `${selectionName(g)}：${amount}`);
      tools.append(heading, button('清除图上选择', () => {
        state.key = null; state.column = null; state.page = 0; setPressed();
        selectedButton?.focus(); selectedButton = null; drawDetails(); announce.textContent = '已清除图上选择';
      }));
      const { wrap, body } = tableWithHeaders(heat ? ['机组','管段编码','位置','上次记录日期','记录类型','来源','距今年限（年）'] : ['日期','机组','管段编码','登记类型','厚度（mm）','硬度（HB）','详细数据 / 结论','记录编号'], '选中单元的原始明细');
      for (const row of rows.slice(start, start + PAGE_SIZE)) { const tr = el('tr'); detailsFields(row, heat).forEach(v => addCell(tr,'td',v)); body.append(tr); }
      const nav = el('div', null, 'wv-tools');
      function pageButton(label, delta, disabled) {
        const b = button(label, () => { state.page += delta; drawDetails(); const next = drill.querySelector(`[data-page="${delta}"]:not(:disabled)`) || drill.querySelector('[data-page]:not(:disabled)'); next?.focus(); });
        b.disabled = disabled; b.dataset.page = String(delta); return b;
      }
      nav.append(el('span', `显示 ${start + 1}–${Math.min(rows.length,start + PAGE_SIZE)}，第 ${state.page + 1}/${pages} 页`));
      if (pages > 1) nav.append(pageButton('上一页', -1, !state.page), pageButton('下一页', 1, state.page >= pages - 1));
      drill.append(tools, wrap, nav);
    }
    host.replaceChildren(heading, sub, hint);
    if (!model.total) { host.append(el('p', heat ? '当前范围内没有台账管位。' : '当前范围内没有可统计的检测或更换记录。', 'wv-empty')); return; }
    function mark(g, column, text, cls, detail) {
      const count = countOf(g, column);
      const b = button(text, () => {
        selectedButton = b; state.key = g.key; state.column = column; state.page = 0;
        setPressed(); drawDetails(); announce.textContent = `${selectionName(g)}，${fmt(count)} ${unit}，明细已展开`;
        drill.scrollIntoView({ block: 'nearest' });
      }, cls);
      activeMarks.push({ key: g.key, column, node: b });
      const name = `${g.label}，${column || '合计'}，${detail || `${fmt(count)}${unit}`}，查看明细`;
      b.setAttribute('aria-label', name); b.title = name;
      return b;
    }
    if (heat) {
      const controls = el('div', null, 'wv-modes');
      controls.setAttribute('role', 'group'); controls.setAttribute('aria-label', '检修图显示方式');
      for (const [mode, label] of [['share','按比例'], ['count','按管数']]) {
        const control = button(label, () => {
          if (state.mode === mode) return;
          state.mode = mode; render(host, model, config)?.get(mode)?.focus();
        });
        control.setAttribute('aria-pressed', String(state.mode === mode)); controls.append(control);
        modeButtons.set(mode, control);
      }
      host.append(heatOverview(model), controls, legend(model, true), heatChart(model, state.mode, mark));
    } else {
      host.append(el('p', monthlySummary(model), 'wv-insight'), legend(model, false), monthlyChart(model, mark));
    }
    const breakdown = el('details', null, 'wv-breakdown');
    breakdown.open = state.breakdownOpen;
    breakdown.addEventListener('toggle', () => { if (breakdown.parentNode === host) state.breakdownOpen = breakdown.open; });
    const { wrap, body } = tableWithHeaders([dim, ...model.columns, `合计（${unit}）`], `${title} · 精确值`);
    wrap.classList.add('wv-matrix');
    for (const g of model.groups) {
      const tr = el('tr'); addCell(tr,'th',g.label,'row');
      for (const c of [...model.columns, null]) {
        const count = countOf(g, c);
        const text = heat && state.mode === 'share' && c !== null ? `${percent(count, g.total)}（${fmt(count)} 根）` : fmt(count);
        const detail = heat && c !== null ? `${fmt(count)} / ${fmt(g.total)} 根（${percent(count, g.total)}）` : null;
        addCell(tr,'td',count ? mark(g, c, text, 'wv-exact', detail) : text);
      }
      body.append(tr);
    }
    breakdown.append(el('summary', '查看图表精确值'), wrap);
    host.append(breakdown, announce, drill); setPressed(); drawDetails();
    return modeButtons;
  }
  function renderMonthly(events, replacements, o) {
    const host = hostBefore('dm-workload-viz','dm-table-body'); if (!host) return;
    const model = batchData(events, replacements);
    const omitted = [model.excluded && `${model.excluded} 条非检测事件`].filter(Boolean).join('、');
    const unbatchedNote = model.unbatched ? `其中 ${model.unbatched} 条未标明检修批次，已单列。` : '';
    render(host, model, { title:'历次检修检测与换管分布', scope:monthlyScope(o), heat:false, note:`炉管检测仅在停炉检修获取，按检修批次统计而非逐月连续。点击柱顶合计查看整批，点击色块查看该类。更换只计登记，不重复计算报废或投运事件。${unbatchedNote}${omitted ? `未纳入：${omitted}。` : ''}` });
  }
  function renderHeatmap(rows, o) {
    const host = hostBefore('maintenance-overdue-heatmap','maintenanceOverdueBody'); if (!host) return;
    const scope = `${boilerLabel(o.boiler)} · ${o.surface === 'all' ? '全部受热面' : o.surface} · 基准年 ${o.startYear}`;
    render(host, heatData(rows,o.surface), { title:'受热面检查年限分布', scope, heat:true, note:'每个管位只入一档，沿用最近检查或更换登记；未见记录不等于从未检测。点击色块核对管位、最近记录和来源。超期阈值仅影响超期清单，停炉计划不计作已检查。' });
  }
  root.BTWorkloadViz = { renderMonthly, renderHeatmap, batchData, monthlyData, heatData };
})(typeof window === 'undefined' ? globalThis : window);
