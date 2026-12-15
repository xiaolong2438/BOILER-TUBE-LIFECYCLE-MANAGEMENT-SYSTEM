/* 管段页只读视图。计算由可见页刷新/显式切换触发，不遍历全量台账。 */
(() => {
  'use strict';
  const PAGE = 10;
  const BASKET_KEY = 'blcms_outage_basket_v1';
  const assertions = { confirmed: '确认', uncertain: '待核实', negated: '否定' };
  const state = {
    mode: 'quadrant', unit: 'all', surface: '', group: 'known', page: 0,
    code: '', cell: '', detailPage: 0, qZone: 'all', qZoom: 'all', qCluster: '',
    panelKey: '', deltaKind: 'thickness', basketOpen: false
  };
  const unitName = () => state.unit === 'all' ? '全部机组' : `${state.unit}号炉`;
  const surfaceOf = code => getCodeSystem(code) || '未标明';
  const surfaceName = () => state.surface ? drawingSurfaceLabel(state.surface) : '全部受热面';
  const inSurface = sys => !state.surface || sys === state.surface;
  const mm = n => Number.isFinite(n) ? Number(n.toFixed(3)).toString() : '—';
  const pipe = info => ({ straight: '直管', bend: '弯管外侧' })[info.pipeType] || '未指定管型';
  const byId = id => document.getElementById(id);
  const h = value => escapeHTML(value);
  const inUnit = code => codeMatchesDashboardUnit(code, state.unit);
  function safeToast(msg, tone) {
    try { if (typeof showToast === 'function') showToast(msg, tone); } catch (_) {}
  }

  function loadBasket() {
    try {
      const raw = JSON.parse(localStorage.getItem(BASKET_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(x => x && typeof x.code === 'string') : [];
    } catch (_) { return []; }
  }
  function saveBasket(items) {
    try { localStorage.setItem(BASKET_KEY, JSON.stringify(items)); } catch (_) {}
  }
  function inBasket(code) {
    const norm = normalizedTubeCode(code);
    return loadBasket().some(x => x.code === norm);
  }
  function toggleBasket(code, reason = '') {
    const norm = normalizedTubeCode(code);
    if (!norm) return;
    const list = loadBasket();
    const idx = list.findIndex(x => x.code === norm);
    if (idx >= 0) {
      list.splice(idx, 1);
      saveBasket(list);
      safeToast(`已从停炉候选篮移出 ${norm}`, 'info');
      return;
    }
    const dp = decisionPoints().find(p => p.code === norm) || pendingConfirmPoints().find(p => p.code === norm);
    const mRow = [...margins().known, ...margins().unknown].find(r => r.code === norm);
    const autoReason = reason || (dp ? `${dp.zoneLabel}（${dp.reasons.join('、')}）` : mRow ? (Number.isFinite(mRow.warning?.margin) ? `裕量 ${mm(mRow.warning.margin)}mm` : mRow.info?.reason || '人工加入') : '人工加入停炉核查');
    list.push({
      code: norm,
      sys: surfaceOf(norm),
      margin: dp && Number.isFinite(dp.margin) ? dp.margin : (Number.isFinite(mRow?.warning?.margin) ? mRow.warning.margin : null),
      val: mRow?.point?.val ?? null,
      threshold: mRow?.info?.threshold ?? null,
      reason: autoReason,
      addedAt: new Date().toISOString().slice(0, 10)
    });
    saveBasket(list);
    safeToast(`已加入停炉换管/割管候选篮（共 ${list.length} 根）`, 'ok');
  }
  function exportBasketCSV() {
    const list = loadBasket();
    if (!list.length) { safeToast('候选篮为空，请先在图中点选管段加入。', 'warn'); return; }
    const cols = ['序号', '管段编码', '受热面', '最新实测壁厚(mm)', '理论下限(mm)', '安全裕量(mm)', '入选依据与建议动作', '加入日期'];
    const esc = v => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = ['\uFEFF' + cols.join(',')].concat(list.map((it, i) => [
      i + 1, it.code, drawingSurfaceLabel(it.sys),
      it.val ?? '—', it.threshold !== null && it.threshold !== undefined ? mm(it.threshold) : '—',
      it.margin !== null && it.margin !== undefined ? (it.margin >= 0 ? '+' : '') + mm(it.margin) : '待完善',
      it.reason, it.addedAt
    ].map(esc).join(',')));
    if (typeof downloadBlob === 'function') {
      downloadBlob(`下次停炉换管与割管派工单_${new Date().toISOString().slice(0, 10)}.csv`, lines.join('\n'), 'text/csv;charset=utf-8;');
    }
  }
  function pushBasketToReport() {
    const list = loadBasket();
    if (!list.length || typeof window.addOperationalVizToReport !== 'function') return;
    window.addOperationalVizToReport({
      title: '下次停炉换管与割管重点候选清单',
      scope: `人工审定候选篮 · 共 ${list.length} 根重点管段`,
      unit: '根',
      columns: ['管段编码', '受热面', '实测壁厚(mm)', '理论下限(mm)', '安全裕量(mm)', '入选依据'],
      rows: list.map(it => [
        it.code, drawingSurfaceLabel(it.sys),
        it.val !== null && it.val !== undefined ? String(it.val) : '—',
        it.threshold !== null && it.threshold !== undefined ? mm(it.threshold) : '—',
        it.margin !== null && it.margin !== undefined ? `${it.margin >= 0 ? '+' : ''}${mm(it.margin)}` : '待完善',
        it.reason
      ])
    });
  }

  function activeServiceCodes() {
    return cachedTubeData('tube-viz:active:' + state.unit, collectActiveServiceCodes);
  }

  function collectActiveServiceCodes() {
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
        const snapshot = latestTubeThickness(code);
        const point = snapshot.point || snapshot.review[0];
        if (!point) continue;
        const trusted = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
        const info = snapshot.point ? trusted : { ...trusted, matched: false, threshold: null, reason: '日期或换管先后待核实' };
        const warning = assessReplacementWarning(snapshot.point?.val, info);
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
        const ref = typeof getTubeHardnessLimit === 'function' ? getTubeHardnessLimit(code, material, latestRec.spec) : getHardnessMaterialRef(material);
        const firstVal = records[0].val;
        const delta = records.length >= 2 ? latestRec.val - firstVal : null;
        if (!ref) {
          unknown.push({ code, val: latestRec.val, date: latestDate, datePrecision: latestRec.datePrecision, material, ref: null, status: 'unknown', label: '缺少材质参考区间', deviation: null, delta, records, latestGroup });
          continue;
        }
        const high = latestRec.val > ref.high;
        const low = latestRec.val < ref.low;
        const status = high ? 'high' : low ? 'low' : 'normal';
        const suffix = ref.formal ? '' : '（参考）';
        const label = high ? `超上限 +${Math.round(latestRec.val - ref.high)} HB${suffix}` : low ? `偏低软化 -${Math.round(ref.low - latestRec.val)} HB${suffix}` : (ref.formal ? '限值区间内' : '材质参考内');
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

  // 只共享原始分类。象限按记录累计，矩阵另行去重和处理同源冲突。
  function* classifiedEvents() {
    const cache = cachedTubeData('tube-viz:classifications', () => new WeakMap());
    for (const event of userDB.events) {
      if (!event.code || !inUnit(event.code) || ['报废更换', '安装投运'].includes(event.type)) continue;
      if (!cache.has(event)) cache.set(event, classifyInspectionFindings(event));
      const items = cache.get(event);
      if (items.length) yield { event, code: normalizedTubeCode(event.code), items };
    }
  }

  function quadrantEvidence() {
    return cachedTubeData('tube-viz:evidence:' + state.unit, () => {
      const hardness = hardnessList();
      const hMap = new Map([...hardness.known, ...hardness.unknown].map(r => [r.code, r]));
      const defectByCode = new Map();
      for (const { code, items } of classifiedEvents()) {
        const cur = defectByCode.get(code) || { confirmed: 0, uncertain: 0, keywords: [] };
        for (const f of items) {
          if (f.assertion === 'confirmed') { cur.confirmed++; cur.keywords.push(f.keyword); }
          else if (f.assertion === 'uncertain') { cur.uncertain++; cur.keywords.push('待核:' + f.keyword); }
        }
        if (cur.confirmed || cur.uncertain) defectByCode.set(code, cur);
      }
      return { hMap, defectByCode };
    });
  }

  /* 四维换管决策象限数据：基于真实壁厚裕量、硬度偏离、缺陷极性与减薄压力，不凭空编造评分 */
  function decisionPoints() {
    return cachedTubeData('tube-viz:quadrant:' + state.unit, () => {
      const mMap = new Map(margins().known.map(r => [r.code, r]));
      const { hMap, defectByCode } = quadrantEvidence();

      const points = [];
      for (const [code, mRow] of mMap) {
        const hb = hMap.get(code) || null;
        const df = defectByCode.get(code) || { confirmed: 0, uncertain: 0, keywords: [] };
        const hbPressure = hb && hb.deviation > 0 ? Math.min(45, Math.round(hb.deviation * 1.4)) : 0;
        const dfPressure = Math.min(55, df.confirmed * 28 + df.uncertain * 12);
        const pressure = Math.min(100, hbPressure + dfPressure);
        const hasMultiEvidence = hbPressure > 0 || dfPressure > 0;
        const margin = mRow.warning.margin;
        const zone = margin <= 0 ? 'replace-now'
          : (margin <= 0.20 + 1e-9 || pressure >= 25) ? 'inspect-priority'
          : (pressure > 0 || margin <= 0.6) ? 'watch'
          : 'safe';
        const zoneLabel = {
          'replace-now': '下次停炉必换区',
          'inspect-priority': '重点复核/割管区',
          'watch': '持续跟踪区',
          'safe': '安全运行区'
        }[zone];
        const reasons = [];
        if (margin <= 0) reasons.push(`壁厚触阈(${margin.toFixed(2)}mm)`);
        else if (margin <= 0.20 + 1e-9) reasons.push(`逼近下限(+${margin.toFixed(2)}mm)`);
        if (hb && hb.deviation > 0) reasons.push(`硬度${hb.label}`);
        if (df.confirmed > 0) reasons.push(`确认缺陷 ${df.confirmed} 项`);
        else if (df.uncertain > 0) reasons.push(`待核实 ${df.uncertain} 项`);
        if (!hasMultiEvidence) reasons.push('仅单维测厚依据');

        points.push({
          code, sys: surfaceOf(code), margin, pressure, hasMultiEvidence, zone, zoneLabel,
          reasons, mRow, hb, df,
          radius: 7 + Math.min(11, df.confirmed * 3 + df.uncertain * 1.5 + (hb && hb.deviation > 0 ? 3 : 0))
        });
      }
      const order = { 'replace-now': 0, 'inspect-priority': 1, 'watch': 2, 'safe': 3 };
      points.sort((a, b) => order[a.zone] - order[b.zone] || a.margin - b.margin || b.pressure - a.pressure || a.code.localeCompare(b.code));
      return points;
    });
  }

  function pendingConfirmPoints() {
    return cachedTubeData('tube-viz:quadrant-pending:' + state.unit, () => {
      const formalSet = new Set(decisionPoints().map(p => p.code));
      const uMap = new Map(margins().unknown.map(r => [r.code, r]));
      const { hMap, defectByCode } = quadrantEvidence();
      const codes = new Set([...uMap.keys(), ...hMap.keys(), ...defectByCode.keys()]);
      const pts = [];
      for (const code of codes) {
        if (formalSet.has(code)) continue;
        const mRow = uMap.get(code) || null;
        const hb = hMap.get(code) || null;
        const df = defectByCode.get(code) || { confirmed: 0, uncertain: 0, keywords: [] };
        const hbPressure = hb && hb.deviation > 0 ? Math.min(45, Math.round(hb.deviation * 1.4)) : 0;
        const dfPressure = Math.min(55, df.confirmed * 28 + df.uncertain * 12);
        const pressure = Math.min(100, hbPressure + dfPressure);
        const reasons = [];
        if (mRow) reasons.push(mRow.info.reason || '待补全材料库正式限值');
        else reasons.push('缺少当前服役期实测壁厚');
        if (hb && hb.deviation > 0) reasons.push(`硬度${hb.label}`);
        else if (hb) reasons.push(`硬度 ${hb.val} HB`);
        if (df.confirmed > 0) reasons.push(`确认缺陷 ${df.confirmed} 项`);
        else if (df.uncertain > 0) reasons.push(`待核实 ${df.uncertain} 项`);
        pts.push({
          code, sys: surfaceOf(code), margin: null, pressure, pending: true,
          zone: 'pending-confirm', zoneLabel: '待进一步完善确认区',
          reasons, mRow, hb, df,
          radius: 7 + Math.min(10, df.confirmed * 3 + df.uncertain * 1.5 + (hb && hb.deviation > 0 ? 3 : 0))
        });
      }
      pts.sort((a, b) => b.pressure - a.pressure || a.code.localeCompare(b.code));
      return pts;
    });
  }

  function filteredPendingConfirmPoints() {
    const pts = pendingConfirmPoints();
    return state.surface ? pts.filter(p => inSurface(p.sys)) : pts;
  }

  /* 1. 屏间横向风险剖面模型（沿炉左 L -> 炉右 R 或墙位分组） */
  function extractPanelGroup(code) {
    const p = typeof parseTubeCode === 'function' ? parseTubeCode(code) : null;
    if (!p) {
      const m = String(code || '').match(/-([LRFB]\d{3})-/);
      return m ? { key: `${surfaceOf(code)}:${m[1]}`, sys: surfaceOf(code), pos: m[1], order: Number(m[1].slice(1)) || 999, label: m[1] } : null;
    }
    const sys = p.sys;
    if (sys === 'SLB') {
      const wallMap = { F000: ['前墙', 1], L000: ['左墙', 2], R000: ['右墙', 3], B000: ['后墙', 4] };
      if (p.corner) return { key: `${sys}:J${p.corner}`, sys, pos: `J${p.corner}`, order: 10 + p.corner, label: `#${p.corner}角燃烧器` };
      const w = wallMap[p.pos] || [p.pos || '未标墙', 9];
      return { key: `${sys}:${p.pos || 'W'}`, sys, pos: p.pos || 'W', order: w[1], label: w[0] };
    }
    const pos = p.pos || (p.space ? `${p.space}KJ` : 'P000');
    const dir = pos[0];
    const num = Number(p.posNum) || 0;
    const order = (dir === 'L' ? 0 : dir === 'R' ? 1000 : dir === 'F' ? 2000 : 3000) + num;
    const unitWord = ['GGRQ', 'GZRQ', 'PSGRQ', 'DPGRQ'].includes(sys) ? '屏' : '排';
    const label = num > 0 ? `${dir === 'R' ? '右' : ''}${num}${unitWord}` : pos;
    return { key: `${sys}:${pos}`, sys, pos, num, order, label };
  }

  function panelProfileData() {
    return cachedTubeData('tube-viz:panel-profile:' + state.unit, () => {
      const all = decisionPoints();
      const pend = pendingConfirmPoints();
      const map = new Map();
      const ensure = (g) => {
        if (!map.has(g.key)) {
          map.set(g.key, { ...g, items: [], pendingItems: [], margins: [], maxPressure: 0, replaceCount: 0, warnCount: 0, hbAlert: 0, dfAlert: 0 });
        }
        return map.get(g.key);
      };
      for (const pt of all) {
        const g = extractPanelGroup(pt.code);
        if (!g) continue;
        const bucket = ensure(g);
        bucket.items.push(pt);
        bucket.margins.push(pt.margin);
        if (pt.pressure > bucket.maxPressure) bucket.maxPressure = pt.pressure;
        if (pt.zone === 'replace-now') bucket.replaceCount++;
        else if (pt.zone === 'inspect-priority') bucket.warnCount++;
        if (pt.hb && pt.hb.deviation > 0) bucket.hbAlert++;
        if (pt.df && (pt.df.confirmed > 0 || pt.df.uncertain > 0)) bucket.dfAlert++;
      }
      for (const pt of pend) {
        const g = extractPanelGroup(pt.code);
        if (!g) continue;
        const bucket = ensure(g);
        bucket.pendingItems.push(pt);
        if (pt.pressure > bucket.maxPressure) bucket.maxPressure = pt.pressure;
        if (pt.hb && pt.hb.deviation > 0) bucket.hbAlert++;
        if (pt.df && (pt.df.confirmed > 0 || pt.df.uncertain > 0)) bucket.dfAlert++;
      }
      const list = [];
      for (const b of map.values()) {
        b.margins.sort((x, y) => x - y);
        const n = b.margins.length;
        const q = frac => n ? b.margins[Math.min(n - 1, Math.max(0, Math.floor((n - 1) * frac)))] : null;
        b.minMargin = n ? b.margins[0] : null;
        b.maxMargin = n ? b.margins[n - 1] : null;
        b.p25 = q(0.25);
        b.median = q(0.5);
        b.p75 = q(0.75);
        b.totalCount = n + b.pendingItems.length;
        b.worstCode = b.items[0]?.code || b.pendingItems[0]?.code || '';
        b.tone = b.replaceCount > 0 ? 'replace-now'
          : (b.warnCount > 0 || (b.minMargin !== null && b.minMargin <= 0.20 + 1e-9) || b.maxPressure >= 25) ? 'inspect-priority'
          : n === 0 ? 'pending-confirm'
          : b.minMargin <= 0.6 ? 'watch' : 'safe';
        list.push(b);
      }
      list.sort((a, b) => a.sys.localeCompare(b.sys) || a.order - b.order);
      return list;
    });
  }

  function filteredPanelProfile() {
    const all = panelProfileData();
    if (state.surface) return all.filter(b => b.sys === state.surface);
    // 未选受热面时默认聚焦数据最多或风险最高的主受热面，并提供提示
    if (!all.length) return [];
    const bySys = new Map();
    for (const b of all) {
      const s = bySys.get(b.sys) || { sys: b.sys, risk: 0, count: 0 };
      s.count += b.totalCount;
      s.risk += b.replaceCount * 10 + b.warnCount * 3;
      bySys.set(b.sys, s);
    }
    const topSys = [...bySys.values()].sort((a, b) => b.risk - a.risk || b.count - a.count)[0].sys;
    return all.filter(b => b.sys === topSys);
  }

  /* 2. 跨检修周期劣化对比模型（支持 ≥2 期壁厚 Δmm 与硬度 ΔHB，含月精度批次，不虚构日斜率） */
  function outageDeltaModel() {
    return cachedTubeData('tube-viz:outage-delta:' + state.unit, () => {
      const thicknessRows = [], hardnessRows = [];
      for (const code of activeServiceCodes()) {
        const evs = currentTubeEvents(code).filter(e => sameTubeMeasurement(e.code, code) && isTubeInspectionEvidence(e));
        if (evs.length < 2) continue;
        // 按检修批次/年月聚合壁厚（同批/同期取最薄保守值）
        const tByPeriod = new Map();
        const hByPeriod = new Map();
        for (const e of evs) {
          const win = inspectionDateWindow(e.date, e.datePrecision);
          const periodKey = win ? (win.precision === 'month' ? win.label : win.label.slice(0, 10)) : String(e.date || '').trim();
          if (!periodKey) continue;
          const batchKey = e.batch ? `${periodKey.slice(0, 7)}|${e.batch}` : periodKey;
          const tVal = positiveThickness(e.thickness) ?? positiveThickness(String(e.desc || '').match(/(?:壁厚|减薄至|厚度)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*mm/i)?.[1]);
          if (tVal !== null) {
            const cur = tByPeriod.get(batchKey);
            if (!cur || tVal < cur.val) tByPeriod.set(batchKey, { dateStr: win?.label || periodKey, sortKey: win ? win.start : Date.parse(periodKey) || 0, batch: e.batch || '', val: tVal });
          }
          const hVal = parseFloat(e.hardness);
          if (Number.isFinite(hVal) && hVal > 0) {
            const cur = hByPeriod.get(batchKey);
            if (!cur || hVal > cur.val) hByPeriod.set(batchKey, { dateStr: win?.label || periodKey, sortKey: win ? win.start : Date.parse(periodKey) || 0, batch: e.batch || '', val: hVal, material: e.material || '' });
          }
        }
        const tPeriods = [...tByPeriod.values()].sort((a, b) => a.sortKey - b.sortKey || a.dateStr.localeCompare(b.dateStr));
        if (tPeriods.length >= 2) {
          const prev = tPeriods[tPeriods.length - 2], curr = tPeriods[tPeriods.length - 1];
          const first = tPeriods[0];
          const delta = curr.val - prev.val; // 负数代表减薄
          const totalDelta = curr.val - first.val;
          const info = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
          const margin = Number.isFinite(info?.threshold) ? curr.val - info.threshold : null;
          thicknessRows.push({
            code, sys: surfaceOf(code), periods: tPeriods, prev, curr, first,
            delta, totalDelta, threshold: info?.threshold ?? null, margin,
            info
          });
        }
        const hPeriods = [...hByPeriod.values()].sort((a, b) => a.sortKey - b.sortKey || a.dateStr.localeCompare(b.dateStr));
        if (hPeriods.length >= 2) {
          const prev = hPeriods[hPeriods.length - 2], curr = hPeriods[hPeriods.length - 1];
          const delta = curr.val - prev.val;
          const mat = curr.material || getTubeMaterialText(code) || '';
          const ref = typeof getTubeHardnessLimit === 'function' ? getTubeHardnessLimit(code, mat) : getHardnessMaterialRef(mat);
          hardnessRows.push({
            code, sys: surfaceOf(code), periods: hPeriods, prev, curr, delta, material: mat, ref
          });
        }
      }
      // 壁厚按最近跨期减薄最严重（delta 最小/最负）优先排序
      thicknessRows.sort((a, b) => a.delta - b.delta || (a.margin ?? 99) - (b.margin ?? 99) || a.code.localeCompare(b.code));
      // 硬度按跨期变化绝对值最大优先排序
      hardnessRows.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.code.localeCompare(b.code));
      return { thicknessRows, hardnessRows };
    });
  }

  function filteredOutageDelta() {
    const m = outageDeltaModel();
    return state.surface
      ? { thicknessRows: m.thicknessRows.filter(r => inSurface(r.sys)), hardnessRows: m.hardnessRows.filter(r => inSurface(r.sys)) }
      : m;
  }

  /* 4. 待进一步完善确认区 · 按规格材质与缺失根因聚合闭环治理 */
  function pendingGovernanceGroups(pendingPts) {
    const groups = new Map();
    const lib = typeof getMaterialLibrary === 'function' ? getMaterialLibrary() : [];
    for (const pt of pendingPts) {
      const info = pt.mRow?.info;
      const sys = pt.sys;
      const spec = (info?.spec || pt.mRow?.point?.event?.spec || '未标规格').trim();
      const mat = (info?.material || pt.hb?.material || pt.mRow?.point?.event?.material || '未标材质').trim();
      const reason = pt.mRow ? (info?.reason || '材料库缺少正式限值') : '仅硬度/无损检测（暂缺测厚）';
      const key = `${sys}|${spec}|${mat}|${reason}`;
      if (!groups.has(key)) {
        // 在材料库里找可编辑的匹配行
        let matKeyEnc = '';
        if (pt.mRow && info?.row && typeof materialKey === 'function') {
          matKeyEnc = encodeURIComponent(materialKey(info.row));
        } else if (pt.mRow && typeof materialKey === 'function') {
          const hit = lib.find(it => it.sys === sys && String(it.spec || '').includes(spec) && (!mat || String(it.material || '').toUpperCase().includes(mat.toUpperCase())));
          if (hit) matKeyEnc = encodeURIComponent(materialKey(hit));
        }
        groups.set(key, { key, sys, spec, mat, reason, count: 0, maxPressure: 0, sampleCodes: [], matKeyEnc, hasThickness: Boolean(pt.mRow) });
      }
      const g = groups.get(key);
      g.count++;
      if (pt.pressure > g.maxPressure) g.maxPressure = pt.pressure;
      if (g.sampleCodes.length < 3) g.sampleCodes.push(pt.code);
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || b.maxPressure - a.maxPressure);
  }

  function filteredDecisionPoints() {
    const pts = decisionPoints();
    return state.surface ? pts.filter(p => inSurface(p.sys)) : pts;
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
      for (const { event, code, items } of classifiedEvents()) {
        for (const f of items) {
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
  function basketButton(code) {
    const picked = inBasket(code);
    return button('basket-toggle', picked ? '✓ 已入停炉候选篮' : '+ 加入换管/割管候选', code, `class="tv-button tv-btn-basket${picked ? ' is-picked' : ''}"`);
  }

  function basketDrawerHTML(list) {
    if (!state.basketOpen) return '';
    return `<section class="tv-basket-drawer" aria-label="停炉换管与割管候选篮">
      <div class="tv-basket-head">
        <div>
          <strong>下次停炉换管 / 割管重点候选篮（共 ${list.length} 根）</strong>
          <span class="tv-note" style="margin:0;">跨视图勾选保存于本地浏览器，可一键导出施工派工单 CSV 或推入总览专业报告。</span>
        </div>
        <div class="tv-controls" style="margin:0;">
          ${list.length ? button('basket-csv', '导出派工单 CSV') + button('basket-report', '推入专业报告') + button('basket-clear', '清空候选篮') : ''}
          ${button('basket-open', '收起')}
        </div>
      </div>
      ${list.length ? `<div class="tv-scroll"><table class="tv-matrix tv-basket-table">
        <thead><tr><th>序号</th><th>管段编码</th><th>受热面</th><th>最新实测</th><th>理论下限</th><th>安全裕量</th><th>入选依据</th><th>操作</th></tr></thead>
        <tbody>${list.map((it, i) => `<tr>
          <td>${i + 1}</td>
          <td>${button('tube', it.code, it.code)}</td>
          <td>${h(drawingSurfaceLabel(it.sys))}</td>
          <td>${it.val !== null && it.val !== undefined ? `${it.val} mm` : '—'}</td>
          <td>${it.threshold !== null && it.threshold !== undefined ? `${mm(it.threshold)} mm` : '—'}</td>
          <td><strong>${it.margin !== null && it.margin !== undefined ? `${it.margin >= 0 ? '+' : ''}${mm(it.margin)} mm` : '待完善'}</strong></td>
          <td style="text-align:left;">${h(it.reason)}</td>
          <td>${button('profile', '档案', it.code)} ${button('basket-toggle', '移出', it.code)}</td>
        </tr>`).join('')}</tbody>
      </table></div>` : '<p class="tv-empty">候选篮为空。在下方任意图表中点击管段，再点「+ 加入换管/割管候选」即可归集下次停炉重点管段。</p>'}
    </section>`;
  }

  function header() {
    const kind = state.mode === 'hardness' ? 'hardness' : 'margin';
    const observed = state.mode === 'findings' ? findings().surfaces : cachedTubeData(`tube-viz:surfaces:${kind}:${state.unit}`, () => {
      const { known, unknown } = kind === 'hardness' ? hardnessList() : margins();
      return [...new Set([...known, ...unknown].map(r => surfaceOf(r.code)))];
    });
    const surfaces = [...new Set([...CODE_SYSTEMS.map(r => r.sys), ...observed, state.surface].filter(Boolean))];
    const basket = loadBasket(), basketCount = basket.length;
    return `<div class="tv-header"><div><div class="tv-kicker">管段综合分析 · 本地记录驾驶舱</div><h3>换管决策沙盘：象限、屏间剖面、跨期劣化与缺陷证据</h3></div><div class="tv-controls"><label>机组 <select data-tv-unit aria-label="管段图表机组">${['all','1','2'].map(u=>`<option value="${u}" ${u === state.unit ? 'selected' : ''}>${u === 'all' ? '全部机组' : u+'号炉'}</option>`).join('')}</select></label><label>受热面 <select data-tv-surface aria-label="管段图表受热面"><option value="">全部受热面</option>${surfaces.map(sys=>`<option value="${h(sys)}" ${sys === state.surface ? 'selected' : ''}>${h(drawingSurfaceLabel(sys))}</option>`).join('')}</select></label><button type="button" class="tv-button tv-basket-trigger${basketCount ? ' has-items' : ''}" data-tv="basket-open" ${pressed(state.basketOpen)}>停炉候选篮 <strong>${basketCount}</strong></button>${button('report','加入报告')}</div></div>
      ${basketDrawerHTML(basket)}
      <div class="tv-controls tv-mode-tabs" role="group" aria-label="图表切换">${button('mode','换管决策象限','quadrant',pressed(state.mode === 'quadrant'))}${button('mode','屏间风险剖面','panel-profile',pressed(state.mode === 'panel-profile'))}${button('mode','跨期劣化对比','outage-delta',pressed(state.mode === 'outage-delta'))}${button('mode','壁厚裕量排序','margin',pressed(state.mode === 'margin'))}${button('mode','硬度劣化排行','hardness',pressed(state.mode === 'hardness'))}${button('mode','缺陷证据气泡矩阵','findings',pressed(state.mode === 'findings'))}</div>`;
  }

  /* 3. 一体化主从联动双栏诊断舱（左：内嵌单管四轨同步时间轴；右：实测依据 + 本地寿命预测摘要） */
  function linkedCockpitHTML(code, summaryLinesHTML, extraControlsHTML = '') {
    const quadHTML = typeof window !== 'undefined' && window.BTQuadTimeline && typeof window.BTQuadTimeline.renderHTML === 'function'
      ? window.BTQuadTimeline.renderHTML(code)
      : '';
    let forecastCard = '';
    if (typeof predictThicknessTrendFromHistory === 'function' && typeof extractThicknessData === 'function') {
      const pts = extractThicknessData(code, { includeSystem: false });
      const pred = predictThicknessTrendFromHistory(code, pts, selectedTubePipeType(code));
      const rulText = pred?.rul === 0 ? '0 h（已触阈）' : (pred?.rulText && pred.rulText !== '不可可靠预测' ? `${pred.rulText} h` : (pts.length < 2 ? '需 ≥2 期日精度测厚拟合' : (pred?.rulText || '暂不外推')));
      const rateText = Number.isFinite(pred?.rateValue) && pred.rateValue > 0 ? `${pred.rateValue.toFixed(3)} mm/年` : (pred?.rate && !/0\.000/.test(pred.rate) ? pred.rate : (pts.length < 2 ? '单期/月精度仅静态判读' : '稳定 / 无显著减薄'));
      const twoYearText = (pred?.twoYear && typeof formatTwoYearText === 'function') ? formatTwoYearText(pred.twoYear).replace(/^两年后壁厚\s*/, '') : '待多期日精度复测';
      const curPipe = selectedTubePipeType(code) || '';
      forecastCard = `<div class="tv-cockpit-forecast">
        <div class="tv-cf-head">
          <span>本地减薄与寿命快览</span>
          <span class="tv-cf-pipe">管型口径：<strong>${h(pipe(pred?.thresholdInfo || {}))}</strong>
            ${button('set-pipe', '按直管', `${code}|straight`, pressed(curPipe === 'straight'))}
            ${button('set-pipe', '按弯管外侧', `${code}|bend`, pressed(curPipe === 'bend'))}
          </span>
        </div>
        <div class="tv-cf-grid">
          <div><small>日精度拟合点数</small><strong>${pts.length} 期</strong></div>
          <div><small>保守减薄速率</small><strong>${h(rateText)}</strong></div>
          <div><small>两年后壁厚预测</small><strong>${h(twoYearText)}</strong></div>
          <div><small>触阈参考工时</small><strong>${h(rulText)}</strong></div>
        </div>
      </div>`;
    }
    return `<section class="tv-detail tv-cockpit" tabindex="-1" data-tv-detail>
      <div class="tv-cockpit-bar">
        <div><span class="tv-kicker">单管主从联动诊断舱</span><h4>${h(code)} · ${h(drawingSurfaceLabel(surfaceOf(code)))}</h4></div>
        <div class="tv-controls" style="margin:0;">
          ${basketButton(code)}
          ${button('profile','跳转下方完整档案',code)}
          ${button('trend','展开双预测扇形图 & AI 分析',code)}
          ${button('clear','收起诊断舱')}
        </div>
      </div>
      <div class="tv-cockpit-grid${quadHTML ? '' : ' is-single'}">
        <div class="tv-cockpit-evidence">
          ${summaryLinesHTML}
          ${forecastCard}
          ${extraControlsHTML}
        </div>
        ${quadHTML ? `<div class="tv-cockpit-quad">${quadHTML}</div>` : ''}
      </div>
    </section>`;
  }
  function marginDetail(row) {
    const { code, point, info, warning } = row;
    const summary = `<p>${h(point.dateStr)} · <strong>${h(point.val)} mm</strong> · ${h(point.source)}</p>
      <p>${h(pipe(info))} · 理论下限 <strong>${mm(info.threshold)} mm</strong> · 裕量 <strong>${mm(warning.margin)} mm</strong> · ${h(warning.label)}</p>
      <p>阈值来源：${h(info.source)}${info.reason && info.source !== info.reason ? '；'+h(info.reason) : ''}</p>
      <details><summary>核对当日 ${point.observations.length} 条实测记录</summary><ul>${point.observations.map(o=>`<li>${h(o.dateStr)} · ${h(o.val)} mm · ${h(o.sourceId || (o.ts != null ? '本地记录 '+o.ts : o.source))}</li>`).join('')}</ul></details>`;
    return linkedCockpitHTML(code, summary);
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
    const summary = `<p>${h(date || '日期未记')}${datePrecision ? '（'+h(datePrecision)+'精度）' : ''} · <strong>${h(val)} HB</strong> · ${h(label)}</p>
      <p>材质：${h(material || '未填')} · 参考区间：${ref ? `${ref.low}~${ref.high} HB（${h(ref.label)}${ref.direction ? '，典型趋势：'+h(ref.direction) : ''}）` : '未匹配到材质硬度参考区间'}</p>
      <p>${h(deltaText)}</p>
      <details><summary>核对当前服役期 ${records.length} 条硬度记录</summary><ul>${records.map(o=>`<li>${h(o.date || '日期未记')}${o.datePrecision ? '（'+h(o.datePrecision)+'精度）' : ''} · ${h(o.val)} HB · ${h(o.sourceId || (o.ts != null ? '本地记录 '+o.ts : o.type))}${o.batch ? ' · '+h(o.batch) : ''}</li>`).join('')}</ul></details>`;
    return linkedCockpitHTML(code, summary);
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
  function quadrantDetail(pt) {
    const { code, mRow, hb, df, zoneLabel, reasons, pressure, pending } = pt;
    const thickLine = pending
      ? (mRow ? `壁厚实测 <strong>${h(mRow.point.val)} mm</strong>（${h(mRow.point.dateStr)}）· <strong>待完善</strong>（${h(mRow.info.reason || '缺少材料库正式限值')}）` : '壁厚实测：<strong>暂无当前服役期测厚记录</strong>')
      : `壁厚实测 <strong>${h(mRow.point.val)} mm</strong>（${h(mRow.point.dateStr)}）· ${h(pipe(mRow.info))}下限 ${mm(mRow.info.threshold)} mm · 裕量 <strong>${pt.margin >= 0 ? '+' : ''}${mm(pt.margin)} mm</strong>`;
    const matKeyEnc = pending && mRow?.info?.row && typeof materialKey === 'function' ? encodeURIComponent(materialKey(mRow.info.row)) : '';
    const extra = matKeyEnc ? `<div class="tv-controls" style="margin-top:.5rem;">${button('edit-mat', '去材料库补录此规格正式限值', matKeyEnc)}</div>` : '';
    const summary = `<p><span class="tv-zone-pill tv-zp-${h(pt.zone)}">${h(zoneLabel)}</span> · 多维劣化压力指数：<strong>${pressure}</strong></p>
      <p>${thickLine}</p>
      <p>诊断依据：${h(reasons.join(' · '))}${hb ? ` · 硬度 ${hb.val} HB（${h(hb.label)}）` : ''}${df.confirmed || df.uncertain ? ` · 确认缺陷 ${df.confirmed} / 待核 ${df.uncertain}` : ''}</p>`;
    return linkedCockpitHTML(code, summary, extra);
  }
  function quadrantClusterDetail(cluster) {
    const items = cluster.items;
    state.detailPage = Math.min(state.detailPage, Math.max(0, Math.ceil(items.length / PAGE) - 1));
    const pageItems = items.slice(state.detailPage * PAGE, (state.detailPage + 1) * PAGE);
    return `<section class="tv-detail" tabindex="-1" data-tv-detail>
      <h4>聚合簇明细 · ${h(cluster.zoneLabel)}（共 ${items.length} 根密集管段）</h4>
      <p class="tv-note">以下管段在当前坐标尺度下位置邻近，已自动聚合避免重叠；点击任意管段可展开双栏联动诊断舱或加入停炉候选篮。</p>
      <ol start="${state.detailPage * PAGE + 1}">${pageItems.map(p => `<li>
        <strong>${h(p.code)}</strong> · ${p.pending ? '裕量 <strong>待完善</strong>' : `裕量 <strong>${p.margin >= 0 ? '+' : ''}${mm(p.margin)} mm</strong>`} · 压力 ${p.pressure} · ${h(p.reasons.join(' · '))}
        <div class="tv-controls" style="margin:.3rem 0 0;">${button('tube','联动诊断舱',p.code)}${basketButton(p.code)}${button('profile','完整档案',p.code)}</div>
      </li>`).join('')}</ol>
      ${pager('detail-page', state.detailPage, items.length)}
      <div class="tv-controls">${button('clear','收起簇明细')}</div>
    </section>`;
  }
  function clusterQuadrantPoints(pts, sx, sy, pendingX) {
    const dense = pts.length > 24;
    const thresholdPx = dense ? 24 : 18;
    const clusters = [];
    for (const p of pts) {
      const x = p.pending ? pendingX : sx(p.margin), y = sy(p.pressure);
      let hit = null;
      if (pts.length > 10) {
        for (const c of clusters) {
          if (c.zone !== p.zone) continue;
          if (Math.hypot(c.x - x, c.y - y) <= thresholdPx) { hit = c; break; }
        }
      }
      if (hit) {
        const n = hit.items.length;
        hit.x = (hit.x * n + x) / (n + 1);
        hit.y = (hit.y * n + y) / (n + 1);
        hit.items.push(p);
      } else {
        clusters.push({ id: `cl-${clusters.length}`, zone: p.zone, zoneLabel: p.zoneLabel, x, y, items: [p] });
      }
    }
    return clusters;
  }
  function fallbackQuadrantChart(pending) {
    const hbMap = new Map(filteredHardness().known.map(r => [r.code, r]));
    const defectMap = new Map();
    for (const c of filteredFindings().cells.values()) {
      for (const f of c.confirmed) { const cur = defectMap.get(f.code) || { confirmed: 0, uncertain: 0 }; cur.confirmed++; defectMap.set(f.code, cur); }
      for (const f of c.uncertain) { const cur = defectMap.get(f.code) || { confirmed: 0, uncertain: 0 }; cur.uncertain++; defectMap.set(f.code, cur); }
    }
    const refPts = pending.map(({ code, point, info }) => {
      const hb = hbMap.get(code) || null;
      const df = defectMap.get(code) || { confirmed: 0, uncertain: 0 };
      const hbP = hb && hb.deviation > 0 ? Math.min(45, Math.round(hb.deviation * 1.4)) : 0;
      const dfP = Math.min(55, df.confirmed * 28 + df.uncertain * 12);
      const pressure = Math.min(100, hbP + dfP);
      const nominal = Number(info.nominalWall);
      const ratio = Number.isFinite(nominal) && nominal > 0 ? (point.val / nominal) * 100 : null;
      const zone = (ratio !== null && ratio <= 80) ? 'replace-now' : (pressure >= 25 || (ratio !== null && ratio <= 85)) ? 'inspect-priority' : pressure > 0 ? 'watch' : 'safe';
      const zoneLabel = { 'replace-now': '壁厚留存偏低（参考）', 'inspect-priority': '重点复核（参考）', watch: '持续跟踪（参考）', safe: '留存充裕（参考）' }[zone];
      return { code, val: point.val, nominal, ratio, dateStr: point.dateStr, reason: info.reason, pressure, zone, zoneLabel, hb, df };
    }).filter(p => p.ratio !== null);
    if (!refPts.length) return '';
    const W = 880, H = 360, padL = 64, padR = 30, padT = 32, padB = 46;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const minX = Math.min(72, ...refPts.map(p => p.ratio - 3));
    const maxX = Math.max(105, ...refPts.map(p => p.ratio + 3));
    const sx = v => padL + ((v - minX) / Math.max(1, maxX - minX)) * plotW;
    const sy = v => padT + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH;
    const x80 = sx(80), x85 = sx(85), ySplit = sy(25);
    const toneOf = z => z === 'replace-now' ? 'var(--danger)' : z === 'inspect-priority' ? 'var(--warn)' : z === 'watch' ? 'var(--accent)' : 'var(--ok)';
    const clusters = [];
    for (const p of refPts) {
      const x = sx(p.ratio), y = sy(p.pressure);
      let hit = null;
      if (refPts.length > 10) {
        for (const c of clusters) {
          if (c.zone === p.zone && Math.hypot(c.x - x, c.y - y) <= 22) { hit = c; break; }
        }
      }
      if (hit) { const n = hit.items.length; hit.x = (hit.x * n + x) / (n + 1); hit.y = (hit.y * n + y) / (n + 1); hit.items.push(p); }
      else clusters.push({ id: `ref-${clusters.length}`, x, y, zone: p.zone, zoneLabel: p.zoneLabel, items: [p] });
    }
    const ticks = [Math.round(minX), 80, 85, 95, Math.round(maxX)].filter((v, i, a) => i === 0 || i === a.length - 1 || (v > minX + 3 && v < maxX - 3));
    return `<div class="tv-quad-wrap"><svg class="tv-quad-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="参考象限图：实测壁厚留存率与劣化压力">
      <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" rx="10" fill="var(--surface-sunken, rgba(127,127,127,.06))" stroke="var(--line)" stroke-opacity="0.55" />
      <rect x="${padL}" y="${padT}" width="${Math.max(0, x80 - padL).toFixed(1)}" height="${plotH}" rx="10" fill="var(--danger)" fill-opacity="0.10" />
      <rect x="${Math.max(padL, x80).toFixed(1)}" y="${padT}" width="${Math.max(0, x85 - Math.max(padL, x80)).toFixed(1)}" height="${plotH}" fill="var(--warn)" fill-opacity="0.09" />
      <rect x="${Math.max(padL, x85).toFixed(1)}" y="${ySplit.toFixed(1)}" width="${Math.max(0, W - padR - Math.max(padL, x85)).toFixed(1)}" height="${Math.max(0, padT + plotH - ySplit).toFixed(1)}" fill="var(--ok)" fill-opacity="0.07" />
      ${[0, 25, 50, 75, 100].map(v => `<line x1="${padL}" y1="${sy(v).toFixed(1)}" x2="${W - padR}" y2="${sy(v).toFixed(1)}" stroke="var(--line)" stroke-opacity="0.32" stroke-dasharray="${v === 25 ? '6 4' : ''}" /><text x="${padL - 10}" y="${(sy(v) + 4).toFixed(1)}" text-anchor="end" fill="var(--text-dim)" font-size="10.5">${v}</text>`).join('')}
      ${ticks.map(v => `<text x="${sx(v).toFixed(1)}" y="${padT + plotH + 17}" text-anchor="middle" fill="${v === 80 ? 'var(--danger)' : v === 85 ? 'var(--warn)' : 'var(--text-dim)'}" font-size="10">${v}%</text>`).join('')}
      <line x1="${x80.toFixed(1)}" y1="${padT}" x2="${x80.toFixed(1)}" y2="${padT + plotH}" stroke="var(--danger)" stroke-width="1.6" stroke-dasharray="5 4" />
      <line x1="${x85.toFixed(1)}" y1="${padT}" x2="${x85.toFixed(1)}" y2="${padT + plotH}" stroke="var(--warn)" stroke-width="1.4" stroke-dasharray="5 4" />
      <text x="${(x80 + 6).toFixed(1)}" y="${padT + 18}" fill="var(--danger)" font-size="10.5" font-weight="700">参考线 80% 名义壁厚</text>
      <text x="${W - padR - 10}" y="${padT + 18}" text-anchor="end" fill="var(--text-dim)" font-size="10.5">参考视图（待材料库补录正式限值后切回正式裕量）</text>
      <text x="${padL + plotW / 2}" y="${H - 8}" text-anchor="middle" fill="var(--text-hi)" font-size="11.5" font-weight="600">实测壁厚留存率 = 实测壁厚 ÷ 名义壁厚（%，参考口径）</text>
      <text x="16" y="${padT + plotH / 2}" text-anchor="middle" fill="var(--text-hi)" font-size="11" font-weight="600" transform="rotate(-90 16 ${padT + plotH / 2})">硬度 / 缺陷叠加压力指数</text>
      ${clusters.map(c => {
        const cx = c.x.toFixed(1), cy = c.y.toFixed(1), p = c.items[0];
        if (c.items.length > 1) {
          const r = Math.min(22, 11 + Math.round(Math.sqrt(c.items.length) * 2.2));
          return `<g class="tv-q-dot tv-q-cluster" data-tv="profile" data-key="${h(p.code)}" role="button" tabindex="0"><title>${h(`${c.zoneLabel} · 聚合 ${c.items.length} 根（代表管段 ${p.code}，留存 ${p.ratio.toFixed(1)}%）`)}</title><circle cx="${cx}" cy="${cy}" r="${r}" fill="${toneOf(c.zone)}" fill-opacity="0.85" stroke="var(--bg-1)" stroke-width="2.2" /><text x="${cx}" y="${(c.y + 4).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="11" font-weight="800">${c.items.length}</text></g>`;
        }
        return `<g class="tv-q-dot" data-tv="profile" data-key="${h(p.code)}" role="button" tabindex="0"><title>${h(`${p.code} | 实测 ${p.val}mm / 名义 ${p.nominal}mm（${p.ratio.toFixed(1)}%）| ${p.reason}`)}</title><circle cx="${cx}" cy="${cy}" r="7.5" fill="${toneOf(p.zone)}" fill-opacity="0.86" stroke="var(--bg-1)" stroke-width="2" /></g>`;
      }).join('')}
    </svg></div>`;
  }

  function quadrantChart() {
    const allPts = filteredDecisionPoints();
    const pendingPts = filteredPendingConfirmPoints();
    const combinedPts = allPts.concat(pendingPts);
    const counts = allPts.reduce((acc, p) => (acc[p.zone]++, acc), { 'replace-now': 0, 'inspect-priority': 0, watch: 0, safe: 0, 'pending-confirm': pendingPts.length });
    const pending = filteredMargins().unknown;
    const govGroups = pendingGovernanceGroups(pendingPts);
    const canEditMat = typeof getAssistantRole !== 'function' || getAssistantRole() !== 'viewer';
    const govHtml = govGroups.length ? `<div class="tv-gov-strip" aria-label="待完善数据治理看板">
      <div class="tv-gov-head"><strong>待完善确认 · 按规格/缺失根因闭环治理（共 ${govGroups.length} 类 · ${pendingPts.length} 根）</strong><span>补录 1 条规格限值，同规格管段自动回归正式四维象限</span></div>
      <div class="tv-gov-cards">${govGroups.map(g => `<div class="tv-gov-card">
        <div class="tv-gov-top"><span class="tv-gov-badge">${h(drawingSurfaceLabel(g.sys))}</span><strong>${g.count} 根</strong></div>
        <div class="tv-gov-spec">${h(g.spec)} · ${h(g.mat)}</div>
        <div class="tv-gov-reason">${h(g.reason)}</div>
        <div class="tv-gov-actions">
          ${g.matKeyEnc && canEditMat ? button('edit-mat', '补录此规格限值', g.matKeyEnc, 'class="tv-button tv-btn-primary"') : g.hasThickness ? button('jump-mat', '前往材料库核对', g.sys) : ''}
          ${g.sampleCodes[0] ? button('tube', `查看样例 ${g.sampleCodes[0].split('-').slice(-2).join('-')}`, g.sampleCodes[0]) : ''}
        </div>
      </div>`).join('')}</div>
    </div>` : '';
    const pendingHtml = pending.length ? `<details class="tv-detail"><summary>待完善确认逐管明细（含缺限值测厚 ${pending.length} 根）</summary><div class="tv-scroll"><table class="tv-matrix"><thead><tr><th>管段</th><th>实测 / 日期</th><th>待核原因</th></tr></thead><tbody>${pending.slice(0, 25).map(({code,point,info}) => `<tr><td>${button('tube',code,code)}</td><td>${mm(point.val)} mm · ${h(point.dateStr)}${point.datePrecision === '月' ? '（月精度）' : ''}</td><td>${h(info.reason)}</td></tr>`).join('')}</tbody></table></div>${pending.length > 25 ? '<p>仅预览前 25 根；完整清单见「壁厚裕量排序 → 不可判定」或点击图中「待进一步完善确认区」聚合簇。</p>' : ''}</details>` : '';
    if (!combinedPts.length) {
      return `<h4>四维换管决策象限图 · 壁厚裕量 × 多维劣化压力</h4><p class="tv-note">横轴为当前服役期检修实测裕量（mm），纵轴由硬度超界幅度与确认/待核缺陷合成。</p><p class="tv-empty">当前筛选范围暂无测厚、硬度或缺陷实测记录。</p>`;
    }
    const zonePts = state.qZone === 'all' ? combinedPts
      : state.qZone === 'risk' ? allPts.filter(p => p.zone !== 'safe')
      : state.qZone === 'pending-confirm' ? pendingPts
      : allPts.filter(p => p.zone === state.qZone);
    const hasPendingBand = pendingPts.length > 0 && (state.qZone === 'all' || state.qZone === 'pending-confirm');
    const W = 880, H = 400, padL = 64, pendingW = hasPendingBand ? 132 : 0, padR = 30 + pendingW, padT = 34, padB = 46;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const zoomFocus = state.qZoom === 'focus';
    const formalZonePts = zonePts.filter(p => !p.pending);
    const visibleFormal = zoomFocus ? formalZonePts.filter(p => p.margin >= -0.55 && p.margin <= 1.05) : formalZonePts;
    const visiblePending = hasPendingBand ? zonePts.filter(p => p.pending) : [];
    const visiblePts = visibleFormal.concat(visiblePending);
    const hiddenOut = formalZonePts.length - visibleFormal.length;
    const minX = zoomFocus ? -0.5 : Math.min(-0.35, ...visibleFormal.map(p => p.margin - 0.12));
    const maxX = zoomFocus ? 1.0 : Math.max(0.85, ...visibleFormal.map(p => p.margin + 0.18));
    const sx = v => padL + ((v - minX) / Math.max(0.01, maxX - minX)) * plotW;
    const sy = v => padT + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH;
    const pendingBandX = padL + plotW + 10;
    const pendingCenterX = pendingBandX + (pendingW - 10) / 2;
    const x0 = sx(0), xNear = sx(0.20), ySplit = sy(25);
    const toneOf = z => z === 'replace-now' ? 'var(--danger)' : z === 'inspect-priority' ? 'var(--warn)' : z === 'watch' ? 'var(--accent)' : z === 'pending-confirm' ? '#7c6ee6' : 'var(--ok)';
    const xTicks = [minX, 0, 0.2, 0.5, maxX].filter((v, i, arr) => i === 0 || i === arr.length - 1 || (v > minX + 0.08 && v < maxX - 0.08));

    const clusters = clusterQuadrantPoints(visiblePts, sx, sy, pendingCenterX);
    const dense = visiblePts.length > 30;
    const selected = combinedPts.find(p => p.code === state.code);
    const selectedCluster = clusters.find(c => c.id === state.qCluster && c.items.length > 1);
    const placedLabels = [];
    const canPlaceLabel = (cx, cy) => {
      if (placedLabels.length >= 6) return false;
      for (const box of placedLabels) {
        if (Math.abs(box.x - cx) < 92 && Math.abs(box.y - cy) < 22) return false;
      }
      placedLabels.push({ x: cx, y: cy });
      return true;
    };

    const svg = `<svg class="tv-quad-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="四维换管决策象限散点图">
      <defs>
        <pattern id="tvTechGrid" width="28" height="28" patternUnits="userSpaceOnUse">
          <path d="M 28 0 L 0 0 0 28" fill="none" stroke="var(--line)" stroke-opacity="0.22" stroke-width="0.7" />
        </pattern>
        <linearGradient id="tvZoneDanger" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" style="stop-color:var(--danger)" stop-opacity="0.18" />
          <stop offset="100%" style="stop-color:var(--danger)" stop-opacity="0.06" />
        </linearGradient>
        <linearGradient id="tvZoneWarn" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color:var(--warn)" stop-opacity="0.14" />
          <stop offset="100%" style="stop-color:var(--warn)" stop-opacity="0.03" />
        </linearGradient>
        <linearGradient id="tvZoneSafe" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" style="stop-color:var(--ok)" stop-opacity="0.09" />
          <stop offset="100%" style="stop-color:var(--accent)" stop-opacity="0.03" />
        </linearGradient>
        <filter id="tvGlowDanger" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="3.2" result="blur" />
          <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
        <filter id="tvGlowSoft" x="-30%" y="-30%" width="160%" height="160%">
          <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-opacity="0.22" />
        </filter>
      </defs>
      <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" rx="10" fill="url(#tvTechGrid)" stroke="var(--line)" stroke-opacity="0.55" />
      <rect x="${padL}" y="${padT}" width="${Math.max(0, x0 - padL).toFixed(1)}" height="${plotH}" rx="10" fill="url(#tvZoneDanger)" />
      <rect x="${Math.max(padL, x0).toFixed(1)}" y="${padT}" width="${Math.max(0, xNear - Math.max(padL, x0)).toFixed(1)}" height="${plotH}" fill="url(#tvZoneWarn)" />
      <rect x="${Math.max(padL, xNear).toFixed(1)}" y="${padT}" width="${Math.max(0, W - padR - Math.max(padL, xNear)).toFixed(1)}" height="${Math.max(0, ySplit - padT).toFixed(1)}" fill="url(#tvZoneWarn)" />
      <rect x="${Math.max(padL, xNear).toFixed(1)}" y="${ySplit.toFixed(1)}" width="${Math.max(0, W - padR - Math.max(padL, xNear)).toFixed(1)}" height="${Math.max(0, padT + plotH - ySplit).toFixed(1)}" fill="url(#tvZoneSafe)" />
      ${hasPendingBand ? `<rect x="${pendingBandX.toFixed(1)}" y="${padT}" width="${(pendingW - 10).toFixed(1)}" height="${plotH}" rx="10" fill="#7c6ee6" fill-opacity="0.08" stroke="#7c6ee6" stroke-opacity="0.5" stroke-dasharray="5 4" /><text x="${pendingCenterX.toFixed(1)}" y="${padT + 20}" text-anchor="middle" fill="#7c6ee6" font-size="10.5" font-weight="700">待进一步完善确认区</text><text x="${pendingCenterX.toFixed(1)}" y="${padT + 34}" text-anchor="middle" fill="var(--text-dim)" font-size="9.5">缺限值/缺测厚 (${pendingPts.length}根)</text>` : ''}
      <path d="M ${padL} ${padT + 12} V ${padT} H ${padL + 14} M ${W - padR - 14} ${padT} H ${W - padR} V ${padT + 12} M ${padL} ${padT + plotH - 12} V ${padT + plotH} H ${padL + 14} M ${W - padR - 14} ${padT + plotH} H ${W - padR} V ${padT + plotH - 12}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-opacity="0.65" />
      ${[0, 25, 50, 75, 100].map(v => `<line x1="${padL}" y1="${sy(v).toFixed(1)}" x2="${W - padR}" y2="${sy(v).toFixed(1)}" stroke="var(--line)" stroke-opacity="${v === 25 ? '0.6' : '0.32'}" stroke-dasharray="${v === 25 ? '6 4' : ''}" /><text x="${padL - 10}" y="${(sy(v) + 4).toFixed(1)}" text-anchor="end" fill="var(--text-dim)" font-size="10.5" font-weight="600">${v}</text>`).join('')}
      ${xTicks.map(v => `<text x="${sx(v).toFixed(1)}" y="${padT + plotH + 17}" text-anchor="middle" fill="${v === 0 ? 'var(--danger)' : v === 0.2 ? 'var(--warn)' : 'var(--text-dim)'}" font-size="10" font-weight="${v === 0 || v === 0.2 ? '700' : '500'}">${v > 0 ? '+' : ''}${v.toFixed(2)}</text>`).join('')}
      <line x1="${x0.toFixed(1)}" y1="${padT}" x2="${x0.toFixed(1)}" y2="${padT + plotH}" stroke="var(--danger)" stroke-width="2" />
      <line x1="${xNear.toFixed(1)}" y1="${padT}" x2="${xNear.toFixed(1)}" y2="${padT + plotH}" stroke="var(--warn)" stroke-width="1.5" stroke-dasharray="6 4" />
      <rect x="${Math.max(padL + 6, x0 - 94).toFixed(1)}" y="${padT + 8}" width="86" height="20" rx="10" fill="var(--danger)" fill-opacity="0.16" stroke="var(--danger)" stroke-opacity="0.5" />
      <text x="${Math.max(padL + 49, x0 - 51).toFixed(1)}" y="${padT + 21.5}" text-anchor="middle" fill="var(--danger)" font-size="10.5" font-weight="700">必换线 0mm</text>
      <rect x="${(xNear + 6).toFixed(1)}" y="${padT + 8}" width="92" height="20" rx="10" fill="var(--warn)" fill-opacity="0.15" stroke="var(--warn)" stroke-opacity="0.5" />
      <text x="${(xNear + 52).toFixed(1)}" y="${padT + 21.5}" text-anchor="middle" fill="var(--warn)" font-size="10.5" font-weight="700">预警 +0.20mm</text>
      <text x="${W - padR - 12}" y="${padT + 22}" text-anchor="end" fill="var(--warn)" font-size="11" font-weight="700">重点复核 / 割管区（硬度或缺陷叠加）</text>
      <text x="${W - padR - 12}" y="${padT + plotH - 12}" text-anchor="end" fill="var(--ok)" font-size="11" font-weight="700">安全运行区</text>
      <text x="${padL + plotW / 2}" y="${H - 8}" text-anchor="middle" fill="var(--text-hi)" font-size="11.5" font-weight="600">壁厚安全裕量 = 最新实测 − 理论下限（mm）</text>
      <text x="16" y="${padT + plotH / 2}" text-anchor="middle" fill="var(--text-hi)" font-size="11" font-weight="600" transform="rotate(-90 16 ${padT + plotH / 2})">硬度 / 缺陷叠加压力指数</text>
      ${clusters.map((c, idx) => {
        const cx = c.x.toFixed(1), cy = c.y.toFixed(1);
        const isCluster = c.items.length > 1;
        const p = c.items[0];
        const isCrit = c.zone === 'replace-now';
        const isWarn = c.zone === 'inspect-priority';
        if (isCluster) {
          const active = state.qCluster === c.id;
          const r = Math.min(22, 11 + Math.round(Math.sqrt(c.items.length) * 2.4));
          return `<g class="tv-q-dot tv-q-cluster${active ? ' is-active' : ''}${isCrit ? ' is-critical' : ''}" style="--tv-delay:${Math.min(400, idx * 25)}ms" data-tv="qcluster" data-key="${h(c.id)}" role="button" tabindex="0" aria-label="${h(`${c.zoneLabel}聚合簇，共 ${c.items.length} 根管段，点击展开明细`)}">
            <title>${h(`${c.zoneLabel} · 聚合 ${c.items.length} 根密集管段（点击展开列表）`)}</title>
            ${isCrit || active ? `<circle class="tv-q-pulse" cx="${cx}" cy="${cy}" r="${r + 7}" fill="none" stroke="${toneOf(c.zone)}" stroke-width="1.8" />` : ''}
            <circle class="tv-q-core" cx="${cx}" cy="${cy}" r="${r}" fill="${toneOf(c.zone)}" fill-opacity="${active ? '0.96' : '0.86'}" stroke="var(--bg-1)" stroke-width="2.4" filter="${isCrit ? 'url(#tvGlowDanger)' : 'url(#tvGlowSoft)'}" />
            <text x="${cx}" y="${(c.y + 4).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="11" font-weight="800" pointer-events="none">${c.items.length}</text>
          </g>`;
        }
        const active = state.code === p.code;
        const r = dense ? Math.max(5.5, p.radius - 1.5) : (p.radius + 2);
        const shortCode = p.code.split('-').slice(1, 4).join('-');
        const showLabel = (isCrit || isWarn || active) && canPlaceLabel(c.x, c.y - r - 14);
        return `<g class="tv-q-dot${active ? ' is-active' : ''}${isCrit ? ' is-critical' : ''}" style="--tv-delay:${Math.min(400, idx * 35)}ms" data-tv="tube" data-key="${h(p.code)}" role="button" tabindex="0" aria-label="${h(`${p.code}，${p.zoneLabel}，${p.pending ? '裕量待完善' : `裕量 ${p.margin.toFixed(2)}mm`}，压力 ${p.pressure}`)}">
          <title>${h(`${p.code} | ${p.zoneLabel} | ${p.pending ? '裕量待完善' : `裕量 ${p.margin >= 0 ? '+' : ''}${p.margin.toFixed(2)}mm`} | ${p.reasons.join('、')}`)}</title>
          ${isCrit || active ? `<circle class="tv-q-pulse" cx="${cx}" cy="${cy}" r="${r + 7}" fill="none" stroke="${toneOf(p.zone)}" stroke-width="1.6" />` : ''}
          <circle class="tv-q-core" cx="${cx}" cy="${cy}" r="${r}" fill="${toneOf(p.zone)}" fill-opacity="${active ? '0.96' : '0.84'}" stroke="${active ? 'var(--text-hi)' : 'var(--bg-1)'}" stroke-width="${active ? '2.8' : '2'}" filter="${isCrit ? 'url(#tvGlowDanger)' : 'url(#tvGlowSoft)'}" />
          <circle cx="${(c.x - r * 0.28).toFixed(1)}" cy="${(c.y - r * 0.28).toFixed(1)}" r="${Math.max(1.5, r * 0.24).toFixed(1)}" fill="#fff" fill-opacity="0.55" pointer-events="none" />
          ${showLabel ? `<g class="tv-q-tag" pointer-events="none"><rect x="${(c.x - 44).toFixed(1)}" y="${(c.y - r - 23).toFixed(1)}" width="88" height="17" rx="8.5" fill="var(--bg-1)" fill-opacity="0.92" stroke="${toneOf(p.zone)}" stroke-width="1" /><text x="${cx}" y="${(c.y - r - 11.5).toFixed(1)}" text-anchor="middle" fill="var(--text-hi)" font-size="9.5" font-weight="700">${h(shortCode)}</text></g>` : ''}
        </g>`;
      }).join('')}
    </svg>`;

    const clusterCount = clusters.filter(c => c.items.length > 1).length;
    return `<h4>四维换管决策象限图 · 壁厚裕量 × 多维劣化压力</h4>
      <p class="tv-note">横轴为实测壁厚距理论下限裕量（mm），纵轴由硬度超界幅度与确认/待核缺陷合成。测点密集时自动聚合成带数字的簇气泡，点击上方分区卡可单独筛选，避免连成一片。</p>
      <div class="tv-kpi-strip${pendingPts.length ? ' tv-kpi-5' : ''}" role="group" aria-label="决策分区筛选">
        <button type="button" class="tv-kpi-tile tv-tile-danger" data-tv="qzone" data-key="replace-now" aria-pressed="${state.qZone === 'replace-now'}"><span>下次停炉必换区</span><strong>${counts['replace-now']} <small>根</small></strong><em>壁厚 ≤ 0mm 触阈</em></button>
        <button type="button" class="tv-kpi-tile tv-tile-warn" data-tv="qzone" data-key="inspect-priority" aria-pressed="${state.qZone === 'inspect-priority'}"><span>重点复核 / 割管区</span><strong>${counts['inspect-priority']} <small>根</small></strong><em>逼近下限或硬度/缺陷异常</em></button>
        <button type="button" class="tv-kpi-tile tv-tile-accent" data-tv="qzone" data-key="watch" aria-pressed="${state.qZone === 'watch'}"><span>持续跟踪区</span><strong>${counts.watch} <small>根</small></strong><em>裕量偏紧或单维关注</em></button>
        <button type="button" class="tv-kpi-tile tv-tile-ok" data-tv="qzone" data-key="safe" aria-pressed="${state.qZone === 'safe'}"><span>安全运行区</span><strong>${counts.safe} <small>根</small></strong><em>裕量充裕且无叠加异常</em></button>
        ${pendingPts.length ? `<button type="button" class="tv-kpi-tile tv-tile-pending" data-tv="qzone" data-key="pending-confirm" aria-pressed="${state.qZone === 'pending-confirm'}"><span>待进一步完善确认区</span><strong>${pendingPts.length} <small>根</small></strong><em>缺限值或仅硬度/缺陷记录</em></button>` : ''}
      </div>
      <div class="tv-quad-tools">
        <div class="tv-controls" role="group" aria-label="象限快捷过滤">
          ${button('qzone', `全部 ${combinedPts.length}`, 'all', pressed(state.qZone === 'all'))}
          ${button('qzone', `仅看风险/关注 ${allPts.length - counts.safe}`, 'risk', pressed(state.qZone === 'risk'))}
        </div>
        <div class="tv-controls" role="group" aria-label="横轴视野缩放">
          ${button('qzoom', '全范围', 'all', pressed(!zoomFocus))}
          ${button('qzoom', '聚焦预警带 (-0.5~+1.0mm)', 'focus', pressed(zoomFocus))}
        </div>
        <span class="tv-note" style="margin:0 0 0 auto;">当前显示 ${visiblePts.length} 根${clusterCount ? `（含 ${clusterCount} 个密集聚合簇）` : ''}${hiddenOut ? ` · 视野外 ${hiddenOut} 根` : ''}</span>
      </div>
      <div class="tv-quad-wrap">${svg}</div>
      ${selectedCluster ? quadrantClusterDetail(selectedCluster) : selected ? quadrantDetail(selected) : ''}
      ${govHtml}
      ${pendingHtml}`;
  }

  /* 屏间横向风险剖面视图（沿炉左 L -> 炉右 R 找烟气走廊与成片劣化屏） */
  function panelDetailHTML(bucket) {
    const allItems = bucket.items.concat(bucket.pendingItems);
    state.detailPage = Math.min(state.detailPage, Math.max(0, Math.ceil(allItems.length / PAGE) - 1));
    const pageItems = allItems.slice(state.detailPage * PAGE, (state.detailPage + 1) * PAGE);
    return `<section class="tv-detail" tabindex="-1" data-tv-detail>
      <div class="tv-cockpit-bar">
        <div><span class="tv-kicker">单屏解剖明细</span><h4>${h(drawingSurfaceLabel(bucket.sys))} · 第 ${h(bucket.label)}（已检 ${bucket.totalCount} 根 · 必换 ${bucket.replaceCount} · 复核 ${bucket.warnCount}）</h4></div>
        <div class="tv-controls" style="margin:0;">${button('clear', '收起单屏明细')}</div>
      </div>
      <ol start="${state.detailPage * PAGE + 1}">${pageItems.map(p => `<li>
        <strong>${h(p.code)}</strong> · ${p.pending ? '裕量 <strong>待完善</strong>' : `裕量 <strong>${p.margin >= 0 ? '+' : ''}${mm(p.margin)} mm</strong>`} · 压力 ${p.pressure} · ${h(p.reasons.join(' · '))}
        <div class="tv-controls" style="margin:.3rem 0 0;">${button('tube', '展开联动诊断舱', p.code)}${basketButton(p.code)}${button('profile', '完整档案', p.code)}</div>
      </li>`).join('')}</ol>
      ${pager('detail-page', state.detailPage, allItems.length)}
    </section>`;
  }

  function panelProfileChart() {
    const panels = filteredPanelProfile();
    if (!panels.length) {
      return `<h4>屏间横向风险剖面图 · 沿炉左 → 炉右</h4><p class="tv-note">按受热面屏/片/墙位聚合在役管段的壁厚安全裕量分布（最薄极值、四分位区间与中位线）及硬度/缺陷叠加告警。</p><p class="tv-empty">当前筛选范围暂无可按屏聚合的实测记录。</p>`;
    }
    const activeSys = panels[0].sys;
    const allSysChoices = [...new Set(panelProfileData().map(b => b.sys))];
    const formalPanels = panels.filter(b => b.minMargin !== null);
    const minY = formalPanels.length ? Math.min(-0.35, ...formalPanels.map(b => b.minMargin - 0.15)) : -0.4;
    const maxY = formalPanels.length ? Math.max(0.85, ...formalPanels.map(b => b.maxMargin + 0.2)) : 1.0;
    const W = 900, H = 370, padL = 62, padR = 26, padT = 38, padB = 56;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const sy = v => padT + plotH - ((v - minY) / Math.max(0.05, maxY - minY)) * plotH;
    const y0 = sy(0), yNear = sy(0.20);
    const step = plotW / Math.max(1, panels.length);
    const toneOf = z => z === 'replace-now' ? 'var(--danger)' : z === 'inspect-priority' ? 'var(--warn)' : z === 'watch' ? 'var(--accent)' : z === 'pending-confirm' ? '#7c6ee6' : 'var(--ok)';

    // 识别高危屏并给出扩检相邻 ±2 屏建议
    const hotPanels = panels.filter(b => b.replaceCount > 0 || b.warnCount > 0);
    const expandNums = new Set();
    for (const hp of hotPanels) {
      if (hp.num > 0) {
        for (let d = -2; d <= 2; d++) {
          if (d !== 0 && hp.num + d >= 1) expandNums.add(hp.num + d);
        }
      }
    }
    for (const hp of hotPanels) expandNums.delete(hp.num);
    const expandLabels = [...expandNums].sort((a, b) => a - b).slice(0, 8).map(n => `${n}屏`);

    const yTicks = [minY, 0, 0.2, 0.5, maxY].filter((v, i, arr) => i === 0 || i === arr.length - 1 || (v > minY + 0.08 && v < maxY - 0.08));
    const svg = `<svg class="tv-quad-svg tv-panel-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="受热面屏间横向壁厚裕量与风险剖面图">
      <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" rx="10" fill="url(#tvTechGrid)" stroke="var(--line)" stroke-opacity="0.55" />
      <rect x="${padL}" y="${Math.min(padT + plotH, Math.max(padT, y0)).toFixed(1)}" width="${plotW}" height="${Math.max(0, padT + plotH - Math.max(padT, y0)).toFixed(1)}" fill="var(--danger)" fill-opacity="0.11" />
      <rect x="${padL}" y="${Math.min(padT + plotH, Math.max(padT, yNear)).toFixed(1)}" width="${plotW}" height="${Math.max(0, Math.max(padT, y0) - Math.max(padT, yNear)).toFixed(1)}" fill="var(--warn)" fill-opacity="0.09" />
      ${yTicks.map(v => `<line x1="${padL}" y1="${sy(v).toFixed(1)}" x2="${W - padR}" y2="${sy(v).toFixed(1)}" stroke="${v === 0 ? 'var(--danger)' : v === 0.2 ? 'var(--warn)' : 'var(--line)'}" stroke-width="${v === 0 ? '1.8' : '1'}" stroke-opacity="${v === 0 || v === 0.2 ? '0.85' : '0.3'}" stroke-dasharray="${v === 0.2 ? '6 4' : ''}" /><text x="${padL - 8}" y="${(sy(v) + 4).toFixed(1)}" text-anchor="end" fill="${v === 0 ? 'var(--danger)' : v === 0.2 ? 'var(--warn)' : 'var(--text-dim)'}" font-size="10" font-weight="${v === 0 || v === 0.2 ? '700' : '500'}">${v > 0 ? '+' : ''}${v.toFixed(2)}</text>`).join('')}
      <text x="${W - padR - 8}" y="${(y0 - 5).toFixed(1)}" text-anchor="end" fill="var(--danger)" font-size="10" font-weight="700">必换底线 0.00mm</text>
      <text x="${W - padR - 8}" y="${(yNear - 5).toFixed(1)}" text-anchor="end" fill="var(--warn)" font-size="10" font-weight="700">预警线 +0.20mm</text>
      ${panels.map((b, idx) => {
        const cx = padL + step * (idx + 0.5);
        const colW = Math.max(8, Math.min(24, step * 0.56));
        const active = state.panelKey === b.key;
        const color = toneOf(b.tone);
        const showTick = panels.length <= 20 || idx % Math.ceil(panels.length / 16) === 0 || b.replaceCount > 0 || active;
        const alertDots = (b.hbAlert || b.dfAlert) ? `<circle cx="${cx.toFixed(1)}" cy="${(padT + 11).toFixed(1)}" r="4.2" fill="${b.dfAlert ? 'var(--danger)' : 'var(--warn)'}" /><title>硬度/缺陷叠加 ${b.hbAlert + b.dfAlert} 项</title>` : '';
        let glyph = '';
        if (b.minMargin !== null) {
          const yMin = sy(b.minMargin), yMax = sy(b.maxMargin), y25 = sy(b.p25), y75 = sy(b.p75), yMed = sy(b.median);
          const boxTop = Math.min(y25, y75), boxH = Math.max(4, Math.abs(y25 - y75));
          glyph = `<line x1="${cx.toFixed(1)}" y1="${yMax.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yMin.toFixed(1)}" stroke="${color}" stroke-width="2" stroke-opacity="0.75" />
            <rect x="${(cx - colW / 2).toFixed(1)}" y="${boxTop.toFixed(1)}" width="${colW.toFixed(1)}" height="${boxH.toFixed(1)}" rx="4" fill="${color}" fill-opacity="${active ? '0.45' : '0.24'}" stroke="${color}" stroke-width="${active ? '2.2' : '1.4'}" />
            <line x1="${(cx - colW / 2).toFixed(1)}" y1="${yMed.toFixed(1)}" x2="${(cx + colW / 2).toFixed(1)}" y2="${yMed.toFixed(1)}" stroke="${color}" stroke-width="2.2" />
            <circle cx="${cx.toFixed(1)}" cy="${yMin.toFixed(1)}" r="${b.replaceCount > 0 ? '5.5' : '4.2'}" fill="${color}" stroke="var(--bg-1)" stroke-width="1.6" />`;
        } else {
          const cy = padT + plotH * 0.48;
          glyph = `<rect x="${(cx - colW / 2).toFixed(1)}" y="${(cy - 16).toFixed(1)}" width="${colW.toFixed(1)}" height="32" rx="4" fill="#7c6ee6" fill-opacity="0.16" stroke="#7c6ee6" stroke-dasharray="3 2" />
            <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="#7c6ee6" />`;
        }
        return `<g class="tv-panel-col${active ? ' is-active' : ''}" data-tv="panel" data-key="${h(b.key)}" role="button" tabindex="0" aria-label="${h(`${drawingSurfaceLabel(b.sys)} ${b.label}，已检 ${b.totalCount} 根`)}">
          <title>${h(`${drawingSurfaceLabel(b.sys)} · ${b.label} | 已检 ${b.totalCount} 根${b.minMargin !== null ? ` | 最薄裕量 ${b.minMargin >= 0 ? '+' : ''}${b.minMargin.toFixed(2)}mm | 中位 ${b.median >= 0 ? '+' : ''}${b.median.toFixed(2)}mm` : ' | 待补全正式限值'}${b.hbAlert || b.dfAlert ? ` | 硬度/缺陷异常 ${b.hbAlert + b.dfAlert} 项` : ''}`)}</title>
          <rect x="${(cx - step / 2).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" fill="${active ? 'var(--accent)' : 'transparent'}" fill-opacity="${active ? '0.07' : '0'}" />
          ${alertDots}
          ${glyph}
          ${showTick ? `<text x="${cx.toFixed(1)}" y="${padT + plotH + 17}" text-anchor="middle" fill="${active || b.replaceCount > 0 ? 'var(--text-hi)' : 'var(--text-dim)'}" font-size="9.5" font-weight="${active || b.replaceCount > 0 ? '700' : '500'}">${h(b.label)}</text>` : ''}
        </g>`;
      }).join('')}
      <text x="${padL + plotW / 2}" y="${H - 10}" text-anchor="middle" fill="var(--text-hi)" font-size="11" font-weight="600">${h(drawingSurfaceLabel(activeSys))} · 沿炉宽方向屏/墙位横向分布（下端点=该屏最薄裕量，箱体=P25~P75，顶圆点=硬度/缺陷告警）</text>
      <text x="16" y="${padT + plotH / 2}" text-anchor="middle" fill="var(--text-hi)" font-size="11" font-weight="600" transform="rotate(-90 16 ${padT + plotH / 2})">壁厚安全裕量（mm）</text>
    </svg>`;

    const selectedBucket = panels.find(b => b.key === state.panelKey);
    const selectedTube = [...decisionPoints(), ...pendingConfirmPoints()].find(p => p.code === state.code);
    const corridorBanner = hotPanels.length
      ? `<div class="tv-corridor-alert"><strong>烟气走廊 / 高危屏识别：</strong>当前 ${h(drawingSurfaceLabel(activeSys))} 共发现 <strong>${hotPanels.length}</strong> 个风险屏（${h(hotPanels.slice(0, 6).map(b => b.label).join('、'))}${hotPanels.length > 6 ? ' 等' : ''}）${expandLabels.length ? `；建议下次停炉<strong>对称扩检相邻 ±2 屏</strong>（重点覆盖：${h(expandLabels.join('、'))}）` : ''}。</div>`
      : `<div class="tv-corridor-alert is-ok"><strong>横向分布平稳：</strong>当前 ${h(drawingSurfaceLabel(activeSys))} 已检 ${panels.length} 个屏/位均未触及换管预警线。</div>`;

    return `<h4>屏间横向风险剖面图 · ${h(drawingSurfaceLabel(activeSys))}（共 ${panels.length} 个已检屏/位）</h4>
      <p class="tv-note">把离散单管还原回锅炉炉宽空间顺序（L→R），一眼区分「烟气偏流/超温导致的成片减薄走廊」与「局部吹灰/焊口单根异常」。点击任意屏柱展开该屏全部管段。</p>
      ${!state.surface && allSysChoices.length > 1 ? `<div class="tv-controls" role="group" aria-label="快速切换剖面受热面"><span class="tv-note" style="margin:0;">当前自动聚焦主受热面，可切换：</span>${allSysChoices.map(s => button('pick-surface', drawingSurfaceLabel(s), s, pressed(s === activeSys))).join('')}</div>` : ''}
      ${corridorBanner}
      <div class="tv-quad-wrap">${svg}</div>
      ${selectedTube ? quadrantDetail(selectedTube) : selectedBucket ? panelDetailHTML(selectedBucket) : ''}`;
  }

  /* 跨检修周期劣化对比视图（上期 -> 本期哑铃图，抓快减薄隐患管） */
  function outageDeltaChart() {
    const model = filteredOutageDelta();
    const isThick = state.deltaKind !== 'hardness';
    const list = isThick ? model.thicknessRows : model.hardnessRows;
    state.page = Math.min(state.page, Math.max(0, Math.ceil(list.length / PAGE) - 1));
    const rows = list.slice(state.page * PAGE, (state.page + 1) * PAGE);
    const selectedCode = state.code;
    const selectedPt = selectedCode ? ([...decisionPoints(), ...pendingConfirmPoints()].find(p => p.code === selectedCode)) : null;

    let scaleMin = 0, scaleMax = 10;
    if (rows.length) {
      const vals = rows.flatMap(r => isThick ? [r.prev.val, r.curr.val, ...(Number.isFinite(r.threshold) ? [r.threshold] : [])] : [r.prev.val, r.curr.val, ...(r.ref ? [r.ref.low, r.ref.high] : [])]);
      const pad = isThick ? 0.35 : 15;
      scaleMin = Math.min(...vals) - pad;
      scaleMax = Math.max(...vals) + pad;
    }
    const xPct = v => Math.max(2, Math.min(98, 3 + 94 * ((v - scaleMin) / Math.max(0.1, scaleMax - scaleMin))));

    return `<h4>跨检修周期劣化对比（上期 → 本期实测哑铃图）</h4>
      <p class="tv-note">自动筛选当前服役期内有 <strong>≥2 个停炉批次/日期</strong>实测记录的在役管段，直接对比最近两次停炉实测差值（兼容月精度检修批次，不虚构日级斜率），抓出看似有余量但跨期快速减薄/硬化的隐患管。</p>
      <div class="tv-controls" role="group" aria-label="跨期对比指标">
        ${button('delta-kind', `壁厚跨期减薄排行 (${model.thicknessRows.length} 根)`, 'thickness', pressed(isThick))}
        ${button('delta-kind', `硬度跨期变化排行 (${model.hardnessRows.length} 根)`, 'hardness', pressed(!isThick))}
      </div>
      ${!rows.length ? `<p class="tv-empty">当前筛选范围暂无具备 ≥2 期停炉${isThick ? '测厚' : '硬度'}记录的管段（单期新导入数据请查看「换管决策象限」或「屏间风险剖面」）。</p>` : `
      <div class="tv-legend">
        <span><i class="tv-dot" style="background:var(--text-dim);border-radius:50%;"></i>空心圆：上期实测</span>
        <span><i class="tv-dot confirmed"></i>实心圆：本期最新实测</span>
        ${isThick ? '<span><i class="tv-swatch replace"></i>竖红线：该管材料库理论下限</span>' : '<span><i class="tv-swatch normal"></i>浅色带：材质硬度参考区间</span>'}
      </div>
      <div class="tv-ranks tv-dumbbell-list">
        ${rows.map((r, i) => {
          const x1 = xPct(r.prev.val), x2 = xPct(r.curr.val);
          const left = Math.min(x1, x2), width = Math.max(0.8, Math.abs(x2 - x1));
          const worsening = isThick ? r.delta < -0.15 : Math.abs(r.delta) >= 18;
          const critical = isThick ? (r.margin !== null && r.margin <= 0.20) || r.delta <= -0.40 : (r.ref && (r.curr.val > r.ref.high || r.curr.val < r.ref.low));
          const tone = critical ? 'replace' : worsening ? 'replace-soon' : 'normal';
          const deltaStr = isThick
            ? `${r.delta > 0 ? '+' : ''}${mm(r.delta)} mm（${r.prev.val}→${r.curr.val}）`
            : `${r.delta > 0 ? '+' : ''}${Math.round(r.delta)} HB（${Math.round(r.prev.val)}→${Math.round(r.curr.val)}）`;
          const threshMark = isThick && Number.isFinite(r.threshold)
            ? `<i class="tv-db-thresh" style="left:${xPct(r.threshold)}%" title="理论下限 ${mm(r.threshold)}mm"></i>`
            : (!isThick && r.ref ? `<span class="tv-hb-band" style="left:${xPct(r.ref.low)}%;width:${Math.max(2, xPct(r.ref.high) - xPct(r.ref.low))}%"></span>` : '');
          return `<button type="button" class="tv-rank tv-db-row" data-tv="tube" data-key="${h(r.code)}" ${pressed(state.code === r.code)}>
            <span class="tv-code">${state.page * PAGE + i + 1}. ${h(r.code)}<small class="tv-db-period">${h(r.prev.dateStr)} → ${h(r.curr.dateStr)}</small></span>
            <span class="tv-track tv-db-track" aria-hidden="true">
              ${threshMark}
              <i class="tv-db-bar ${tone}" style="left:${left}%;width:${width}%"></i>
              <i class="tv-db-prev" style="left:${x1}%"></i>
              <i class="tv-db-curr ${tone}" style="left:${x2}%"></i>
            </span>
            <span class="tv-value"><strong>${h(deltaStr)}</strong>${isThick && r.margin !== null ? ` · 裕量 ${r.margin >= 0 ? '+' : ''}${mm(r.margin)}mm` : ''}</span>
          </button>`;
        }).join('')}
      </div>`}
      ${pager('page', state.page, list.length)}
      ${selectedPt ? quadrantDetail(selectedPt) : ''}`;
  }
  function report() {
    const scope = unitName()+' · '+surfaceName()+' · '+(
      state.mode === 'quadrant' ? '在役管段壁厚裕量×硬度/缺陷叠加决策象限'
      : state.mode === 'panel-profile' ? '受热面屏间横向壁厚裕量与风险剖面'
      : state.mode === 'outage-delta' ? '在役管段跨检修周期劣化实测对比'
      : state.mode === 'margin' ? '当前服役期最近日精度实测；同日取最小值'
      : state.mode === 'hardness' ? '当前服役期最近硬度实测对照材质参考区间'
      : '全服役历史 · 本地检测与检修文本'
    );
    let payload;
    if (state.mode === 'quadrant') {
      const rows = filteredDecisionPoints().map(p => [p.code, p.zoneLabel, `${p.margin >= 0 ? '+' : ''}${mm(p.margin)}`, String(p.pressure), p.reasons.join('；')]);
      payload = { title: '四维换管决策象限', scope, unit: 'mm / 指数', columns: ['管段', '决策分区', '壁厚裕量(mm)', '劣化压力', '依据'], rows };
    } else if (state.mode === 'panel-profile') {
      const rows = filteredPanelProfile().map(b => [
        drawingSurfaceLabel(b.sys), b.label, String(b.totalCount),
        b.minMargin !== null ? `${b.minMargin >= 0 ? '+' : ''}${mm(b.minMargin)}` : '待完善',
        b.median !== null ? `${b.median >= 0 ? '+' : ''}${mm(b.median)}` : '—',
        String(b.replaceCount), String(b.warnCount), b.worstCode || '—'
      ]);
      payload = { title: '屏间横向风险剖面', scope, unit: 'mm / 根', columns: ['受热面', '屏/墙位', '已检根数', '最薄裕量(mm)', '中位裕量(mm)', '必换数', '复核数', '代表管段'], rows };
    } else if (state.mode === 'outage-delta') {
      const isThick = state.deltaKind !== 'hardness';
      const list = isThick ? filteredOutageDelta().thicknessRows : filteredOutageDelta().hardnessRows;
      const rows = list.map(r => [
        r.code, `${r.prev.dateStr} → ${r.curr.dateStr}`,
        String(r.prev.val), String(r.curr.val),
        isThick ? `${r.delta > 0 ? '+' : ''}${mm(r.delta)}` : `${r.delta > 0 ? '+' : ''}${Math.round(r.delta)}`,
        isThick ? (r.margin !== null ? `${r.margin >= 0 ? '+' : ''}${mm(r.margin)}` : '待完善') : (r.ref ? `${r.ref.low}~${r.ref.high}` : '—')
      ]);
      payload = {
        title: isThick ? '跨检修周期壁厚减薄对比' : '跨检修周期硬度变化对比',
        scope, unit: isThick ? 'mm' : 'HB',
        columns: ['管段', '对比周期', '上期实测', '本期实测', '跨期变化', isThick ? '当前裕量(mm)' : '材质参考区间'],
        rows
      };
    } else if (state.mode === 'margin') {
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
  function jumpToMaterialLibrary(sys) {
    const sysToComp = { SLB: 'ww', RSH: 'rsh', WSH: 'wsh', DGRQ: 'lsh', DPGRQ: 'psh', PSGRQ: 'hsh-p', GGRQ: 'hsh', DZRQ: 'lrh', GZRQ: 'hrh', SMQ: 'eco' };
    if (typeof switchView === 'function') switchView('components');
    else document.querySelector('[data-view="components"]')?.click();
    const tabKey = sysToComp[sys] || '';
    if (tabKey) {
      const tabBtn = document.querySelector(`#view-components [data-comp="${tabKey}"], .comp-tab[data-comp="${tabKey}"]`);
      if (tabBtn) tabBtn.click();
      else if (typeof renderMaterialLibrary === 'function') renderMaterialLibrary(tabKey);
    }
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
  function resetSelection() { state.code=''; state.cell=''; state.qCluster=''; state.panelKey=''; state.detailPage=0; }
  function onClick(event) {
    const b = event.target.closest('[data-tv]');
    if (!b) return;
    const {tv:action,key} = b.dataset;
    const sameTab = (action === 'mode' || action === 'group') && state[action] === key;
    if (sameTab && !state.page && !state.code && !state.cell && !state.qCluster && !state.panelKey) return;
    const returnTo = action === 'clear' ? (state.mode === 'findings' ? ['cell',state.cell] : state.qCluster ? ['qcluster',state.qCluster] : state.panelKey ? ['panel',state.panelKey] : ['tube',state.code]) : [action,key];
    if (action==='report') { report(); return; }
    if (action==='profile' || action==='trend') { openLocal(key,action==='trend'); return; }
    if (action==='edit-mat') { if (typeof openEditMaterialStock === 'function') openEditMaterialStock(key); return; }
    if (action==='jump-mat') { jumpToMaterialLibrary(key); return; }
    if (action==='basket-open') { state.basketOpen = !state.basketOpen; }
    if (action==='basket-toggle') { toggleBasket(key); }
    if (action==='basket-clear') { saveBasket([]); safeToast('已清空停炉候选篮', 'info'); }
    if (action==='basket-csv') { exportBasketCSV(); return; }
    if (action==='basket-report') { pushBasketToReport(); return; }
    if (action==='set-pipe') {
      const [c, pType] = String(key || '').split('|');
      if (c && pType) {
        window.__tubePipeTypes = window.__tubePipeTypes || {};
        window.__tubePipeTypes[normalizedTubeCode(c)] = pType;
        window.__tubePipeTypes[c] = pType;
        if (typeof invalidateTubeDataCache === 'function') invalidateTubeDataCache();
      }
    }
    if (action==='pick-surface') { state.surface = key; state.page = 0; resetSelection(); }
    if (action==='delta-kind') { state.deltaKind = key; state.page = 0; resetSelection(); }
    if (action==='panel') { state.panelKey = state.panelKey === key ? '' : key; state.code = ''; state.detailPage = 0; }
    if (action==='mode' || action==='group') { state[action]=key; state.page=0; resetSelection(); }
    if (action==='qzone') { state.qZone = state.qZone === key && key !== 'all' ? 'all' : key; resetSelection(); }
    if (action==='qzoom') { state.qZoom = key; resetSelection(); }
    if (action==='qcluster') { state.qCluster = key; state.code = ''; state.detailPage = 0; }
    if (action==='page') { state.page=Number(key); resetSelection(); }
    if (action==='tube') { state.code=key; state.qCluster=''; }
    if (action==='cell') { state.cell=key; state.detailPage=0; }
    if (action==='detail-page') state.detailPage=Number(key);
    if (action==='clear') resetSelection();
    const host = state.mode === 'findings' ? byId('tubeFindingsMatrix') : byId('tubeMarginRanking');
    refresh(state.mode === 'findings' && ['cell','detail-page','clear'].includes(action));
    const focus = ['cell','tube','qcluster','panel','detail-page'].includes(action) ? host.querySelector('[data-tv-detail]') :
      [...byId('tubeMarginRanking').querySelectorAll('[data-tv]'), ...byId('tubeFindingsMatrix').querySelectorAll('[data-tv]')]
        .find(el=>el.dataset.tv===returnTo[0] && el.dataset.key===returnTo[1] && !el.disabled) ||
      (action === 'page' ? host.querySelector('.tv-rank') : null) || host.querySelector('button:not(:disabled)');
    focus?.focus();
  }
  let thermalTimer;
  function refresh(matrixOnly = false) {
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
    const primary = state.mode === 'quadrant' ? quadrantChart()
      : state.mode === 'panel-profile' ? panelProfileChart()
      : state.mode === 'outage-delta' ? outageDeltaChart()
      : state.mode === 'margin' ? marginChart()
      : state.mode === 'hardness' ? hardnessChart()
      : '';
    if (!matrixOnly || !showFindings) rank.innerHTML=`<div class="card tube-viz">${header()}${primary}</div>`;
    if (showFindings) matrix.innerHTML=`<div class="card tube-viz">${matrixChart()}</div>`;
    else if (!matrix.hidden && matrix.firstChild) matrix.innerHTML='';
    matrix.hidden=!showFindings;
    clearTimeout(thermalTimer);
    if (state.code && typeof window.BTQuadTimeline?.hydrateThermal === 'function') {
      thermalTimer = setTimeout(() => window.BTQuadTimeline.hydrateThermal(rank), 25);
    }
  }
  window.BTTubeViz={refresh};
  // Also supports direct hash navigation when app-v7.9.js initialized before this script.
  if(document.querySelector('#view-tube-analysis.active')) refresh();
  document.addEventListener('change', e=>{ if(e.target.id==='ai-pipe-type') refresh(); });
})();
