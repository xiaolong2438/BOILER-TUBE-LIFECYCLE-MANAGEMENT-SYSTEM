/* ============================================================================
   大屏形态 v1（wall mode）— 1920×1080 固定画布舞台
   ----------------------------------------------------------------------------
   设计取向：与工作台是两套形态，不是两套配色。
   · 舞台固定 1920×1080 绝对坐标排布，整体 scale 适配屏幕（比例永不变形）；
   · 检查覆盖、受热面风险分布、风险命中排行、检查缺口、台账矩阵、风险信号；
   · 仅统计实际记录；台账覆盖与风险筛查使用不同的分母。
   进入：顶栏「大屏」按钮 / ?mode=wall；退出：舞台按钮 / Esc / ?mode=full。
   ========================================================================== */
(function () {
  'use strict';

  var WALL_MODE_KEY = 'blcms-wall-mode';
  var WALL_THEME_KEY = 'blcms-wall-theme';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var STAGE_W = 1920;
  var STAGE_H = 1080;

  function el(id) { return document.getElementById(id); }

  function isWall() { return document.documentElement.dataset.mode === 'wall'; }

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmt(value, digits) {
    var number = Number(value);
    if (!Number.isFinite(number)) return '—';
    var d = digits === undefined ? 0 : digits;
    return number.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  /* ── 浮层提示 ─────────────────────────────────────────────────────────── */
  function tipNode() {
    var node = el('wsTip');
    if (!node) {
      node = document.createElement('div');
      node.id = 'wsTip';
      document.body.appendChild(node);
    }
    return node;
  }

  function showTip(event, html) {
    var node = tipNode();
    node.innerHTML = html;
    node.style.opacity = '1';
    moveTip(event);
  }

  function moveTip(event) {
    var node = tipNode();
    var w = node.offsetWidth;
    var h = node.offsetHeight;
    var x = event.clientX + 16;
    var y = event.clientY + 16;
    if (x + w > window.innerWidth) x = event.clientX - w - 16;
    if (y + h > window.innerHeight) y = event.clientY - h - 16;
    node.style.left = Math.max(6, x) + 'px';
    node.style.top = Math.max(6, y) + 'px';
  }

  function hideTip() { tipNode().style.opacity = '0'; }

  function bindTip(node, html) {
    node.addEventListener('mousemove', function (event) { showTip(event, typeof html === 'function' ? html() : html); });
    node.addEventListener('mouseleave', hideTip);
  }

  /* ==========================================================================
     ① 数据：真实口径
     ========================================================================== */

  function currentUnit() {
    return typeof dashboardUnit === 'string' ? dashboardUnit : 'all';
  }

  var SURFACE_ROWS = [
    { sys: 'SLB', name: '水冷壁' },
    { sys: 'DPGRQ', name: '全大屏过热器' },
    { sys: 'PSGRQ', name: '后屏过热器' },
    { sys: 'GGRQ', name: '高温过热器' },
    { sys: 'GZRQ', name: '高温再热器' },
    { sys: 'DZRQ', name: '低温再热器' },
    { sys: 'DGRQ', name: '低温过热器' },
    { sys: 'SMQ', name: '省煤器' }
  ];

  function normalizedCode(code) {
    return typeof normalizedTubeCode === 'function'
      ? normalizedTubeCode(code) : String(code || '').trim().toUpperCase();
  }

  function inUnit(code, unit) {
    if (!code) return false;
    if (typeof codeMatchesDashboardUnit === 'function') return codeMatchesDashboardUnit(code, unit);
    return unit === 'all' || code.startsWith(unit + 'G-');
  }

  function percent(hit, base) { return base > 0 ? hit / base * 100 : null; }

  function ratioText(hit, base) {
    var pct = percent(hit, base);
    return fmt(hit) + ' / ' + fmt(base) + (pct === null ? '' : '（' + fmt(pct, 1) + '%）');
  }

  function unitLabel(unit) { return unit === 'all' ? '全厂' : unit + '#机组'; }

  /* 按管位去重。只用当前服役期的真实壁厚与文本证据；未匹配阈值不算正常样本。 */
  function getWallSurfaceRisk(unit) {
    var scope = unit || currentUnit();
    var cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
    var cacheKey = 'wall-real-risk:' + scope;
    if (cache && cache.derived.has(cacheKey)) return cache.derived.get(cacheKey);
    var events = typeof userDB !== 'undefined' && Array.isArray(userDB.events) ? userDB.events : [];
    var byPosition = new Map();
    var bySurface = new Map();
    var codes = new Set();
    var retired = typeof collectRetiredTubeCodes === 'function' ? collectRetiredTubeCodes() : new Set();
    events.forEach(function (event) {
      var code = normalizedCode(event && event.code);
      if (!inUnit(code, scope) || (typeof isRetiredTubeCode === 'function' && isRetiredTubeCode(event.code, retired))) return;
      codes.add(code);
    });
    codes.forEach(function (code) {
      var sys = typeof getCodeSystem === 'function' ? getCodeSystem(code) : '';
      if (!sys) return;
      var key = typeof tubePositionKey === 'function' ? tubePositionKey(code) : code;
      var position = byPosition.get(key);
      if (!position) {
        position = { sys: sys, seen: false, signal: null, replace: false };
        byPosition.set(key, position);
      }
      function consider(level, priority, source, short, text) {
        if (position.signal && position.signal.priority >= priority) return;
        position.signal = { code: code, level: level, priority: priority, source: source, short: short, text: text };
      }
      if (typeof extractThicknessData === 'function' && typeof resolveMaterialTheoryThickness === 'function'
          && typeof assessReplacementWarning === 'function') {
        var points = extractThicknessData(code, { includeSystem: false });
        var latest = points[points.length - 1];
        if (latest && Number.isFinite(latest.val) && latest.val > 0) {
          var pipeType = typeof selectedTubePipeType === 'function' ? selectedTubePipeType(code) : undefined;
          var result = assessReplacementWarning(latest.val, resolveMaterialTheoryThickness(code, pipeType));
          if (result && Number.isFinite(result.margin)) {
            position.seen = true;
            if (result.level === 'replace' || result.level === 'replace-soon') {
              position.replace = true;
              var detail = result.label + ' · 实测 ' + fmt(latest.val, 2) + ' mm';
              consider(result.level === 'replace' ? 'HIGH' : 'MEDIUM', result.level === 'replace' ? 4 : 2,
                '材料库理论厚度判定', detail, detail + ' · 裕量 ' + fmt(result.margin, 2) + ' mm');
            }
          }
        }
      }
      if (typeof classifyInspectionFindings !== 'function' || typeof currentTubeEvents !== 'function') return;
      currentTubeEvents(code).forEach(function (event) {
        if (normalizedCode(event.code) !== code) return;
        var findings = classifyInspectionFindings(event);
        if (!findings.length) return;
        position.seen = true;
        var hits = findings.filter(function (item) { return item.assertion === 'confirmed' || item.assertion === 'uncertain'; });
        if (!hits.length) return;
        var level = typeof classifyWarningLevel === 'function' ? classifyWarningLevel('', '', hits) : 'MEDIUM';
        var short = typeof shortEventResult === 'function' ? shortEventResult(event, hits) : hits[0].keyword;
        var text = [event.date, event.desc, event.inspectionResult, event.result].filter(Boolean).join(' · ');
        consider(level, level === 'HIGH' ? 3 : 1, '本地检查记录', short, text);
      });
    });
    var warnings = [];
    var replaceCount = 0;
    byPosition.forEach(function (position) {
      if (!position.seen) return;
      var row = bySurface.get(position.sys) || { sys: position.sys, screened: 0, hits: 0, high: 0 };
      row.screened += 1;
      if (position.replace) replaceCount += 1;
      if (position.signal) {
        row.hits += 1;
        if (position.signal.level === 'HIGH') row.high += 1;
        warnings.push(position.signal);
      }
      bySurface.set(position.sys, row);
    });
    warnings.sort(function (a, b) { return b.priority - a.priority || a.code.localeCompare(b.code); });
    var result = { bySurface: Array.from(bySurface.values()), warnings: warnings, replaceCount: replaceCount };
    if (cache) cache.derived.set(cacheKey, result);
    return result;
  }

  window.getWallSurfaceRisk = getWallSurfaceRisk;

  /* 检修基线：全厂时两台机组都列 */
  function baselineRows(scope) {
    var rows = [];
    var map = typeof MAINTENANCE_UNIT_BASELINES !== 'undefined' ? MAINTENANCE_UNIT_BASELINES : null;
    if (!map) return rows;
    var units = scope === 'all' ? ['2', '1'] : [scope];
    units.forEach(function (unit) {
      var info = map[unit];
      if (!info) return;
      rows.push({ unit: unit, history: info.historyLabels || [], nextA: info.nextA, cycleStartYear: info.cycleStartYear });
    });
    return rows;
  }

  function parseBaselineDate(text) {
    var match = /(\d{4})\s*年\s*(\d{1,2})\s*月/.exec(String(text || ''));
    if (!match) return null;
    return { year: Number(match[1]), month: Number(match[2]) };
  }

  function monthsBetween(from, to) {
    if (!from || !to) return null;
    return (to.year - from.year) * 12 + (to.month - from.month);
  }

  function nextOverhaul(rows) {
    if (!rows.length) return { text: '—', months: null, unit: null };
    var today = new Date();
    var now = { year: today.getFullYear(), month: today.getMonth() + 1 };
    var best = null;
    rows.forEach(function (row) {
      var target = parseBaselineDate(row.nextA);
      var months = monthsBetween(now, target);
      if (months === null) return;
      if (!best || months < best.months) best = { text: row.nextA, months: months, unit: row.unit, row: row };
    });
    return best || { text: '—', months: null, unit: null };
  }

  /* ==========================================================================
     ② 舞台骨架
     ========================================================================== */
  function panelAt(no, title, en, hint, left, top, width, height, bodyHTML) {
    return '<div class="ws-panel" style="left:' + left + 'px;top:' + top + 'px;width:' + width + 'px;height:' + height + 'px">'
      + '<i class="ws-cn tl"></i><i class="ws-cn tr"></i><i class="ws-cn bl"></i><i class="ws-cn br"></i>'
      + '<div class="ws-ph"><span class="no">' + no + '</span><h3>' + title + '</h3>'
      + (en ? '<span class="en">' + en + '</span>' : '')
      + '<div class="tools">' + (hint ? '<span class="hint">' + hint + '</span>' : '') + '</div></div>'
      + bodyHTML
      + '</div>';
  }

  function stageSkeleton() {
    return '<div class="ws-grid"></div>'
      + '<div class="ws-scan"></div>'
      + headerHTML()
      + '<section class="ws-kpis" id="wsKpis"></section>'
      + panelAt('01', '检查覆盖', 'COVERAGE', '', 24, 220, 440, 412,
        '<div class="ws-coverage" id="wsCoverage"></div><div class="ws-pf" id="wsCoverageFoot"></div>')
      + panelAt('02', '受热面风险分布', 'RISK MAP', '点击受热面 → 同范围检修清单', 480, 220, 940, 412,
        '<div class="ws-heat" id="wsHeat" tabindex="0" aria-label="受热面图，窄屏可横向滚动"></div><div class="ws-pf" id="wsHeatFoot"></div>')
      + panelAt('03', '风险命中排行', 'RANKING', '', 1436, 220, 460, 412,
        '<div id="wsRankList"></div><div class="ws-pf" id="wsRankFoot"></div>')
      + panelAt('04', '检查缺口', 'INSPECTION GAPS', '', 24, 646, 440, 396,
        '<div class="ws-counts" id="wsCounts"></div><div class="ws-tasks" id="wsTasks"></div><div class="ws-pf" id="wsTasksFoot"></div>')
      + panelAt('05', '管段台账矩阵', 'LEDGER MATRIX', '', 480, 646, 940, 396,
        '<div class="ws-mtx-wrap"><table class="ws-mtx" id="wsMtx"></table></div><div class="ws-pf" id="wsMtxFoot"></div>')
      + panelAt('06', '风险信号', 'SIGNALS', '', 1436, 646, 460, 396,
        '<div class="ws-sigs" id="wsSigs"></div><div class="ws-pf" id="wsSigsFoot"></div>')
      + '<footer class="ws-foot"><span style="color:#2ff3e0">◆ 运营观察</span>'
      + '<div class="ws-ticker"><div id="wsTicker"></div></div>'
      + '<span id="wsFootNote"></span></footer>';
  }

  function headerHTML() {
    return '<header class="ws-head">'
      + '<svg class="ws-head-bg" viewBox="0 0 1920 92" preserveAspectRatio="none">'
      + '<defs>'
      + '<linearGradient id="wsHl" x1="0" x2="1"><stop offset="0" stop-color="#2ff3e0" stop-opacity="0"/><stop offset=".5" stop-color="#2ff3e0"/><stop offset="1" stop-color="#2ff3e0" stop-opacity="0"/></linearGradient>'
      + '<linearGradient id="wsHf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b5a8c" stop-opacity=".5"/><stop offset="1" stop-color="#0a2340" stop-opacity="0"/></linearGradient>'
      + '</defs>'
      + '<path d="M0 62 L620 62 L660 86 L1260 86 L1300 62 L1920 62" fill="none" stroke="rgba(58,160,255,.35)" stroke-width="1.5"/>'
      + '<path d="M620 0 L660 86 L1260 86 L1300 0 Z" fill="url(#wsHf)"/>'
      + '<path d="M660 86 L1260 86" stroke="url(#wsHl)" stroke-width="3"/>'
      + '<circle r="3" fill="#2ff3e0"><animateMotion dur="5s" repeatCount="indefinite" path="M0 62 L620 62 L660 86 L1260 86 L1300 62 L1920 62"/></circle>'
      + '<g fill="#2ff3e0" opacity=".7"><rect x="590" y="56" width="20" height="3"/><rect x="560" y="56" width="10" height="3"/>'
      + '<rect x="1310" y="56" width="20" height="3"/><rect x="1350" y="56" width="10" height="3"/></g>'
      + '</svg>'
      + '<div class="ws-head-left">'
      + '<div class="ws-seg" id="wsUnitSeg">'
      + '<button type="button" data-unit="all">全厂</button><button type="button" data-unit="1">1#机组</button><button type="button" data-unit="2">2#机组</button>'
      + '</div>'
      + '<span class="ws-live">仅实际记录</span>'
      + '</div>'
      + '<div class="ws-title"><h1>锅炉炉管全生命周期管理系统</h1>'
      + '<p>BOILER TUBE LIFECYCLE · RISK COMMAND CENTER</p></div>'
      + '<div class="ws-head-right">'
      + '<div class="ws-clock"><div class="t" id="wsClockT">--:--:--</div><div class="d" id="wsClockD">----</div></div>'
      + '<button class="ws-btn ghost" id="wsFull" type="button" title="全屏">全屏</button>'
      + '<button class="ws-btn" id="wsExit" type="button" title="退出大屏（Esc）">退出大屏</button>'
      + '</div>'
      + '</header>';
  }

  function ensureStage() {
    var stage = el('wallStage');
    if (!stage) {
      stage = document.createElement('div');
      stage.id = 'wallStage';
      stage.setAttribute('role', 'region');
      stage.setAttribute('aria-label', '锅炉炉管风险驾驶舱大屏');
      document.body.appendChild(stage);
    }
    if (!stage.dataset.built) {
      stage.innerHTML = stageSkeleton();
      stage.dataset.built = '1';
      bindStageEvents(stage);
    }
    return stage;
  }

  /* 桌面等比缩放；窄屏由 CSS 顺序排版，避免缩小文字。 */
  function fitStage() {
    var stage = el('wallStage');
    if (!stage) return;
    if (window.innerWidth <= 720) {
      stage.style.transform = stage.style.left = stage.style.top = '';
      return;
    }
    var scale = Math.min(window.innerWidth / STAGE_W, window.innerHeight / STAGE_H);
    stage.style.transform = 'scale(' + scale + ')';
    stage.style.left = Math.max(0, (window.innerWidth - STAGE_W * scale) / 2) + 'px';
    stage.style.top = Math.max(0, (window.innerHeight - STAGE_H * scale) / 2) + 'px';
  }

  /* ==========================================================================
     ③ 头部 / KPI / 页脚
     ========================================================================== */
  function renderClock() {
    var now = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    var t = el('wsClockT');
    var d = el('wsClockD');
    if (t) t.textContent = pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
    if (d) d.textContent = now.getFullYear() + '/' + pad(now.getMonth() + 1) + '/' + pad(now.getDate())
      + '  星期' + '日一二三四五六'[now.getDay()];
  }

  function kpiIcon(path, color) {
    return '<svg viewBox="0 0 56 56">'
      + '<g class="ws-spin" style="transform-box:fill-box;transform-origin:center;animation:wsSpin 14s linear infinite">'
      + '<circle cx="28" cy="28" r="26" fill="none" stroke="' + color + '" stroke-opacity=".35" stroke-dasharray="4 6"/></g>'
      + '<path d="M28 6 L47 17 L47 39 L28 50 L9 39 L9 17Z" fill="' + color + '" fill-opacity=".1" stroke="' + color + '" stroke-opacity=".7"/>'
      + '<g transform="translate(16 16)" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + path + '</g>'
      + '</svg>';
  }

  function renderKpis(model) {
    var host = el('wsKpis');
    if (!host) return;
    var c = model.coverage;
    var pct = c ? percent(c.seen, c.total) : null;
    var overhaul = model.overhaul;
    var cards = [
      { label: '管理管位', unit: '处', color: '#2ff3e0', value: c ? c.total : null,
        sub: unitLabel(model.unit) + '检修台账', icon: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 14h8"/>' },
      { label: '实际检查覆盖率', unit: '%', color: '#3aa0ff', value: pct, digits: 1,
        sub: c ? '见记录 / 台账：<b>' + ratioText(c.seen, c.total) + '</b> 处' : '暂无覆盖数据', pct: pct,
        icon: '<path d="m4 12 5 5L20 6"/>' },
      { label: '未见检查记录', unit: '处', color: '#ffb547', value: c ? c.gaps : null,
        sub: c ? '缺记录 / 台账：<b>' + ratioText(c.gaps, c.total) + '</b> 处' : '暂无覆盖数据',
        pct: c ? percent(c.gaps, c.total) : null, icon: '<path d="M12 3 3 20h18Z"/><path d="M12 9v5M12 17v.5"/>' },
      { label: '风险命中管位', unit: '处', color: '#8a7dff', value: model.screened ? model.warnings.length : null,
        sub: model.screened ? '命中 / 可筛查：<b>' + ratioText(model.warnings.length, model.screened) + '</b> 处' : '暂无可筛查管位',
        icon: '<path d="M4 12h4l3-7 4 14 3-7h2"/>' },
      { label: '计划 A 修（基线）', unit: '', color: '#3cf5a0', value: null, text: overhaul.text,
        sub: (overhaul.unit ? unitLabel(overhaul.unit) + ' · ' : '') + '计划节点，不计为已检查',
        icon: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4M16 3v4M4 10h16"/>' }
    ];

    host.innerHTML = cards.map(function (card) {
      var valueHTML = card.text
        ? '<span class="ws-date" style="font-size:26px">' + esc(card.text) + '</span>'
        : card.value === null ? '—' : '<span>' + fmt(card.value, card.digits) + '</span>'
          + (card.unit ? '<small>' + card.unit + '</small>' : '');
      return '<div class="ws-kpi" style="--kc:' + card.color + '">'
        + '<div class="ws-kpi-ic">' + kpiIcon(card.icon, card.color) + '</div>'
        + '<div class="ws-kpi-lb">' + card.label + '</div>'
        + '<div class="ws-kpi-v">' + valueHTML + '</div>'
        + '<div class="ws-kpi-sub">' + card.sub + '</div>'
        + (card.pct != null ? '<div class="ws-kpi-bar"><i data-pct="' + card.pct.toFixed(3) + '"></i></div>' : '')
        + '</div>';
    }).join('');

    requestAnimationFrame(function () {
      host.querySelectorAll('.ws-kpi-bar i').forEach(function (bar) {
        bar.style.width = bar.dataset.pct + '%';
      });
    });
  }

  function renderTicker(model) {
    var host = el('wsTicker');
    var c = model.coverage;
    if (host) host.innerHTML = [
      '<span>◈ ' + unitLabel(model.unit) + ' · 仅实际记录，演示样例不参与统计</span>',
      c ? '<span>◈ 检查覆盖 <b>' + ratioText(c.seen, c.total) + '</b> 处</span>' : '',
      '<span>◈ 换管评估命中 <b>' + fmt(model.replaceCount) + '</b> 处 · 更换登记 <b>' + fmt(model.replaced) + '</b> 条</span>',
      '<span>◈ 风险分布供筛查参考，不是工程寿命评定</span>'
    ].join('');
    var note = el('wsFootNote');
    if (note) note.textContent = unitLabel(model.unit) + ' · ' + new Date().toLocaleDateString('zh-CN');
  }

  function renderCoverage(model) {
    var host = el('wsCoverage');
    if (!host) return;
    var c = model.coverage;
    if (!c || !c.total) {
      host.innerHTML = '<div class="ws-cover-key">当前范围暂无可统计台账管位</div>';
    } else {
      var seen = percent(c.seen, c.total);
      host.innerHTML = '<div class="ws-cover-caption">实际检查覆盖 <strong>' + fmt(seen, 1) + '%</strong></div>'
        + '<div class="ws-cover-track" aria-hidden="true"><i style="width:' + seen + '%"></i></div>'
        + '<div class="ws-cover-key"><span>见实际检查记录</span><b>' + ratioText(c.seen, c.total) + ' 处</b></div>'
        + '<div class="ws-cover-key is-gap"><span>未见检查记录</span><b>' + ratioText(c.gaps, c.total) + ' 处</b></div>';
    }
    host.innerHTML += '<div class="ws-counts ws-cover-activity">'
      + '<div class="ws-count"><div class="l">风险筛查命中（处）</div><div class="v">' + fmt(model.warnings.length) + '</div></div>'
      + '<div class="ws-count"><div class="l">更换登记（条）</div><div class="v">' + fmt(model.replaced) + '</div></div></div>';
    var foot = el('wsCoverageFoot');
    if (foot) foot.textContent = '检查覆盖以检修台账管位为分母；登记不计为检查。';
  }

  /* ==========================================================================
     ⑤ 02 受热面热力分布（Π 型锅炉，viewBox 1000×440）
     ========================================================================== */
  var HEAT_ZONES = [
    { sys: 'DPGRQ', name: '全大屏', x: 88, y: 52, w: 150, h: 178 },
    { sys: 'PSGRQ', name: '屏式过热器', x: 252, y: 58, w: 130, h: 164 },
    { sys: 'GGRQ', name: '高温过热器', x: 420, y: 52, w: 110, h: 130 },
    { sys: 'GZRQ', name: '高温再热器', x: 546, y: 52, w: 106, h: 130 },
    { sys: 'DZRQ', name: '低温再热器', x: 676, y: 58, w: 100, h: 132 },
    { sys: 'DGRQ', name: '低温过热器', x: 786, y: 58, w: 92, h: 132 },
    { sys: 'SMQ', name: '省煤器 · 两级', x: 676, y: 222, w: 202, h: 64 },
    { sys: 'SCR', name: 'SCR 脱硝', x: 676, y: 320, w: 202, h: 64, neutral: true }
  ];

  function riskTone(row) {
    return row.high ? 'high' : row.hits ? 'medium' : 'quiet';
  }

  function surfaceAction(sys, unit) {
    return ' data-wall-sys="' + esc(sys) + '" data-wall-unit="' + esc(unit) + '"';
  }

  function zoneBody(zone, surface, unit) {
    var scored = Boolean(surface && surface.screened);
    var neutral = Boolean(zone.neutral);
    var label = neutral ? '不参与筛查' : scored ? fmt(surface.hits) + ' / ' + fmt(surface.screened) : '无筛查样本';
    var title = zone.name + ' · ' + (neutral ? label : scored
      ? '命中 / 可筛查：' + ratioText(surface.hits, surface.screened) + ' 处'
      : '无可筛查样本') + (neutral ? '' : ' · 查看' + unitLabel(unit) + '检修清单');
    return '<g class="wh-zone ' + (scored ? 'wh-zone-' + riskTone(surface) : 'wh-zone-empty')
      + '" transform="translate(' + zone.x + ',' + zone.y + ')"'
      + (neutral ? '' : surfaceAction(zone.sys, unit) + ' role="button" tabindex="0" aria-label="' + esc(title) + '"')
      + '><title>' + esc(title) + '</title>'
      + '<rect class="wh-box" width="' + zone.w + '" height="' + zone.h + '" rx="7" />'
      + '<text class="wh-name" x="' + zone.w / 2 + '" y="19" text-anchor="middle">' + esc(zone.name) + '</text>'
      + '<text class="wh-score" x="' + zone.w / 2 + '" y="' + (zone.h > 100 ? Math.round(zone.h / 2) + 6 : zone.h - 9)
      + '" text-anchor="middle" font-size="' + (scored ? 19 : 11) + '">' + label + '</text>'
      + (zone.h > 100 ? '<text class="wh-sys" x="' + zone.w / 2 + '" y="' + (zone.h - 12)
        + '" text-anchor="middle">' + esc(zone.sys) + '</text>' : '') + '</g>';
  }

  function jacketBody(surface, unit) {
    return '<path class="wh-sl" d="M 76 44 L 76 342 L 130 382 L 330 382 L 384 342 L 384 44" />'
      + zoneBody({ sys: 'SLB', name: '水冷壁', x: 150, y: 250, w: 160, h: 53 }, surface, unit);
  }

  function heatSkeleton() {
    return '<path class="wh-shell-fill" d="M 60 40 L 400 40 L 400 342 L 350 382 L 110 382 L 60 342 Z" />'
      + '<path class="wh-shell" d="M 60 40 L 400 40 L 400 342 L 350 382 L 110 382 L 60 342 Z" />'
      + '<path class="wh-shell-fill" d="M 400 40 L 660 40 L 660 208 L 400 208 Z" />'
      + '<path class="wh-shell" d="M 400 40 L 660 40 L 660 208 L 400 208" />'
      + '<path class="wh-shell-fill" d="M 660 40 L 940 40 L 940 400 L 660 400 Z" />'
      + '<path class="wh-shell" d="M 660 40 L 940 40 L 940 400 L 660 400 Z" />'
      + '<rect class="wh-structure" x="150" y="6" width="200" height="22" rx="11" />'
      + '<text class="wh-annot" x="250" y="21" text-anchor="middle">锅 筒</text>'
      + '<rect class="wh-structure" x="60" y="32" width="880" height="8" />'
      + '<path class="wh-burner" d="M 100 318 L 360 318" />'
      + '<path class="wh-flow" id="wsFlue" d="M 230 300 L 230 44 L 930 44 L 930 396" />'
      + '<text class="wh-annot" x="230" y="334" text-anchor="middle" opacity="0.5">炉膛 / 燃烧器区</text>'
      + '<text class="wh-annot" x="530" y="196" text-anchor="middle" opacity="0.5">水平烟道</text>'
      + '<text class="wh-annot" x="940" y="22" text-anchor="end" opacity="0.45">数字：命中管位 / 可筛查管位</text>'
      + '<text class="wh-annot" x="60" y="424" letter-spacing="2.2" opacity="0.72">Π 型锅炉 · 受热面示意</text>'
      + '<g class="wh-legend">'
      + '<rect x="430" y="412" width="13" height="13" rx="3" fill="#e66b80" /><text class="wh-annot" x="448" y="423">含高风险</text>'
      + '<rect x="530" y="412" width="13" height="13" rx="3" fill="#d8a34a" /><text class="wh-annot" x="548" y="423">有关注项</text>'
      + '<rect x="640" y="412" width="13" height="13" rx="3" fill="#3983ae" /><text class="wh-annot" x="658" y="423">未命中</text>'
      + '<rect x="734" y="412" width="13" height="13" rx="3" fill="rgba(120,142,160,.12)" stroke="rgba(150,176,196,.55)" stroke-dasharray="4 3" /><text class="wh-annot" x="752" y="423">无样本</text>'
      + '</g>'
      + '<g id="wsZones"></g>';
  }

  function renderHeat(model) {
    var host = el('wsHeat');
    if (!host) return;
    var bySys = Object.create(null);
    model.surfaces.forEach(function (item) { bySys[item.sys] = item; });

    var svg = host.querySelector('svg');
    if (!svg) {
      /* 必须先在 SVG 命名空间里建 <svg> 再写 innerHTML，
         否则 <path>/<text> 会被当成未知 HTML 元素，整张图退化成一行文字 */
      svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 1000 440');
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      svg.setAttribute('role', 'group');
      svg.setAttribute('aria-label', '受热面风险分布，显示命中与可筛查管位');
      svg.innerHTML = heatSkeleton();
      host.appendChild(svg);
      var zonesHost = svg.querySelector('#wsZones');
      zonesHost.innerHTML = HEAT_ZONES.map(function (zone) { return zoneBody(zone, bySys[zone.sys] || null, model.unit); }).join('') + jacketBody(bySys.SLB || null, model.unit);
      zonesHost.dataset.sig = heatSignature(model);
      /* 水冷壁与烟气粒子在重建时会被冲掉，重建后补回 */
      renderHeatParticles(svg);
    } else {
      var zonesHost2 = svg.querySelector('#wsZones');
      var signature = heatSignature(model);
      if (zonesHost2 && zonesHost2.dataset.sig !== signature) {
        zonesHost2.dataset.sig = signature;
        zonesHost2.innerHTML = HEAT_ZONES.map(function (zone) { return zoneBody(zone, bySys[zone.sys] || null, model.unit); }).join('') + jacketBody(bySys.SLB || null, model.unit);
      }
    }

    if (!flueRaf && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      flueRaf = requestAnimationFrame(flueLoop);
    }
    var foot = el('wsHeatFoot');
    if (foot) foot.innerHTML = '<span>' + unitLabel(model.unit) + ' · ' + (model.screened ? '命中 / 可筛查 <b>'
      + ratioText(model.warnings.length, model.screened) + '</b> 处' : '暂无可筛查管位')
      + '</span><span style="margin-left:auto">规则筛查参考，不是寿命评定</span>';
  }

  function heatSignature(model) {
    return model.unit + '|' + model.surfaces.map(function (item) {
      return [item.sys, item.hits, item.screened, item.high].join(':');
    }).join('|');
  }

  var flueParts = [];
  var flueRaf = null;

  function renderHeatParticles(svg) {
    flueParts = [];
    var path = svg.querySelector('#wsFlue');
    var zonesHost = svg.querySelector('#wsZones');
    if (!path || !zonesHost) return;
    var length = 0;
    try { length = path.getTotalLength(); } catch (error) { length = 0; }
    if (!length) return;
    for (var i = 0; i < 5; i += 1) {
      var dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('r', '3');
      dot.setAttribute('class', 'wh-flow-pt');
      svg.insertBefore(dot, zonesHost);
      flueParts.push({ node: dot, t: i / 5, length: length, path: path });
    }
  }

  function flueLoop() {
    if (!isWall()) { flueRaf = null; return; }
    var step = 0.0016;
    flueParts.forEach(function (part) {
      part.t = (part.t + step) % 1;
      try {
        var point = part.path.getPointAtLength(part.t * part.length);
        part.node.setAttribute('cx', point.x.toFixed(1));
        part.node.setAttribute('cy', point.y.toFixed(1));
        part.node.setAttribute('opacity', (Math.sin(part.t * Math.PI) * 0.9).toFixed(2));
      } catch (error) { /* 路径不可用时静默跳过 */ }
    });
    flueRaf = requestAnimationFrame(flueLoop);
  }

  function renderRank(model) {
    var host = el('wsRankList');
    var foot = el('wsRankFoot');
    if (!host) return;
    var ranked = model.surfaces.filter(function (row) { return row.hits > 0; }).sort(function (a, b) {
      return b.hits - a.hits || b.high - a.high || a.sys.localeCompare(b.sys);
    });
    host.innerHTML = ranked.length ? ranked.slice(0, 7).map(function (row, index) {
      return '<button type="button" class="ws-rrow"' + surfaceAction(row.sys, model.unit) + '>'
        + '<span class="no">' + String(index + 1).padStart(2, '0') + '</span><span>' + esc(row.name) + '</span>'
        + '<b class="ws-risk-' + riskTone(row) + '">' + ratioText(row.hits, row.screened) + '</b></button>';
    }).join('') : '<div class="ws-empty">' + (model.screened ? '已有筛查样本，未命中规则' : '当前范围暂无可筛查样本') + '</div>';
    if (foot) foot.textContent = '按命中管位数排序 · 命中 / 可筛查 · 共 ' + fmt(ranked.length) + ' 个受热面命中';
  }

  function renderTasks(model) {
    var counts = el('wsCounts');
    var host = el('wsTasks');
    if (!counts || !host) return;
    counts.innerHTML = '<div class="ws-count' + (model.replaceCount ? ' is-warn' : '') + '">'
      + '<div class="l">换管评估命中（处）</div><div class="v">' + fmt(model.replaceCount) + '</div></div>'
      + '<div class="ws-count"><div class="l">未见检查记录（处）</div><div class="v">'
      + (model.coverage ? fmt(model.coverage.gaps) : '—') + '</div></div>';
    var rows = model.surfaces.filter(function (row) { return row.gaps > 0; }).sort(function (a, b) {
      return b.gaps - a.gaps || a.sys.localeCompare(b.sys);
    });
    host.innerHTML = rows.length ? rows.slice(0, 6).map(function (row) {
      return '<button type="button" class="ws-task"' + surfaceAction(row.sys, model.unit) + '>'
        + '<span>' + esc(row.name) + '</span><b>' + ratioText(row.gaps, row.total) + '</b></button>';
    }).join('') : '<div class="ws-empty">' + (model.coverage && model.coverage.total
      ? '当前范围无缺记录管位' : '当前范围暂无可统计台账管位') + '</div>';
    var foot = el('wsTasksFoot');
    if (foot) foot.textContent = '未见记录 / 台账管位 · 显示缺口数最多的 6 个受热面';
  }

  function renderMatrix(model) {
    var host = el('wsMtx');
    if (!host) return;
    var c = model.coverage;
    var rows = model.surfaces.filter(function (row) { return row.total > 0 || row.screened > 0; });
    var head = '<thead><tr><th scope="col" class="lab">受热面</th><th scope="col">台账管位</th>'
      + '<th scope="col">见检查记录</th><th scope="col">未见记录</th><th scope="col">检查覆盖</th>'
      + '<th scope="col">风险命中 / 可筛查</th></tr></thead>';
    var body = '<tbody>' + rows.map(function (row) {
      return '<tr><td class="lab"><button type="button"' + surfaceAction(row.sys, model.unit) + '>'
        + esc(row.name) + '</button></td><td>' + (c ? fmt(row.total) : '—') + '</td><td>' + (c ? fmt(row.seen) : '—')
        + '</td><td>' + (c ? fmt(row.gaps) : '—') + '</td><td>' + (row.total ? ratioText(row.seen, row.total) : '—')
        + '</td><td class="ws-risk-' + riskTone(row) + '">' + (row.screened ? ratioText(row.hits, row.screened) : '—') + '</td></tr>';
    }).join('') + (rows.length ? '' : '<tr><td colspan="6">当前范围暂无台账或筛查样本</td></tr>') + '</tbody>';
    host.innerHTML = head + body + '<tfoot><tr class="sum"><td class="lab">合计</td><td>' + (c ? fmt(c.total) : '—')
      + '</td><td>' + (c ? fmt(c.seen) : '—') + '</td><td>' + (c ? fmt(c.gaps) : '—')
      + '</td><td>' + (c && c.total ? ratioText(c.seen, c.total) : '—')
      + '</td><td>' + (model.screened ? ratioText(model.warnings.length, model.screened) : '—') + '</td></tr></tfoot>';
    var foot = el('wsMtxFoot');
    if (foot) foot.textContent = '覆盖以台账管位为分母；风险仅以可筛查管位为分母。';
  }

  /* ==========================================================================
     ⑨ 06 风险信号
     ========================================================================== */
  function renderSignals(model) {
    var host = el('wsSigs');
    var foot = el('wsSigsFoot');
    if (!host) return;

    if (!model.warnings.length) {
      host.innerHTML = '<div class="ws-empty">当前范围暂无风险信号<br><span style="font-size:11px">未命中不代表全范围已检查或没有风险</span></div>';
    } else {
      host.innerHTML = model.warnings.slice(0, 6).map(function (item, index) {
        var level = String(item.level || 'INFO').toUpperCase();
        var cls = level === 'HIGH' ? 'high' : level === 'MEDIUM' ? 'medium' : 'info';
        return '<button type="button" class="ws-sig ' + cls + '" data-wall-code="' + esc(item.code) + '" style="animation-delay:' + (index * 0.05).toFixed(2) + 's">'
          + '<span class="bar"></span>'
          + '<span><span class="code">' + esc(item.code) + '</span>'
          + '<span class="txt">' + esc(item.short || item.text || '') + '</span></span>'
          + '</button>';
      }).join('');

      host.querySelectorAll('.ws-sig').forEach(function (row) {
        bindTip(row, function () {
          var item = model.warnings.filter(function (w) { return w.code === row.dataset.wallCode; })[0] || {};
          var levelText = String(item.level || 'INFO').toUpperCase();
          return '<h5>' + esc(item.code || '') + '</h5>'
            + '<div class="r">等级<b style="color:' + (levelText === 'HIGH' ? '#ff5c7a' : levelText === 'MEDIUM' ? '#ffb547' : '#3aa0ff') + '">' + esc(levelText) + '</b></div>'
            + '<div class="r">来源<b>' + esc(item.source || '') + '</b></div>'
            + '<div class="r" style="max-width:300px;text-align:right;color:#8fa6c4">' + esc(item.text || '') + '</div>'
            + '<div class="r" style="color:#55708f">单击打开管段档案</div>';
        });
      });
    }

    if (foot) {
      var high = model.warnings.filter(function (w) { return String(w.level).toUpperCase() === 'HIGH'; }).length;
      var medium = model.warnings.filter(function (w) { return String(w.level).toUpperCase() === 'MEDIUM'; }).length;
      foot.innerHTML = '<span>高 <b style="color:#ff5c7a">' + high + '</b></span>'
        + '<span>中 <b style="color:#ffb547">' + medium + '</b></span>'
        + '<span>共 <b>' + model.warnings.length + '</b> 处 · 显示前 6 处</span>'
        + '<span style="margin-left:auto;color:#55708f">单击查看管段档案</span>';
    }
  }

  /* ==========================================================================
     ⑩ 交互
     ========================================================================== */
  function openSurface(sys, unit) {
    if (!sys || typeof openDashboardMaintenance !== 'function') return;
    setWallMode(false);
    openDashboardMaintenance(sys, unit);
  }

  function openCode(code) {
    if (!code || typeof openTubeProfile !== 'function') return;
    setWallMode(false);
    openTubeProfile(code, { profileOnly: true });
  }

  function bindStageEvents(stage) {
    stage.addEventListener('click', function (event) {
      var target = event.target;
      if (!target.closest) return;
      var surface = target.closest('[data-wall-sys]');
      if (surface) {
        openSurface(surface.dataset.wallSys, surface.dataset.wallUnit);
        return;
      }
      var signal = target.closest('[data-wall-code]');
      if (signal) {
        openCode(signal.dataset.wallCode);
        return;
      }
      var seg = target.closest('#wsUnitSeg button');
      if (seg && seg.dataset.unit) {
        if (typeof setDashboardUnit === 'function') setDashboardUnit(seg.dataset.unit);
        renderAll();
        return;
      }
      if (target.closest('#wsExit')) {
        setWallMode(false);
        return;
      }
      if (target.closest('#wsFull')) {
        if (document.fullscreenElement) document.exitFullscreen();
        else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(function () {});
      }
    });

    // SVG groups do not get native button behavior; HTML buttons already do.
    stage.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      var surface = event.target.closest && event.target.closest('g[data-wall-sys]');
      if (!surface) return;
      event.preventDefault();
      openSurface(surface.dataset.wallSys, surface.dataset.wallUnit);
    });

    stage.addEventListener('mousemove', function (event) {
      var node = tipNode();
      if (node.style.opacity === '1') moveTip(event);
    });
  }

  function syncHeader() {
    var seg = el('wsUnitSeg');
    if (seg) {
      var unit = currentUnit();
      seg.querySelectorAll('button').forEach(function (button) {
        var active = button.dataset.unit === unit;
        button.classList.toggle('on', active);
        button.setAttribute('aria-pressed', String(active));
      });
    }
  }

  /* ==========================================================================
     ⑪ 渲染入口
     ========================================================================== */
  function readModel(unit) {
    var scope = unit || currentUnit();
    var db = typeof userDB !== 'undefined' && userDB ? userDB : {};
    var risk = getWallSurfaceRisk(scope);
    var coverage = typeof getDashboardInspectionCoverage === 'function' ? getDashboardInspectionCoverage(scope) : null;
    var countsBySurface = new Map((coverage ? coverage.bySurface : []).map(function (item) { return [item.sys, item]; }));
    var riskBySurface = new Map(risk.bySurface.map(function (item) { return [item.sys, item]; }));
    var names = new Map(SURFACE_ROWS.map(function (row) { return [row.sys, row.name]; }));
    countsBySurface.forEach(function (row, sys) { if (!names.has(sys)) names.set(sys, row.label || systemLabel(sys)); });
    riskBySurface.forEach(function (_, sys) { if (!names.has(sys)) names.set(sys, systemLabel(sys)); });
    var surfaces = Array.from(names, function (entry) {
      var sys = entry[0];
      var result = riskBySurface.get(sys) || { screened: 0, hits: 0, high: 0 };
      var counts = countsBySurface.get(sys);
      return {
        sys: sys, name: entry[1], hits: result.hits, screened: result.screened, high: result.high,
        total: counts ? counts.total : 0, seen: counts ? counts.seen : 0, gaps: counts ? counts.gaps : 0
      };
    });
    var replaced = (Array.isArray(db.replacements) ? db.replacements : []).filter(function (item) {
      return item && inUnit(normalizedCode(item.newCode || item.oldCode), scope);
    }).length;
    return {
      unit: scope, coverage: coverage, surfaces: surfaces, replaced: replaced,
      warnings: risk.warnings, replaceCount: risk.replaceCount,
      screened: surfaces.reduce(function (sum, row) { return sum + row.screened; }, 0),
      overhaul: nextOverhaul(baselineRows(scope))
    };
  }

  function systemLabel(sys) {
    if (typeof ALL_CODE_SYSTEMS !== 'undefined' && Array.isArray(ALL_CODE_SYSTEMS)) {
      var found = ALL_CODE_SYSTEMS.filter(function (item) { return item.sys === sys; })[0];
      if (found && found.label) return found.label;
    }
    if (typeof CODE_SYSTEMS !== 'undefined' && Array.isArray(CODE_SYSTEMS)) {
      var known = CODE_SYSTEMS.find(function (item) { return item.sys === sys; });
      if (known && known.label) return known.label;
    }
    return sys;
  }

  function renderAll() {
    if (!isWall()) return;
    ensureStage();
    fitStage();
    var model = readModel();
    syncHeader();
    renderClock();
    renderKpis(model);
    renderCoverage(model);
    renderHeat(model);
    renderRank(model);
    renderTasks(model);
    renderMatrix(model);
    renderSignals(model);
    renderTicker(model);
  }

  /* ==========================================================================
     ⑫ 形态切换
     ========================================================================== */
  function setWallMode(on) {
    var root = document.documentElement;
    var goingWall = Boolean(on);
    if (isWall() === goingWall) {
      if (goingWall) renderAll();
      return;
    }
    if (goingWall) {
      var current = root.dataset.theme || 'light';
      if (current !== 'hud') {
        try { localStorage.setItem(WALL_THEME_KEY, current); } catch (error) { /* 存不进就用默认 */ }
        if (typeof window.setTheme === 'function') window.setTheme('hud');
      }
      root.dataset.mode = 'wall';
      try { localStorage.setItem(WALL_MODE_KEY, 'wall'); } catch (error) { /* 忽略 */ }
      hideTip();
      ensureStage();
      fitStage();
      renderAll();
    } else {
      root.dataset.mode = 'full';
      try { localStorage.setItem(WALL_MODE_KEY, 'full'); } catch (error) { /* 忽略 */ }
      hideTip();
      if (flueRaf) { cancelAnimationFrame(flueRaf); flueRaf = null; }
      var remembered = null;
      try { remembered = localStorage.getItem(WALL_THEME_KEY); } catch (error) { remembered = null; }
      if (remembered && typeof window.setTheme === 'function') window.setTheme(remembered);
    }
    syncToggle();
  }

  function syncToggle() {
    var button = el('wall-mode-toggle');
    if (!button) return;
    var on = isWall();
    button.textContent = on ? '退出大屏' : '大屏';
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
    button.title = on ? '退出大屏形态（Esc）' : '切换大屏形态：1920×1080 风险驾驶舱（?mode=wall）';
    button.classList.toggle('is-on', on);
  }

  window.toggleWallMode = function () { setWallMode(!isWall()); };

  /* 测试与调试：指定机组只影响本次读取。 */
  window.__wallModel = readModel;
  window.refreshWallMode = renderAll;

  function boot() {
    syncToggle();

    var params = new URLSearchParams(window.location.search);
    var mode = params.get('mode');
    var remembered = null;
    try { remembered = localStorage.getItem(WALL_MODE_KEY); } catch (error) { remembered = null; }

    if (mode === 'wall' || (mode !== 'full' && remembered === 'wall')) {
      setWallMode(true);
    } else {
      document.documentElement.dataset.mode = 'full';
    }

    window.addEventListener('resize', fitStage);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isWall()) setWallMode(false);
    });
    window.setInterval(function () { if (isWall()) renderClock(); }, 1000);
    /* 数据变动（录入、删除、换管）后再刷新舞台 */
    window.addEventListener('storage', function () { if (isWall()) renderAll(); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
