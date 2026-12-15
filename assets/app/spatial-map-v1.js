/* 空间数字孪生：Π型锅炉热力图层 + 屏×管健康矩阵图谱（全量台账 & 炉管分布图共享） */
(() => {
  'use strict';
  const esc = v => (typeof escapeHTML === 'function' ? escapeHTML(String(v == null ? '' : v)) : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const pad = (n, len) => String(n).padStart(len, '0');
  const fmt = n => Number(n || 0).toLocaleString('zh-CN');

  const ZONE_TO_SYS = { slb: 'SLB', qdp: 'DPGRQ', hp: 'PSGRQ', gg: 'GGRQ', gz: 'GZRQ', dwgr: 'DGRQ', dwzr: 'DZRQ', smq: 'SMQ' };
  const SYS_LABELS = {
    SLB: '水冷壁', DPGRQ: '全大屏过热器', PSGRQ: '后屏过热器', GGRQ: '高温过热器',
    GZRQ: '高温再热器', DGRQ: '低温过热器', DZRQ: '低温再热器', SMQ: '省煤器'
  };
  const LAYERS = [
    { key: 'risk', label: '综合风险', hint: '结合壁厚触阈/逼近、硬度超界与确认缺陷' },
    { key: 'thickness', label: '壁厚裕量', hint: '仅统计当前服役期日精度实测与理论下限' },
    { key: 'hardness', label: '硬度异常', hint: '对照各材质典型硬度区间，标出超上限/偏低' },
    { key: 'coverage', label: '检查覆盖', hint: '有实际检查记录的管位占台账管位比例' },
    { key: 'replacement', label: '历史换管', hint: '已登记更换的管位位置分布' }
  ];
  const STATUS_META = {
    critical: { label: '触阈/确认缺陷', rank: 4 },
    warn: { label: '逼近/硬度/待核', rank: 3 },
    normal: { label: '实测正常', rank: 2 },
    replaced: { label: '已换管', rank: 1 },
    uninspected: { label: '未见记录', rank: 0 }
  };

  /* 读取当前全厂或单机组的所有规范管位状态（复用 app-v7.9.js 缓存与工程判据） */
  function buildPositionStatusMap(unit = 'all') {
    const cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
    const key = 'spatial:status:' + unit;
    if (cache?.derived.has(key)) return cache.derived.get(key);

    const byPos = new Map();
    const bySys = new Map();
    Object.keys(SYS_LABELS).forEach(sys => bySys.set(sys, {
      sys, label: SYS_LABELS[sys], total: 0, inspected: 0, critical: 0, warn: 0, normal: 0, replaced: 0,
      thicknessCritical: 0, thicknessWarn: 0, hardnessOut: 0, defectConfirmed: 0, defectUncertain: 0
    }));

    const unitMatch = code => unit === 'all' || (typeof codeMatchesDashboardUnit === 'function' ? codeMatchesDashboardUnit(code, unit) : String(code || '').startsWith(unit + 'G-'));
    const normCode = c => (typeof normalizedTubeCode === 'function' ? normalizedTubeCode(c) : String(c || '').toUpperCase());
    const posKey = c => (typeof tubePositionKey === 'function' ? tubePositionKey(c) : normCode(c));
    const sysOf = c => (typeof getCodeSystem === 'function' ? getCodeSystem(c) : String(c || '').split('-')[1] || '');

    const db = typeof userDB !== 'undefined' ? userDB : window.userDB;
    const events = Array.isArray(db?.events) ? db.events : [];
    const replacements = Array.isArray(db?.replacements) ? db.replacements : [];

    const replacedPos = new Map();
    replacements.forEach(r => {
      const code = r.newCode || r.oldCode;
      if (!code || !unitMatch(code)) return;
      const pk = posKey(code);
      const prev = replacedPos.get(pk);
      if (!prev || String(r.date || '') > String(prev.date || '')) replacedPos.set(pk, r);
    });

    const codesByPos = new Map();
    events.forEach(e => {
      if (!e.code || !unitMatch(e.code)) return;
      const pk = posKey(e.code);
      if (!codesByPos.has(pk)) codesByPos.set(pk, { code: normCode(e.code), events: [] });
      codesByPos.get(pk).events.push(e);
    });
    replacedPos.forEach((r, pk) => {
      if (!codesByPos.has(pk)) codesByPos.set(pk, { code: normCode(r.newCode || r.oldCode), events: [] });
    });

    codesByPos.forEach(({ code, events: evs }, pk) => {
      const sys = sysOf(code);
      const rep = replacedPos.get(pk) || null;
      const svc = typeof tubeServiceEvidence === 'function' ? tubeServiceEvidence(code) : { current: evs, pending: [] };
      const isReal = e => typeof isTubeInspectionEvidence === 'function' ? isTubeInspectionEvidence(e) : (!/报废|安装投运|计划/.test(String(e.type || '')) && !/^计划项[：:]/.test(String(e.desc || '').trim()));
      const realChecks = svc.current.filter(isReal);
      const pendingChecks = svc.pending.filter(isReal);
      const lastEvent = realChecks.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0] || null;

      /* 壁厚判定（复用当前服役期检修快照，含月精度；换管先后不明的归入待核） */
      let thickness = null, margin = null, thicknessLevel = 'none', threshold = null, thicknessReason = '';
      if (typeof resolveMaterialTheoryThickness === 'function' && typeof assessReplacementWarning === 'function') {
        const snap = typeof latestTubeThickness === 'function' ? latestTubeThickness(code) : { point: typeof extractThicknessData === 'function' ? extractThicknessData(code, { includeSystem: false }).at(-1) : null, review: [] };
        const pt = snap.point;
        if (pt) {
          thickness = pt.val;
          const info = resolveMaterialTheoryThickness(code, typeof selectedTubePipeType === 'function' ? selectedTubePipeType(code) : undefined);
          const warn = assessReplacementWarning(pt.val, info);
          threshold = info?.threshold ?? null;
          margin = warn.margin;
          thicknessLevel = warn.level;
          thicknessReason = info?.reason || '';
        } else if (snap.review && snap.review.length) {
          thickness = snap.review[0].val;
          thicknessLevel = 'pending';
          thicknessReason = '日期或换管先后待核实';
        }
      }

      /* 硬度判定（优先材料库正式限值，其次材质参考带） */
      let hardness = null, hardnessStatus = 'none', hardnessRef = null;
      const hbEvs = realChecks.filter(e => Number.isFinite(parseFloat(e.hardness)) && parseFloat(e.hardness) > 0)
        .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
      if (hbEvs.length) {
        const lastHb = hbEvs[hbEvs.length - 1];
        hardness = parseFloat(lastHb.hardness);
        const mat = lastHb.material || (typeof getTubeMaterialText === 'function' ? getTubeMaterialText(code) : '');
        const ref = typeof getTubeHardnessLimit === 'function' ? getTubeHardnessLimit(code, mat, lastHb.spec) : (typeof getHardnessMaterialRef === 'function' ? getHardnessMaterialRef(mat) : null);
        hardnessRef = ref;
        if (ref) hardnessStatus = hardness > ref.high ? 'high' : hardness < ref.low ? 'low' : 'normal';
        else hardnessStatus = 'unknown';
      }

      /* 缺陷极性判定 */
      let confirmed = 0, uncertain = 0;
      const findingsSummary = [];
      if (typeof classifyInspectionFindings === 'function') {
        realChecks.forEach(e => {
          classifyInspectionFindings(e).forEach(f => {
            if (f.assertion === 'confirmed') { confirmed++; findingsSummary.push(f.keyword); }
            else if (f.assertion === 'uncertain') { uncertain++; findingsSummary.push('待核:' + f.keyword); }
          });
        });
      }

      /* 综合状态 */
      let status = 'uninspected';
      if (thicknessLevel === 'replace' || confirmed > 0) status = 'critical';
      else if (thicknessLevel === 'replace-soon' || thicknessLevel === 'pending' || hardnessStatus === 'high' || hardnessStatus === 'low' || uncertain > 0 || pendingChecks.length > 0) status = 'warn';
      else if (realChecks.length > 0) status = 'normal';
      else if (rep) status = 'replaced';

      const rec = {
        code, pk, sys, status, inspected: realChecks.length > 0, replaced: Boolean(rep), replaceDate: rep?.date || '',
        lastDate: lastEvent?.date || rep?.date || '', lastType: lastEvent?.type || (rep ? '换管' : ''),
        thickness, threshold, margin, thicknessLevel,
        hardness, hardnessStatus, hardnessRef,
        confirmed, uncertain, findings: [...new Set(findingsSummary)].slice(0, 3)
      };
      byPos.set(pk, rec);

      const s = bySys.get(sys);
      if (s) {
        if (rec.inspected) s.inspected++;
        if (rec.replaced) s.replaced++;
        if (status === 'critical') s.critical++;
        else if (status === 'warn') s.warn++;
        else if (status === 'normal') s.normal++;
        if (thicknessLevel === 'replace') s.thicknessCritical++;
        else if (thicknessLevel === 'replace-soon') s.thicknessWarn++;
        if (hardnessStatus === 'high' || hardnessStatus === 'low') s.hardnessOut++;
        if (confirmed > 0) s.defectConfirmed++;
        if (uncertain > 0) s.defectUncertain++;
      }
    });

    /* 补齐台账总量 */
    if (typeof matrix !== 'undefined' && Array.isArray(matrix) && typeof matrixRowCount === 'function') {
      const mult = unit === 'all' ? 2 : 1;
      matrix.forEach(m => {
        const s = bySys.get(m.sys);
        if (s) s.total += matrixRowCount(m) * mult;
      });
    }

    const result = { byPos, bySys };
    if (cache) cache.derived.set(key, result);
    return result;
  }

  /* 为指定受热面生成可选切面列表（基于 matrix 定义，保持与台账编码 100% 一致） */
  function slicesForSurface(sys) {
    if (typeof matrix === 'undefined' || !Array.isArray(matrix)) return [];
    const rows = matrix.filter(m => m.sys === sys);
    const out = [];
    rows.forEach((m, rowIdx) => {
      if (m.special === 'rsq') {
        out.push({ id: `rsq-${rowIdx}`, label: '燃烧器区域 (4角×6层×8喷口)', row: m, kind: 'rsq' });
        return;
      }
      if (m.pos && !m.pMax) {
        out.push({ id: `wall-${rowIdx}`, label: `${m.name} (1..${m.tMax})`, row: m, kind: 'wall' });
        return;
      }
      if (m.spaces) {
        for (let sp = m.spaces[0]; sp <= m.spaces[1]; sp++) {
          out.push({ id: `sp-${rowIdx}-${sp}`, label: `${m.name} · 第${sp}检修空间 (${m.pMax}排×${m.tMax}管)`, row: m, kind: 'grid', space: `${sp}KJ`, dir: m.dirs[0] });
        }
        return;
      }
      if (m.segSuffix) {
        m.dirs.forEach(d => {
          const dLabel = m.dirLabels?.[d] || d;
          out.push({ id: `sq-${rowIdx}-${d}`, label: `${m.name} · ${dLabel} (${m.pMax}片×${m.p2Max}根)`, row: m, kind: 'sq', dir: d });
        });
        return;
      }
      if (m.pos2Letters) {
        m.dirs.forEach(d => {
          const dLabel = d === 'F' ? '入口腿(F)' : '出口腿(B)';
          out.push({ id: `p2-${rowIdx}-${d}`, label: `${m.name} · ${dLabel} (${m.pMax}大片×${m.p2Max}小屏×${m.tMax}回路)`, row: m, kind: 'p2', dir: d });
        });
        return;
      }
      if (m.loopPairing || m.dualDir) {
        m.dirs.forEach(d => {
          const dLabel = m.dirLabels?.[d] || (d === 'F' ? '入口腿(F)' : d === 'B' ? '出口腿(B)' : d);
          out.push({ id: `dir-${rowIdx}-${d}`, label: `${m.name} · ${dLabel} (${m.pMax}屏×${m.tMax}管)`, row: m, kind: 'grid', dir: d });
        });
        return;
      }
      out.push({ id: `plain-${rowIdx}`, label: `${m.name} (${m.pMax}排×${m.tMax}管)`, row: m, kind: 'grid', dir: m.dirs[0] });
    });
    return out;
  }

  /* 将单个切面展开为二维矩阵 { rows: [{ label, cells: [{ code, label, ... }] }], colLabels, rowAxis, colAxis } */
  function buildSliceGrid(slice, unit) {
    const u = ['1', '2'].includes(String(unit)) ? String(unit) : '1';
    const m = slice.row;
    const prefix = `${u}G-${m.sys}-${m.comp}`;
    const posKey = c => (typeof tubePositionKey === 'function' ? tubePositionKey(c) : c);
    const { byPos } = buildPositionStatusMap(u);
    const cellOf = (code, shortLabel) => {
      const st = byPos.get(posKey(code));
      return {
        code,
        shortLabel,
        status: st ? st.status : 'uninspected',
        record: st || null
      };
    };

    if (slice.kind === 'wall') {
      const cols = 16;
      const dir = m.dirs[0];
      const rows = [];
      for (let start = 1; start <= m.tMax; start += cols) {
        const end = Math.min(m.tMax, start + cols - 1);
        const cells = [];
        for (let t = start; t <= end; t++) {
          const code = `${prefix}-${m.pos}-${dir}${pad(t, 3)}-Q`;
          cells.push(cellOf(code, `${dir}${pad(t, 3)}`));
        }
        rows.push({ label: `${dir}${pad(start, 3)}–${pad(end, 3)}`, cells });
      }
      return { rowAxis: '管号分段', colAxis: '横向管序', colLabels: Array.from({ length: cols }, (_, i) => `+${i + 1}`), rows };
    }

    if (slice.kind === 'rsq') {
      const rows = [];
      for (let c = m.corners[0]; c <= m.corners[1]; c++) {
        for (const layer of m.layers) {
          const cells = [];
          for (let n = m.nozzles[0]; n <= m.nozzles[1]; n++) {
            const code = `${prefix}-J${c}-${layer}${pad(n, 2)}-Q`;
            cells.push(cellOf(code, `${layer}${pad(n, 2)}`));
          }
          rows.push({ label: `${c}角·${layer}层`, cells });
        }
      }
      return { rowAxis: '角×层', colAxis: '喷口', colLabels: Array.from({ length: m.nozzles[1] }, (_, i) => `喷口${i + 1}`), rows };
    }

    if (slice.kind === 'p2') {
      const pL = m.posLetters[0], p2L = m.pos2Letters[0], d = slice.dir;
      const rows = [];
      for (let p = 1; p <= m.pMax; p++) {
        for (let p2 = 1; p2 <= m.p2Max; p2++) {
          const cells = [];
          for (let t = 1; t <= m.tMax; t++) {
            const code = `${prefix}-${pL}${pad(p, 3)}-${p2L}${pad(p2, 3)}-${d}${pad(t, 3)}-Q`;
            cells.push(cellOf(code, `${d}${t}`));
          }
          rows.push({ label: `${pL}${pad(p, 2)}·小屏${p2}`, cells });
        }
      }
      return { rowAxis: '大片·小屏', colAxis: '回路', colLabels: Array.from({ length: m.tMax }, (_, i) => `${i + 1}`), rows };
    }

    if (slice.kind === 'sq') {
      const pL = m.posLetters[0], p2L = m.pos2Letters[0], d = slice.dir;
      const rows = [];
      for (let p = 1; p <= m.pMax; p++) {
        const cells = [];
        for (let p2 = 1; p2 <= m.p2Max; p2++) {
          const code = `${prefix}-${pL}${pad(p, 3)}-${p2L}${pad(p2, 3)}-${m.segSuffix}-${d}`;
          cells.push(cellOf(code, `${p2}`));
        }
        rows.push({ label: `${pL}${pad(p, 3)}`, cells });
      }
      return { rowAxis: '管片', colAxis: '根号', colLabels: Array.from({ length: m.p2Max }, (_, i) => `${i + 1}`), rows };
    }

    /* 常规 grid：屏/排 × 管/圈 */
    const pL = m.posLetters[0], d = slice.dir;
    const rows = [];
    for (let p = 1; p <= m.pMax; p++) {
      const cells = [];
      for (let t = 1; t <= m.tMax; t++) {
        const parts = [prefix];
        if (slice.space) parts.push(slice.space);
        parts.push(`${pL}${pad(p, 3)}`, `${d}${pad(t, 3)}`, 'Q');
        cells.push(cellOf(parts.join('-'), `${t}`));
      }
      rows.push({ label: `${pL}${pad(p, 3)}`, cells });
    }
    return { rowAxis: '屏/排', colAxis: '管/圈', colLabels: Array.from({ length: m.tMax }, (_, i) => `${i + 1}`), rows };
  }

  /* 通用：在任意容器内渲染交互式「屏 × 管」空间健康矩阵 */
  function renderTubeMatrix(host, options = {}) {
    if (!host) return;
    const state = host.__spatialState || {
      unit: options.unit && ['1', '2'].includes(String(options.unit)) ? String(options.unit) : '1',
      sys: options.sys || 'GGRQ',
      sliceId: '',
      filter: 'all'
    };
    if (options.unit && ['1', '2'].includes(String(options.unit))) state.unit = String(options.unit);
    if (options.sys && SYS_LABELS[options.sys] && options.sys !== state.sys) { state.sys = options.sys; state.sliceId = ''; }
    host.__spatialState = state;

    const slices = slicesForSurface(state.sys);
    const activeSlice = slices.find(s => s.id === state.sliceId) || slices[0];
    if (activeSlice) state.sliceId = activeSlice.id;
    const grid = activeSlice ? buildSliceGrid(activeSlice, state.unit) : null;

    const counts = { total: 0, critical: 0, warn: 0, normal: 0, replaced: 0, uninspected: 0 };
    if (grid) {
      grid.rows.forEach(r => r.cells.forEach(c => { counts.total++; counts[c.status]++; }));
    }

    const compact = Boolean(options.compact);
    const surfaceSelect = compact ? '' : `<label>受热面 <select data-sm-sys aria-label="空间图谱受热面">${Object.entries(SYS_LABELS).map(([k, v]) => `<option value="${k}" ${k === state.sys ? 'selected' : ''}>${esc(k)} · ${esc(v)}</option>`).join('')}</select></label>`;

    host.innerHTML = `
      <div class="sm-panel">
        <div class="sm-head">
          <div>
            <div class="sm-kicker">SPATIAL DIGITAL TWIN · 物理管位映射</div>
            <h4>${esc(state.unit)}#机组 · ${esc(SYS_LABELS[state.sys] || state.sys)} 屏 × 管健康图谱</h4>
          </div>
          <div class="sm-controls">
            <div class="sm-seg" role="group" aria-label="空间图谱机组">
              <button type="button" data-sm-unit="1" aria-pressed="${state.unit === '1'}">1#炉</button>
              <button type="button" data-sm-unit="2" aria-pressed="${state.unit === '2'}">2#炉</button>
            </div>
            ${surfaceSelect}
            <label>切面 <select data-sm-slice aria-label="空间图谱切面">${slices.map(s => `<option value="${esc(s.id)}" ${s.id === state.sliceId ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</select></label>
          </div>
        </div>
        <div class="sm-legend" role="group" aria-label="按状态高亮管位">
          <button type="button" class="sm-pill" data-sm-filter="all" aria-pressed="${state.filter === 'all'}">全部 <b>${fmt(counts.total)}</b></button>
          <button type="button" class="sm-pill sm-s-critical" data-sm-filter="critical" aria-pressed="${state.filter === 'critical'}"><i></i>触阈/确认缺陷 <b>${fmt(counts.critical)}</b></button>
          <button type="button" class="sm-pill sm-s-warn" data-sm-filter="warn" aria-pressed="${state.filter === 'warn'}"><i></i>逼近/硬度/待核 <b>${fmt(counts.warn)}</b></button>
          <button type="button" class="sm-pill sm-s-normal" data-sm-filter="normal" aria-pressed="${state.filter === 'normal'}"><i></i>实测正常 <b>${fmt(counts.normal)}</b></button>
          <button type="button" class="sm-pill sm-s-replaced" data-sm-filter="replaced" aria-pressed="${state.filter === 'replaced'}"><i></i>已换管 <b>${fmt(counts.replaced)}</b></button>
          <button type="button" class="sm-pill sm-s-uninspected" data-sm-filter="uninspected" aria-pressed="${state.filter === 'uninspected'}"><i></i>未见记录 <b>${fmt(counts.uninspected)}</b></button>
        </div>
        <div class="sm-grid-scroll" tabindex="0" role="region" aria-label="屏×管物理空间网格">
          ${grid ? `<div class="sm-matrix" style="--sm-cols:${grid.colLabels.length}">
            <div class="sm-col-head"><span class="sm-corner">${esc(grid.rowAxis)} \\ ${esc(grid.colAxis)}</span>${grid.colLabels.map(l => `<span>${esc(l)}</span>`).join('')}</div>
            ${grid.rows.map(row => `<div class="sm-row"><span class="sm-row-label">${esc(row.label)}</span>${row.cells.map(cell => {
              const dim = state.filter !== 'all' && cell.status !== state.filter;
              const rec = cell.record;
              const tip = rec
                ? `${cell.code} | ${STATUS_META[cell.status].label}${rec.thickness !== null ? ` | 壁厚 ${rec.thickness}mm` + (rec.margin !== null ? ` (裕量 ${rec.margin >= 0 ? '+' : ''}${rec.margin.toFixed(2)}mm)` : '') : ''}${rec.hardness !== null ? ` | 硬度 ${rec.hardness}HB` : ''}${rec.findings.length ? ` | ${rec.findings.join('、')}` : ''}${rec.lastDate ? ` | 最近 ${rec.lastDate}` : ''}`
                : `${cell.code} | 未见检查记录（点击查看/补录档案）`;
              return `<button type="button" class="sm-cell sm-c-${cell.status}${dim ? ' is-dim' : ''}" data-sm-code="${esc(cell.code)}" title="${esc(tip)}" aria-label="${esc(tip)}">${cell.status === 'critical' ? '!' : cell.status === 'warn' ? '•' : ''}</button>`;
            }).join('')}</div>`).join('')}
          </div>` : '<p class="sm-empty">当前受热面暂无可展开的网格定义。</p>'}
        </div>
        <div class="sm-hover-bar" data-sm-bar>悬停或点击任意管位格可查看精准编码与实测状态，点击直达该管寿命档案。</div>
      </div>`;

    // 初始机组和受热面只由外部传入，内部切换沿用当前状态。
    const redraw = () => renderTubeMatrix(host, { compact });
    host.onclick = event => {
      const unitBtn = event.target.closest('[data-sm-unit]');
      if (unitBtn) { state.unit = unitBtn.dataset.smUnit; redraw(); return; }
      const filterBtn = event.target.closest('[data-sm-filter]');
      if (filterBtn) {
        const filter = filterBtn.dataset.smFilter;
        if (filter === state.filter) return;
        state.filter = filter;
        host.querySelectorAll('[data-sm-filter]').forEach(btn => {
          btn.setAttribute('aria-pressed', String(btn.dataset.smFilter === filter));
        });
        host.querySelectorAll('[data-sm-code]').forEach(cell => {
          cell.classList.toggle('is-dim', filter !== 'all' && !cell.classList.contains(`sm-c-${filter}`));
        });
        return;
      }
      const cellBtn = event.target.closest('[data-sm-code]');
      if (cellBtn && typeof window.openTubeProfile === 'function') {
        window.openTubeProfile(cellBtn.dataset.smCode, { profileOnly: true });
      }
    };
    host.onchange = event => {
      if (event.target.matches('[data-sm-sys]')) { state.sys = event.target.value; state.sliceId = ''; redraw(); return; }
      if (event.target.matches('[data-sm-slice]')) { state.sliceId = event.target.value; redraw(); }
    };
    host.onmouseover = event => {
      const cellBtn = event.target.closest('[data-sm-code]');
      const bar = host.querySelector('[data-sm-bar]');
      if (cellBtn && bar) bar.textContent = cellBtn.title;
    };
  }

  /* 炉管分布图：热力图层叠加 + 点击区域下钻到屏×管矩阵 */
  const diagramState = { unit: 'all', layer: 'risk', activeZone: '' };

  function zoneHeatMetric(sysStat, layer) {
    if (!sysStat || !sysStat.total) return { tone: 'idle', badge: '—', ratio: 0 };
    if (layer === 'risk') {
      if (sysStat.critical > 0) return { tone: 'danger', badge: `危 ${sysStat.critical}`, ratio: 1 };
      if (sysStat.warn > 0) return { tone: 'warn', badge: `警 ${sysStat.warn}`, ratio: 0.65 };
      if (sysStat.inspected > 0) return { tone: 'ok', badge: `常 ${sysStat.inspected}`, ratio: 0.3 };
      return { tone: 'idle', badge: '未检', ratio: 0 };
    }
    if (layer === 'thickness') {
      if (sysStat.thicknessCritical > 0) return { tone: 'danger', badge: `触阈 ${sysStat.thicknessCritical}`, ratio: 1 };
      if (sysStat.thicknessWarn > 0) return { tone: 'warn', badge: `逼近 ${sysStat.thicknessWarn}`, ratio: 0.65 };
      return { tone: sysStat.inspected > 0 ? 'ok' : 'idle', badge: sysStat.inspected ? '无触阈' : '无测厚', ratio: 0.2 };
    }
    if (layer === 'hardness') {
      if (sysStat.hardnessOut > 0) return { tone: 'warn', badge: `异常 ${sysStat.hardnessOut}`, ratio: 0.85 };
      return { tone: sysStat.inspected > 0 ? 'ok' : 'idle', badge: sysStat.inspected ? '正常' : '无记录', ratio: 0.2 };
    }
    if (layer === 'coverage') {
      const pct = sysStat.total ? (sysStat.inspected / sysStat.total * 100) : 0;
      const text = pct > 0 && pct < 0.1 ? '<0.1%' : `${pct.toFixed(pct < 10 && pct > 0 ? 1 : 0)}%`;
      return { tone: pct >= 30 ? 'ok' : pct > 0 ? 'accent' : 'idle', badge: `覆 ${text}`, ratio: Math.min(1, pct / 100) };
    }
    if (layer === 'replacement') {
      return { tone: sysStat.replaced > 0 ? 'accent' : 'idle', badge: sysStat.replaced > 0 ? `换 ${sysStat.replaced}` : '无换管', ratio: sysStat.replaced > 0 ? 0.7 : 0 };
    }
    return { tone: 'idle', badge: '—', ratio: 0 };
  }

  function refreshDiagramOverlay() {
    const view = document.getElementById('view-diagram');
    if (!view) return;
    const bar = document.getElementById('diagramHeatToolbar');
    const { bySys } = buildPositionStatusMap(diagramState.unit);

    if (bar) {
      bar.innerHTML = `
        <div class="sm-diagram-bar">
          <div class="sm-seg" role="group" aria-label="分布图机组">
            ${[['all', '全厂'], ['1', '1#机组'], ['2', '2#机组']].map(([u, l]) => `<button type="button" data-dg-unit="${u}" aria-pressed="${diagramState.unit === u}">${l}</button>`).join('')}
          </div>
          <div class="sm-seg" role="group" aria-label="分布图热力图层">
            ${LAYERS.map(l => `<button type="button" data-dg-layer="${l.key}" aria-pressed="${diagramState.layer === l.key}" title="${esc(l.hint)}">${esc(l.label)}</button>`).join('')}
          </div>
          <span class="sm-diagram-hint">${esc(LAYERS.find(l => l.key === diagramState.layer)?.hint || '')} · 点击炉内任意受热面展开屏×管图谱</span>
        </div>`;
      bar.onclick = event => {
        const u = event.target.closest('[data-dg-unit]');
        if (u) { diagramState.unit = u.dataset.dgUnit; refreshDiagramOverlay(); if (diagramState.activeZone) showZoneWithSpatial(diagramState.activeZone, false); return; }
        const l = event.target.closest('[data-dg-layer]');
        if (l) { diagramState.layer = l.dataset.dgLayer; refreshDiagramOverlay(); }
      };
    }

    const svg = view.querySelector('svg.boiler-svg');
    if (!svg) return;
    svg.querySelectorAll('.sm-svg-badge').forEach(n => n.remove());

    const zones = svg.querySelectorAll('g.boiler-zone[data-zone]');
    zones.forEach(g => {
      const z = g.getAttribute('data-zone');
      const sys = ZONE_TO_SYS[z];
      if (!sys) return;
      const metric = zoneHeatMetric(bySys.get(sys), diagramState.layer);
      g.setAttribute('data-heat-tone', metric.tone);
      const rect = g.querySelector('rect');
      if (!rect) return;
      const x = parseFloat(rect.getAttribute('x') || 0);
      const y = parseFloat(rect.getAttribute('y') || 0);
      const w = parseFloat(rect.getAttribute('width') || 0);
      const ns = 'http://www.w3.org/2000/svg';
      const pill = document.createElementNS(ns, 'g');
      pill.setAttribute('class', `sm-svg-badge sm-tone-${metric.tone}`);
      pill.setAttribute('pointer-events', 'none');
      const bw = Math.max(66, metric.badge.length * 11 + 18);
      const bx = x + w - bw - 6;
      const by = y + 6;
      const bg = document.createElementNS(ns, 'rect');
      bg.setAttribute('x', bx); bg.setAttribute('y', by); bg.setAttribute('width', bw); bg.setAttribute('height', 22); bg.setAttribute('rx', 11);
      const tx = document.createElementNS(ns, 'text');
      tx.setAttribute('x', bx + bw / 2); tx.setAttribute('y', by + 15); tx.setAttribute('text-anchor', 'middle');
      tx.textContent = metric.badge;
      pill.append(bg, tx);
      g.appendChild(pill);
    });
  }

  function showZoneWithSpatial(z, scroll = true) {
    diagramState.activeZone = z;
    const info = (typeof ZONES !== 'undefined' && ZONES[z]) || (z === 'slb' ? {
      title: '炉膛水冷壁 (SLB)', sys: 'SLB', spec: 'Φ63.5×7.5 SA-210C、Φ159×18 20G',
      count: '前/后墙各192根 · 左/右墙各169根 · 冷灰斗192根 · 燃烧器192喷口',
      params: '高热负荷辐射区 | 需重点防范水冷壁高温腐蚀、吹灰磨损与冷灰斗砸伤',
      desc: '膜式水冷壁构成炉膛四周受热面，下接冷灰斗，四角布置切圆燃烧器。'
    } : null);
    const el = document.getElementById('zoneDetail');
    if (!info || !el) return;
    const sys = ZONE_TO_SYS[z] || info.sys;
    const { bySys } = buildPositionStatusMap(diagramState.unit);
    const st = bySys.get(sys);
    el.style.display = 'block';
    el.innerHTML = `
      <div class="card-title"><span class="badge badge-ww">${esc(info.sys)}</span> ${esc(info.title)}</div>
      <div class="info-grid">
        <div class="info-item"><div class="k">规格 / 材质</div><div class="v">${esc(info.spec)}</div></div>
        <div class="info-item"><div class="k">数量 / 规模</div><div class="v">${esc(info.count)}</div></div>
        ${st ? `<div class="info-item"><div class="k">实时筛查统计（${diagramState.unit === 'all' ? '全厂' : diagramState.unit + '#机组'}）</div><div class="v">已检 ${fmt(st.inspected)} / ${fmt(st.total)} 根 · 触阈/缺陷 <strong style="color:var(--danger)">${st.critical}</strong> · 预警 <strong style="color:var(--warn)">${st.warn}</strong> · 换管 ${st.replaced}</div></div>` : ''}
        <div class="info-item"><div class="k">运行与防磨防爆重点</div><div class="v" style="font-size:12px;">${esc(info.params)} · ${esc(info.desc)}</div></div>
      </div>
      ${SYS_LABELS[sys] ? '<div id="zoneSpatialMatrix" style="margin-top:16px;"></div>' : ''}`;
    if (SYS_LABELS[sys]) {
      renderTubeMatrix(document.getElementById('zoneSpatialMatrix'), {
        unit: diagramState.unit === 'all' ? '1' : diagramState.unit,
        sys,
        compact: true
      });
    }
    if (scroll) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function refreshInventorySpatial() {
    const host = document.getElementById('inventorySpatialHost');
    if (host) renderTubeMatrix(host, {});
  }

  window.BTSpatialMap = {
    buildPositionStatusMap,
    slicesForSurface,
    buildSliceGrid,
    renderTubeMatrix,
    refreshDiagramOverlay,
    refreshInventorySpatial,
    showZoneWithSpatial
  };
  /* 升级全局 showZone：兼容原有 SVG onclick="showZone('...')" 调用 */
  window.showZone = showZoneWithSpatial;
})();
