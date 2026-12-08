/* 管段页只读视图。计算由可见页刷新/显式切换触发，不遍历全量台账。 */
(() => {
  'use strict';
  const PAGE = 10;
  const assertions = { confirmed: '确认', uncertain: '待核实', negated: '否定' };
  const state = { mode: 'margin', unit: 'all', surface: '', group: 'known', page: 0, code: '', cell: '', detailPage: 0 };
  const unitName = () => state.unit === 'all' ? '全部机组' : `${state.unit}号炉`;
  const surfaceOf = code => getCodeSystem(code) || '未标明';
  const surfaceName = () => state.surface ? drawingSurfaceLabel(state.surface) : '全部受热面';
  const inSurface = sys => !state.surface || sys === state.surface;
  const mm = n => Number.isFinite(n) ? Number(n.toFixed(3)).toString() : '—';
  const pipe = info => ({ straight: '直管', bend: '弯管外侧' })[info.pipeType] || '未指定管型';
  const byId = id => document.getElementById(id);
  const h = value => escapeHTML(value);
  const inUnit = code => codeMatchesDashboardUnit(code, state.unit);

  function activeServiceCodes() {
    const retired = new Map(), installed = new Map(), codes = new Set();
    const latest = (map, code, date) => {
      if (!code) return;
      const key = normalizedTubeCode(code), day = String(date || '');
      if (!map.has(key) || day > map.get(key)) map.set(key, day);
    };
    userDB.replacements.forEach(r => {
      latest(retired, r.oldCode, r.date); latest(installed, r.newCode, r.date);
      if (r.newCode && inUnit(r.newCode)) codes.add(normalizedTubeCode(r.newCode));
    });
    for (const e of userDB.events) {
      if (!e.code || !inUnit(e.code)) continue;
      if (/报废更换|更换为/.test(`${e.type || ''} ${e.desc || ''}`)) latest(retired, e.code, e.date);
      else codes.add(normalizedTubeCode(e.code));
    }
    const active = [];
    for (const code of codes) {
      if (retired.has(code) && !(installed.get(code) && installed.get(code) >= retired.get(code))) continue;
      active.push(code);
    }
    return active;
  }

  function margins() {
    return cachedTubeData('tube-viz:margin:' + state.unit, () => {
      const known = [], unknown = [];
      for (const code of activeServiceCodes()) {
        const point = extractThicknessData(code, { includeSystem: false }).at(-1);
        if (!point) continue;
        const info = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
        const warning = assessReplacementWarning(point.val, info);
        (Number.isFinite(warning.margin) ? known : unknown).push({ code, point, info, warning });
      }
      known.sort((a,b) => a.warning.margin - b.warning.margin || a.code.localeCompare(b.code));
      unknown.sort((a,b) => a.code.localeCompare(b.code));
      return { known, unknown };
    });
  }

  function hardnessList() {
    return cachedTubeData('tube-viz:hardness:' + state.unit, () => {
      const known = [], unknown = [];
      for (const code of activeServiceCodes()) {
        const records = currentTubeEvents(code)
          .filter(e => sameTubeMeasurement(e.code, code))
          .map(e => ({
            date: String(e.date || '').trim(),
            datePrecision: String(e.datePrecision || '').trim(),
            val: parseFloat(e.hardness),
            material: String(e.material || '').trim(),
            batch: String(e.batch || '').trim(),
            sourceId: String(e.sourceId || '').trim(),
            type: String(e.type || '').trim(),
            ts: e.ts ?? null
          }))
          .filter(r => Number.isFinite(r.val) && r.val > 0)
          .sort((a, b) => a.date.localeCompare(b.date) || (a.ts || 0) - (b.ts || 0));
        if (!records.length) continue;
        const latestDate = records[records.length - 1].date;
        const latestGroup = records.filter(r => r.date === latestDate);
        const latestRec = latestGroup[latestGroup.length - 1];
        const material = latestRec.material || getTubeMaterialText(code) || resolveMaterialTheoryThickness(code, selectedTubePipeType(code))?.row?.material || '';
        const ref = getHardnessMaterialRef(material);
        const firstVal = records[0].val;
        const delta = records.length >= 2 ? latestRec.val - firstVal : null;
        if (!ref) {
          unknown.push({ code, val: latestRec.val, date: latestDate, datePrecision: latestRec.datePrecision, material, ref: null, status: 'unknown', label: '缺少材质参考区间', deviation: null, delta, records, latestGroup });
          continue;
        }
        const high = latestRec.val > ref.high;
        const low = latestRec.val < ref.low;
        const status = high ? 'high' : low ? 'low' : 'normal';
        const label = high ? `超上限 +${Math.round(latestRec.val - ref.high)} HB` : low ? `偏低软化 -${Math.round(ref.low - latestRec.val)} HB` : '材质区间内';
        const deviation = high ? latestRec.val - ref.high : low ? ref.low - latestRec.val : 0;
        const edgeGap = Math.min(latestRec.val - ref.low, ref.high - latestRec.val);
        known.push({ code, val: latestRec.val, date: latestDate, datePrecision: latestRec.datePrecision, material, ref, status, label, deviation, edgeGap, delta, records, latestGroup });
      }
      known.sort((a, b) => (b.deviation - a.deviation) || ((a.status === 'normal' ? 1 : 0) - (b.status === 'normal' ? 1 : 0)) || (a.edgeGap - b.edgeGap) || a.code.localeCompare(b.code));
      unknown.sort((a, b) => a.code.localeCompare(b.code));
      return { known, unknown };
    });
  }

  function filteredHardness() {
    const model = hardnessList();
    return state.surface ? { known: model.known.filter(r => inSurface(surfaceOf(r.code))), unknown: model.unknown.filter(r => inSurface(surfaceOf(r.code))) } : model;
  }

  function filteredMargins() {
    const model = margins();
    return state.surface ? { known: model.known.filter(r => inSurface(surfaceOf(r.code))), unknown: model.unknown.filter(r => inSurface(surfaceOf(r.code))) } : model;
  }

  // Same fact and contradiction keys as collectAICompositeSignals, scoped to the physical
  // measurement. Do not run a trend fit or rescan a tube's complete history per finding.
  function findings() {
    return cachedTubeData('tube-viz:findings:' + state.unit, () => {
      const facts = new Map(), polarities = new Map();
      for (const event of userDB.events) {
        if (!event.code || !inUnit(event.code) || ['报废更换','安装投运'].includes(event.type)) continue;
        const code = normalizedTubeCode(event.code);
        for (const f of classifyInspectionFindings(event)) {
          const subject = JSON.stringify([code, f.sourceKey, f.keyword]);
          const key = JSON.stringify([subject, f.assertion, f.clause]);
          if (facts.has(key)) continue;
          if (!polarities.has(subject)) polarities.set(subject, new Set());
          polarities.get(subject).add(f.assertion);
          facts.set(key, { ...f, code, subject, event });
        }
      }
      const surfaces = new Set(), keywords = new Set(), cells = new Map();
      for (const f of facts.values()) {
        const polarity = polarities.get(f.subject);
        if (polarity.has('confirmed') && polarity.has('negated')) { f.assertion = 'uncertain'; f.conflict = true; }
        const sys = surfaceOf(f.code);
        surfaces.add(sys); keywords.add(f.keyword);
        const key = JSON.stringify([sys, f.keyword]);
        if (!cells.has(key)) cells.set(key, { sys, keyword: f.keyword, confirmed: [], uncertain: [], negated: [] });
        cells.get(key)[f.assertion].push(f);
      }
      return { surfaces: [...surfaces].sort(), keywords: [...keywords].sort(), cells, total: facts.size };
    });
  }

  function filteredFindings() {
    const model = findings();
    if (!state.surface) return model;
    const cells = new Map([...model.cells].filter(([,c]) => inSurface(c.sys)));
    const rows = [...cells.values()];
    return {
      cells, surfaces: model.surfaces.filter(inSurface), keywords: [...new Set(rows.map(c => c.keyword))].sort(),
      total: rows.reduce((sum,c) => sum + c.confirmed.length + c.uncertain.length + c.negated.length, 0)
    };
  }

  function button(action, text, value = '', attrs = '') {
    return `<button type="button" class="tv-button" data-tv="${action}" data-key="${h(value)}" ${attrs}>${h(text)}</button>`;
  }
  function pager(action, page, count) {
    const pages = Math.ceil(count / PAGE);
    if (pages <= 1) return '';
    return `<nav class="tv-controls" aria-label="明细分页">${button(action,'上一页',page-1,page === 0 ? 'disabled' : '')}<span>第 ${page+1} / ${pages} 页 · 共 ${count} 项</span>${button(action,'下一页',page+1,page+1 === pages ? 'disabled' : '')}</nav>`;
  }
  const pressed = yes => `aria-pressed="${yes}"`;
  function header() {
    const observed = state.mode === 'margin'
      ? [...margins().known, ...margins().unknown].map(r => surfaceOf(r.code))
      : state.mode === 'hardness'
        ? [...hardnessList().known, ...hardnessList().unknown].map(r => surfaceOf(r.code))
        : findings().surfaces;
    const surfaces = [...new Set([...CODE_SYSTEMS.map(r => r.sys), ...observed, state.surface].filter(Boolean))];
    return `<div class="tv-header"><div><div class="tv-kicker">管段综合分析 · 本地记录</div><h3>壁厚裕量、硬度劣化与缺陷证据</h3></div><div class="tv-controls"><label>机组 <select data-tv-unit aria-label="管段图表机组">${['all','1','2'].map(u=>`<option value="${u}" ${u === state.unit ? 'selected' : ''}>${u === 'all' ? '全部机组' : u+'号炉'}</option>`).join('')}</select></label><label>受热面 <select data-tv-surface aria-label="管段图表受热面"><option value="">全部受热面</option>${surfaces.map(sys=>`<option value="${h(sys)}" ${sys === state.surface ? 'selected' : ''}>${h(drawingSurfaceLabel(sys))}</option>`).join('')}</select></label>${button('report','加入报告')}</div></div>
      <div class="tv-controls" role="group" aria-label="图表切换">${button('mode','壁厚裕量排序','margin',pressed(state.mode === 'margin'))}${button('mode','硬度劣化排行','hardness',pressed(state.mode === 'hardness'))}${button('mode','缺陷证据气泡矩阵','findings',pressed(state.mode === 'findings'))}</div>`;
  }
  function marginDetail(row) {
    const { code, point, info, warning } = row;
    return `<section class="tv-detail" tabindex="-1" data-tv-detail><h4>${h(code)} · 实测依据</h4><p>${h(point.dateStr)} · ${h(point.val)} mm · ${h(point.source)}</p><p>${h(pipe(info))} · 理论下限 ${mm(info.threshold)} mm · 裕量 ${mm(warning.margin)} mm · ${h(warning.label)}</p><p>阈值来源：${h(info.source)}${info.reason && info.source !== info.reason ? '；'+h(info.reason) : ''}</p>
      <details><summary>核对当日 ${point.observations.length} 条实测记录</summary><ul>${point.observations.map(o=>`<li>${h(o.dateStr)} · ${h(o.val)} mm · ${h(o.sourceId || (o.ts != null ? '本地记录 '+o.ts : o.source))}</li>`).join('')}</ul></details>
      <div class="tv-controls">${button('profile','打开寿命档案',code)}${button('trend','查看本地预测曲线',code)}${button('clear','清除选择')}</div></section>`;
  }
  function marginChart() {
    const model = filteredMargins(), known = state.group === 'known', list = model[state.group];
    state.page = Math.min(state.page, Math.max(0, Math.ceil(list.length/PAGE)-1));
    const rows = list.slice(state.page*PAGE, (state.page+1)*PAGE);
    const min = Math.min(-0.1, model.known[0]?.warning.margin ?? 0), max = Math.max(0.30, model.known.at(-1)?.warning.margin ?? 0);
    const x = value => 3 + 94*(value-min)/(max-min);
    const selected = list.find(r => r.code === state.code);
    const signed = v => (v > 0 ? '+' : '') + mm(v);
    const counts = model.known.reduce((acc,r) => (acc[r.warning.level]++, acc), { replace: 0, 'replace-soon': 0, normal: 0 });
    const axis = `<div class="tv-axis" aria-hidden="true"><span class="tv-axis-caption">管段（按裕量升序）</span><span class="tv-axis-track"><span class="tv-axis-zero">0</span><span class="tv-axis-near">+0.20</span><span class="tv-axis-end tv-axis-min">${signed(min)}</span><span class="tv-axis-end tv-axis-max">${signed(max)}</span></span><span class="tv-axis-caption">实测裕量（mm）</span></div>`;
    return `<h4>在役管段 · 最近实测壁厚裕量</h4><p class="tv-note">最近有效实测壁厚 − 对应管型理论下限（mm）。仅取当前服役期的日精度记录，同日多测取最小值；不含系统演示或无有效实测的管段。</p>
      <div class="tv-controls" role="group" aria-label="壁厚裕量分组">${button('group',`可排序 ${model.known.length} 根`,'known',pressed(known))}${button('group',`不可判定 ${model.unknown.length} 根`,'unknown',pressed(!known))}</div>
      ${known ? `<div class="tv-legend" aria-label="裕量判读图例"><span><i class="tv-swatch replace"></i>≤ 0 mm：${counts.replace} 根</span><span><i class="tv-swatch replace-soon"></i>0 至 +0.20 mm（不含 0）：${counts['replace-soon']} 根</span><span><i class="tv-swatch normal"></i>&gt; +0.20 mm：${counts.normal} 根</span></div><p class="tv-note">横轴：裕量（mm），实线为 0 mm，虚线为 +0.20 mm 提前预警界线。负裕量向左，正裕量向右；当前筛选范围共 ${model.known.length + model.unknown.length} 根有有效实测（含不可判定 ${model.unknown.length} 根）。同一范围各页使用相同尺度。</p>` : '<p class="tv-note">以下管段缺少可采用的理论下限，不记作零裕量。</p>'}
      ${rows.length ? `<div class="tv-ranks ${known ? 'tv-known' : 'tv-unknown'}" style="--tv-zero:${x(0)}%;--tv-near:${x(0.2)}%">${known ? axis : ''}${rows.map((r,i)=>`<button type="button" class="tv-rank" data-tv="tube" data-key="${h(r.code)}" ${pressed(state.code===r.code)}><span class="tv-code">${known ? `${state.page*PAGE+i+1}. ` : ''}${h(r.code)}</span>${known ? `<span aria-hidden="true" class="tv-track"><i style="left:${Math.min(x(0),x(r.warning.margin))}%;width:${Math.abs(x(r.warning.margin)-x(0))}%" class="tv-mark ${h(r.warning.level)}${r.warning.margin === 0 ? ' tv-mark-zero' : ''}"></i></span>` : ''}<span class="tv-value">${known ? `${signed(r.warning.margin)} mm` : '不可判定'} · ${h(known ? r.warning.label : r.info.reason)}</span></button>`).join('')}</div>` : '<p class="tv-empty">当前范围无此类实测管段。</p>'}
      ${pager('page',state.page,list.length)}${selected ? marginDetail(selected) : ''}`;
  }
  function cellDetail(cell) {
    const items = Object.keys(assertions).flatMap(k => cell[k]);
    state.detailPage = Math.min(state.detailPage, Math.max(0, Math.ceil(items.length/PAGE)-1));
    return `<section class="tv-detail" data-tv-detail tabindex="-1"><h4>${h(drawingSurfaceLabel(cell.sys))} · ${h(cell.keyword)} · ${items.length} 条证据</h4><ol start="${state.detailPage*PAGE+1}">${items.slice(state.detailPage*PAGE,(state.detailPage+1)*PAGE).map(f=>{
      const e = f.event;
      return `<li><strong>${assertions[f.assertion]}${f.conflict ? '（同源结论冲突）' : ''}</strong> · ${h(e.date || '日期未记')}${e.datePrecision ? '（'+h(e.datePrecision)+'精度）' : ''} · ${h(e.code)}<p>“${h(f.clause)}”</p><div class="tv-note">${h(e.type || '检测记录')} · 来源：${h(e.sourceId || (e.ts != null ? '本地记录 '+e.ts : '本地录入（无来源编号）'))}${e.batch ? ' · '+h(e.batch) : ''}</div><details><summary>查看记录原文</summary><p>${h([e.desc,e.inspectionResult,e.result].filter(Boolean).join('；') || e.type)}</p></details>${button('profile','打开寿命档案',f.code)}</li>`;
    }).join('')}</ol>${pager('detail-page',state.detailPage,items.length)}${button('clear','清除选择')}</section>`;
  }
  function matrixChart() {
    const m = filteredFindings();
    const totals = { confirmed: 0, uncertain: 0, negated: 0 };
    let max = 0;
    for (const c of m.cells.values()) {
      for (const k of Object.keys(assertions)) totals[k] += c[k].length;
      max = Math.max(max, c.confirmed.length, c.uncertain.length);
    }
    // All plotted circles share one area scale across both polarities. A minimum
    // visible radius is used only for very small values; exact counts are always shown.
    const bubble = (k,n) => n ? `<span class="tv-bubble-item"><svg aria-hidden="true" viewBox="0 0 44 44" class="tv-bubble ${k}"><circle cx="22" cy="22" r="${Math.max(3,18*Math.sqrt(n/max)).toFixed(2)}"/></svg><span>${assertions[k]} ${n}</span></span>` : '';
    return `<h4>缺陷证据气泡矩阵 · 受热面 × 观察类型</h4><p class="tv-note">全服役历史的本地检测与检修文本，不含报废、投运事件。按来源、原句、关键词和极性去重；同源冲突列为待核实。共 ${m.total} 条观察，不是缺陷管段数。</p>
      ${!m.total ? '<p class="tv-empty">当前范围没有可分类的文本观察。</p>' : `<div class="tv-legend" aria-label="证据极性图例"><span><i class="tv-dot confirmed"></i>实心 · 确认 ${totals.confirmed} 条</span><span><i class="tv-dot uncertain"></i>虚线圆 · 待核实 ${totals.uncertain} 条</span><span><i class="tv-dot negated">−</i>否定 ${totals.negated} 条</span></div><p class="tv-note">圆面积表示证据条数${max ? `（小圆保留最小可辨尺寸，最大圆对应 ${max} 条）` : '（当前无确认或待核实证据）'}；否定证据仅列数字，不计入缺陷气泡。— 表示没有相关观察，并非确认正常。选择任一有证据的格子查看原句和来源。</p><div class="tv-scroll" tabindex="0" role="region" aria-label="可横向滚动的缺陷证据气泡矩阵"><table class="tv-matrix"><thead><tr><th scope="col">受热面</th>${m.keywords.map(k=>`<th scope="col">${h(k)}</th>`).join('')}</tr></thead><tbody>${m.surfaces.map(sys=>`<tr><th scope="row">${h(drawingSurfaceLabel(sys))}</th>${m.keywords.map(k=>{
        const key=JSON.stringify([sys,k]), c=m.cells.get(key);
        if (!c) return '<td class="tv-no-evidence">—</td>';
        const {confirmed, uncertain, negated} = c;
        const label = `${drawingSurfaceLabel(sys)} ${k}：确认 ${confirmed.length}，待核实 ${uncertain.length}，否定 ${negated.length}`;
        return `<td><button type="button" class="tv-bubble-cell" data-tv="cell" data-key="${h(key)}" aria-label="${h(label)}" ${pressed(state.cell===key)}><span class="tv-bubble-pair" aria-hidden="true">${bubble('confirmed',confirmed.length)}${bubble('uncertain',uncertain.length)}</span>${negated.length ? `<span class="tv-negative" aria-hidden="true">− 否定 ${negated.length}</span>` : ''}</button></td>`;
      }).join('')}</tr>`).join('')}</tbody></table></div>`}${m.cells.has(state.cell) ? cellDetail(m.cells.get(state.cell)) : ''}`;
  }
  function hardnessDetail(row) {
    const { code, val, date, datePrecision, material, ref, label, delta, records } = row;
    const deltaText = delta === null ? '单期实测（需多期检修复测形成趋势）' : `较首测变化 ${delta >= 0 ? '+' : ''}${Math.round(delta)} HB（共 ${records.length} 条记录）`;
    return `<section class="tv-detail" tabindex="-1" data-tv-detail><h4>${h(code)} · 硬度实测依据</h4><p>${h(date || '日期未记')}${datePrecision ? '（'+h(datePrecision)+'精度）' : ''} · ${h(val)} HB · ${h(label)}</p><p>材质：${h(material || '未填')} · 参考区间：${ref ? `${ref.low}~${ref.high} HB（${h(ref.label)}，典型趋势：${h(ref.direction)}）` : '未匹配到材质硬度参考区间'}</p><p>${h(deltaText)}</p>
      <details><summary>核对当前服役期 ${records.length} 条硬度记录</summary><ul>${records.map(o=>`<li>${h(o.date || '日期未记')}${o.datePrecision ? '（'+h(o.datePrecision)+'精度）' : ''} · ${h(o.val)} HB · ${h(o.sourceId || (o.ts != null ? '本地记录 '+o.ts : o.type))}${o.batch ? ' · '+h(o.batch) : ''}</li>`).join('')}</ul></details>
      <div class="tv-controls">${button('profile','打开寿命档案',code)}${button('trend','查看本地预测曲线',code)}${button('clear','清除选择')}</div></section>`;
  }
  function hardnessChart() {
    const model = filteredHardness(), known = state.group === 'known', list = model[state.group];
    state.page = Math.min(state.page, Math.max(0, Math.ceil(list.length/PAGE)-1));
    const rows = list.slice(state.page*PAGE, (state.page+1)*PAGE);
    const selected = list.find(r => r.code === state.code);
    const counts = model.known.reduce((acc, r) => (acc[r.status]++, acc), { high: 0, low: 0, normal: 0 });
    const vals = model.known.flatMap(r => [r.val, r.ref.low, r.ref.high]);
    const min = vals.length ? Math.floor((Math.min(...vals) - 10) / 10) * 10 : 100;
    const max = vals.length ? Math.ceil((Math.max(...vals) + 10) / 10) * 10 : 280;
    const x = value => 3 + 94 * (value - min) / Math.max(1, max - min);
    const axis = `<div class="tv-axis" aria-hidden="true"><span class="tv-axis-caption">管段（按偏离材质区间降序）</span><span class="tv-axis-track"><span class="tv-axis-end tv-axis-min">${min} HB</span><span class="tv-axis-end tv-axis-max">${max} HB</span></span><span class="tv-axis-caption">最近实测硬度（HB）</span></div>`;
    return `<h4>在役管段 · 硬度劣化与材质区间对照</h4><p class="tv-note">取当前服役期最近一次硬度实测（含月精度检修记录，不用于日级拟合），对照对应材质典型硬度区间（浅带为该管材质参考区间，点为实测值）。</p>
      <div class="tv-controls" role="group" aria-label="硬度劣化分组">${button('group',`有参考区间 ${model.known.length} 根`,'known',pressed(known))}${button('group',`无材质参考 ${model.unknown.length} 根`,'unknown',pressed(!known))}</div>
      ${known ? `<div class="tv-legend" aria-label="硬度判读图例"><span><i class="tv-swatch replace"></i>超上限（硬化/析出）：${counts.high} 根</span><span><i class="tv-swatch replace-soon"></i>偏低（软化/球化）：${counts.low} 根</span><span><i class="tv-swatch normal"></i>材质区间内：${counts.normal} 根</span></div><p class="tv-note">当前筛选范围共 ${model.known.length + model.unknown.length} 根有硬度实测（含无材质参考 ${model.unknown.length} 根）。硬度变化受材质与热历史影响，超界项请结合金相与超温记录复核。</p>` : '<p class="tv-note">以下管段缺少可匹配的材质硬度参考区间，仅展示最近实测值，不作超界判定。</p>'}
      ${rows.length ? `<div class="tv-ranks tv-hardness ${known ? 'tv-known' : 'tv-unknown'}">${known ? axis : ''}${rows.map((r,i)=>{
        const band = known ? `<span aria-hidden="true" class="tv-track tv-hb-track"><span class="tv-hb-band" style="left:${x(r.ref.low)}%;width:${Math.max(2, x(r.ref.high) - x(r.ref.low))}%"></span><i class="tv-hb-dot ${r.status === 'high' ? 'replace' : r.status === 'low' ? 'replace-soon' : 'normal'}" style="left:${x(r.val)}%"></i></span>` : '';
        return `<button type="button" class="tv-rank" data-tv="tube" data-key="${h(r.code)}" ${pressed(state.code===r.code)}><span class="tv-code">${known ? `${state.page*PAGE+i+1}. ` : ''}${h(r.code)}</span>${band}<span class="tv-value">${r.val} HB · ${h(r.label)}</span></button>`;
      }).join('')}</div>` : '<p class="tv-empty">当前范围无此类硬度实测管段。</p>'}
      ${pager('page',state.page,list.length)}${selected ? hardnessDetail(selected) : ''}`;
  }
  function report() {
    const scope = unitName()+' · '+surfaceName()+' · '+(
      state.mode === 'margin' ? '当前服役期最近日精度实测；同日取最小值'
      : state.mode === 'hardness' ? '当前服役期最近硬度实测对照材质参考区间'
      : '全服役历史 · 本地检测与检修文本'
    );
    let payload;
    if (state.mode === 'margin') {
      const rows = filteredMargins()[state.group].map(({code,point,info,warning})=>[code,point.dateStr,String(point.val),pipe(info),mm(info.threshold),mm(warning.margin),info.reason || warning.label,info.source]);
      payload={title:'在役壁厚裕量 · '+(state.group === 'known' ? '可排序' : '不可判定'),scope,unit:'mm',columns:['管段','测量日期','实测','管型','下限','裕量','判定','阈值来源'],rows};
    } else if (state.mode === 'hardness') {
      const rows = filteredHardness()[state.group].map(({code,date,val,material,ref,label,delta})=>[code,date||'未记',String(val),material||'未填',ref?`${ref.low}~${ref.high}`:'—',delta===null?'—':`${delta>=0?'+':''}${Math.round(delta)}`,label]);
      payload={title:'在役管段硬度劣化 · '+(state.group === 'known' ? '有参考区间' : '无材质参考'),scope,unit:'HB',columns:['管段','检测日期','最近实测','材质','参考区间','较首测变化','判定'],rows};
    } else {
      const rows = [...filteredFindings().cells.values()].map(c=>[drawingSurfaceLabel(c.sys),c.keyword,...Object.keys(assertions).map(k=>String(c[k].length))]);
      payload={title:'缺陷证据矩阵',scope,unit:'条观察',columns:['受热面','观察类型',...Object.values(assertions)],rows};
    }
    window.addOperationalVizToReport(payload);
  }
  function openLocal(code, trend) {
    byId('lcCustomCode').value = code;
    const profile = byId('lcContent');
    profile.innerHTML = buildTubeProfileHTML(code, {context:'lifecycle'});
    if (!trend) { profile.scrollIntoView({block:'start'}); return; }
    const data = predictThicknessTrendFromHistory(code,extractThicknessData(code,{includeSystem:false}),selectedTubePipeType(code));
    window.__activeTubeAnalysis = data;
    byId('ai-custom-target').value = code;
    byId('ai-pipe-type').value = data.thresholdInfo.pipeType || '';
    renderAIResults(data);
    byId('ai-llm-report').textContent = '仅展示本地预测，未请求大模型。';
    setAIVisibilityStatus('已按当前服役期的本地有效测厚记录展示模型结果。','info');
    scrollToAIResults();
  }
  function resetSelection() { state.code=''; state.cell=''; state.detailPage=0; }
  function onClick(event) {
    const b = event.target.closest('button[data-tv]');
    if (!b) return;
    const {tv:action,key} = b.dataset;
    const returnTo = action === 'clear' ? (state.mode === 'findings' ? ['cell',state.cell] : ['tube',state.code]) : [action,key];
    if (action==='report') { report(); return; }
    if (action==='profile' || action==='trend') { openLocal(key,action==='trend'); return; }
    if (action==='mode' || action==='group') { state[action]=key; state.page=0; resetSelection(); }
    if (action==='page') { state.page=Number(key); resetSelection(); }
    if (action==='tube') state.code=key;
    if (action==='cell') { state.cell=key; state.detailPage=0; }
    if (action==='detail-page') state.detailPage=Number(key);
    if (action==='clear') resetSelection();
    refresh();
    const host = state.mode === 'findings' ? byId('tubeFindingsMatrix') : byId('tubeMarginRanking');
    const controls = [...byId('tubeMarginRanking').querySelectorAll('[data-tv]'), ...byId('tubeFindingsMatrix').querySelectorAll('[data-tv]')];
    const focus = ['cell','tube','detail-page'].includes(action) ? host.querySelector('[data-tv-detail]') :
      controls.find(el=>el.dataset.tv===returnTo[0] && el.dataset.key===returnTo[1] && !el.disabled) ||
      (action === 'page' ? host.querySelector('.tv-rank') : null) || host.querySelector('button:not(:disabled)');
    focus?.focus();
  }
  function refresh() {
    const rank = byId('tubeMarginRanking'), matrix = byId('tubeFindingsMatrix');
    if (!rank || !matrix || !document.querySelector('#view-tube-analysis.active')) return;
    rank.onclick=matrix.onclick=onClick;
    rank.onchange=event=>{
      const filter = event.target.matches('[data-tv-unit]') ? 'unit' : event.target.matches('[data-tv-surface]') ? 'surface' : '';
      if (!filter) return;
      state[filter]=event.target.value;
      state.page=0; resetSelection(); refresh(); rank.querySelector(`[data-tv-${filter}]`)?.focus();
    };
    const showFindings = state.mode === 'findings';
    const primary = state.mode === 'margin' ? marginChart() : state.mode === 'hardness' ? hardnessChart() : '';
    rank.innerHTML=`<div class="card tube-viz">${header()}${primary}</div>`;
    matrix.hidden=!showFindings;
    matrix.innerHTML=showFindings ? `<div class="card tube-viz">${matrixChart()}</div>` : '';
  }
  window.BTTubeViz={refresh};
  // Also supports direct hash navigation when app-v7.9.js initialized before this script.
  if(document.querySelector('#view-tube-analysis.active')) refresh();
  document.addEventListener('change', e=>{ if(e.target.id==='ai-pipe-type') refresh(); });
})();
