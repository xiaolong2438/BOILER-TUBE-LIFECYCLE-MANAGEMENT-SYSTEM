/* 人工超温登记 UI。独立挂载 #ot-app；只将服务端确认的数据计入共享统计。 */
(function (window, document) {
  'use strict';
  const BASE = '/api/temperature';
  const DRAFT_KEY = 'bt_overtemperature_ui_draft_v1';
  const PAGE_SIZE = 50;
  const TYPES = { tube_wall: '管壁温度', header_wall: '集箱壁温', steam: '蒸汽温度', flue: '烟气温度', other: '其他测量' };
  const SYSTEMS = { SLB: '水冷壁', DPGRQ: '全大屏过热器', PSGRQ: '后屏过热器', GGRQ: '高温过热器', GZRQ: '高温再热器', DGRQ: '低温过热器', DZRQ: '低温再热器', SMQ: '省煤器' };
  /* 历史系统码别名：后屏过热器由 HPGRQ 统一为 PSGRQ；旧草稿/旧配置读取时归一。 */
  const SYSTEM_ALIASES = { HPGRQ: 'PSGRQ' };
  function canonicalSys(value) {
    const sys = String(value || '').trim().toUpperCase();
    return SYSTEM_ALIASES[sys] || sys;
  }
  function systemLabel(sys) { return SYSTEMS[canonicalSys(sys)] || sys; }
  function normalizeSystemFields(entity) {
    if (!entity || typeof entity !== 'object') return entity;
    if (entity.sys) entity.sys = canonicalSys(entity.sys);
    if (entity.system) entity.system = canonicalSys(entity.system);
    if (Array.isArray(entity.regions)) entity.regions.forEach(region => { if (region && region.sys) region.sys = canonicalSys(region.sys); });
    return entity;
  }
  function normalizeDraft(draft) {
    if (!draft || typeof draft !== 'object') return draft;
    normalizeSystemFields(draft.data);
    normalizeSystemFields(draft.point);
    normalizeSystemFields(draft.original);
    if (draft.data && draft.data.point) normalizeSystemFields(draft.data.point);
    return draft;
  }
  const REGION_KEYS = ['sys', 'comp', 'wall', 'spaces', 'posFrom', 'posTo', 'pos2From', 'pos2To', 'tubeFrom', 'tubeTo', 'dirs', 'parts', 'corners', 'layers', 'nozzles'];
  const NUM_KEYS = ['posFrom', 'posTo', 'pos2From', 'pos2To', 'tubeFrom', 'tubeTo'];
  const ARRAY_KEYS = ['spaces', 'dirs', 'parts', 'corners', 'layers', 'nozzles'];
  const S = { root: null, tab: 'analysis', filters: { unit: '', sys: '', pointId: '', q: '', from: '', to: '' }, tubeCode: '', points: new Map(), configs: new Map(), records: new Map(), options: new Set(), optionCursor: null, optionsLoaded: false, optionTotal: null, summary: null, list: null, page: 0, cursor: '', stack: [], next: null, total: null, busy: false, saving: false, epoch: 0, serverTime: null, syncedAt: null, error: '', notice: '', draft: null, storedDraft: null, storageWarning: '', formErrors: [], conflict: null, preview: null, history: null, historyEpoch: 0, allPointsLoaded: false, import: null, usingSeed: false, serverEmpty: false, syncingSeed: false, pointLedgerScope: 'overtemp' };
  let analysisView = 'overview';
  let timeline = null; // Snapshot backing the currently rendered lanes, detail and report.
  let timelineSelection = null;
  // 只保留当前条件的一份完整摘要，翻页和切换视图不延长有效期。
  const SUMMARY_TTL_MS = 15000;
  let summaryAt = 0;
  let summaryPending = false;
  let summaryScope = null;
  const hiddenTimelinePoints = new Set();
  let refreshFlight = null;
  let summaryFlight = null;
  let optionsFlight = null;
  let optionError = '';
  let importLoad = null;
  const core = () => window.BTOvertemperatureCore;
  const seedApi = () => window.BTOvertemperatureSeed && typeof window.BTOvertemperatureSeed.getSnapshot === 'function' ? window.BTOvertemperatureSeed : null;
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const clone = value => JSON.parse(JSON.stringify(value));
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const unique = values => Array.from(new Set(values));
  const checked = value => value ? ' checked' : '';
  const selected = (a, b) => String(a) === String(b) ? ' selected' : '';
  const blank = value => value === '' || value == null;
  function uid() { return window.crypto && typeof window.crypto.randomUUID === 'function' ? window.crypto.randomUUID() : 'ot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2); }
  function now() { return finite(S.serverTime) && finite(S.syncedAt) ? S.serverTime + (Date.now() - S.syncedAt) : Date.now(); }
  function time(value) { return core() && !blank(value) ? core().formatTime(value) || '时间无效' : '—'; }
  function dateValue(value) { const text = core() && finite(value) ? core().toInputTime(value) : ''; return text ? text.slice(0, 10) : ''; }
  function dateEpoch(value) { const raw = String(value == null ? '' : value).trim(); return raw && core() ? core().parseTime(raw + 'T00:00:00') : null; }
  function formatDuration(value) {
    if (!finite(value) || value < 0) return '—';
    if (value === 0) return '0 分钟';
    const seconds = Math.floor(value / 1000);
    if (seconds < 60) return seconds + ' 秒';
    const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
    return (hours ? hours.toLocaleString('zh-CN') + ' 小时 ' : '') + minutes + ' 分钟';
  }
  function degrees(value) { return finite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ℃' : '—'; }
  function count(value) { return finite(value) ? value.toLocaleString('zh-CN') : '—'; }
  function action(label, name, id, cls) { return '<button type="button" class="btn ' + (cls || 'btn-secondary') + '" data-action="' + name + '"' + (id == null ? '' : ' data-id="' + esc(id) + '"') + '>' + esc(label) + '</button>'; }
  function option(value, label, current) { return '<option value="' + esc(value) + '"' + selected(value, current) + '>' + esc(label) + '</option>'; }
  function badge(text, tone) { return '<span class="ot-badge ot-' + (tone || 'muted') + '">' + esc(text) + '</span>'; }
  function errorText(error) {
    if (Array.isArray(error)) return error.map(errorText).join('；');
    if (error && typeof error === 'object') return error.message || error.error || JSON.stringify(error);
    return String(error || '未知错误');
  }
  function fail(message) { const e = new Error(message); e.status = 0; return e; }
  async function request(path, options, current = () => true) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('..')) throw fail('请求路径必须为温度模块内的相对路径');
    const input = options || {};
    const headers = Object.assign({ Accept: 'application/json' }, input.headers || {});
    let body = input.body;
    if (body != null && typeof body !== 'string') { body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    const controller = typeof window.AbortController === 'function' ? new window.AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), 25000) : null;
    try {
      const response = await window.fetch(BASE + path, Object.assign({}, input, { body, headers, credentials: 'same-origin', cache: 'no-store', signal: input.signal || (controller && controller.signal) || undefined }));
      const raw = await response.text();
      let data;
      try { data = raw ? JSON.parse(raw) : null; } catch (_) { const e = fail('服务端未返回有效 JSON，请检查接口部署或登录状态'); e.status = response.status; throw e; }
      if (!response.ok) {
        const message = response.status === 401 ? '登录已失效，请重新登录后重试；本地草稿仍保留' : response.status === 403 ? '当前账号无操作权限，请联系管理员；本地草稿仍保留' : response.status === 409 ? '远端版本已变化，未覆盖任何数据。请对照远端版本后处理。' : errorText(data && (data.message || data.error || data.errors)) || '请求失败';
        const e = new Error(message + '（HTTP ' + response.status + '）'); e.status = response.status; e.details = data; throw e;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('接口响应不完整，无法确认共享结果；请保留草稿重试');
      if (input.method && !/^(GET|HEAD)$/i.test(input.method)) invalidateReads();
      if (finite(data.serverTime) && current() && (!finite(S.serverTime) || data.serverTime >= S.serverTime)) { S.serverTime = data.serverTime; S.syncedAt = Date.now(); }
      return data;
    } catch (e) {
      if (e.status === undefined) { const network = fail(e.name === 'AbortError' ? '请求超时，共享结果未确认；保留草稿后可用同一请求重试' : '无法连接共享服务，请检查网络后重试；草稿尚未共享'); network.details = { cause: e.message }; throw network; }
      throw e;
    } finally { if (timer != null) window.clearTimeout(timer); }
  }
  function query(values) { const params = new URLSearchParams(); Object.entries(values).forEach(([key, value]) => { if (value !== '' && value != null) params.set(key, String(value)); }); return '?' + params.toString(); }
  function configsFor(id) { return Array.from(S.configs.values()).filter(c => c.pointId === id); }
  function accept(data) {
    (data.points || []).forEach(p => { if (p && p.id) S.points.set(p.id, normalizeSystemFields(p)); });
    (data.configs || []).forEach(c => { if (c && c.id) S.configs.set(c.id, normalizeSystemFields(c)); });
  }
  function knownPoints() { return Array.from(S.points.values()).sort((a, b) => (a.unit + a.name).localeCompare(b.unit + b.name, 'zh-CN')); }
  function pointOptions(current, unit, activeOnly) {
    return option('', '请选择已登记测点', current) + knownPoints().filter(p => (!unit || p.unit === unit) && (!activeOnly || p.active !== false || p.id === current)).map(p => option(p.id, p.unit + '# · ' + p.name + ' · ' + p.tag + (p.active === false ? '（停用）' : ''), current)).join('');
  }
  function matrix() { return core() && Array.isArray(core().MATRIX) ? core().MATRIX : []; }
  function systemOptions(value) { return option('', '全部受热面', value) + unique(matrix().map(r => r.sys)).map(sys => option(sys, systemLabel(sys), value)).join(''); }
  function field(label, html, help) { return '<label class="form-group ot-field"><span>' + esc(label) + '</span>' + html + (help ? '<small>' + esc(help) + '</small>' : '') + '</label>'; }
  function input(name, value, type, attrs) { return '<input name="' + esc(name) + '" type="' + (type || 'text') + '" value="' + esc(value) + '" ' + (attrs || '') + '>'; }
  function textarea(name, value, attrs) { return '<textarea name="' + esc(name) + '" rows="3" ' + (attrs || '') + '>' + esc(value) + '</textarea>'; }
  function currentConfig(point, at) { return core().resolveConfig(configsFor(point.id), point.id, at == null ? now() : at); }
  function pointState(point, summary, configs) {
    const c = core().resolveConfig(configs || configsFor(point.id), point.id, now());
    const labels = [];
    if (point.active === false) labels.push(badge('已停用'));
    if (!c || !c.mappingConfirmed || !c.regions || !c.regions.length || !String(c.mappingBasis || '').trim()) labels.push(badge('待映射', 'warn'));
    if (!c || !finite(c.limitC) || !String(c.limitBasis || '').trim()) labels.push(badge('未配有效限值', 'warn'));
    if (!summary || !finite(summary.recordCount)) labels.push(badge('记录状态未载入'));
    else if (!summary.recordCount) labels.push(badge('无记录', 'muted'));
    else if (summary.durationMs > 0) labels.push(badge('有核定超温区间', 'danger'));
    else labels.push(badge('有记录 · 不代表正常', 'muted'));
    if (summary && summary.openCount) labels.push(badge('有未结束区间', 'warn'));
    return labels.join(' ');
  }
  function readStoredDraft() {
    try { const raw = window.localStorage.getItem(DRAFT_KEY); if (!raw) return; const d = JSON.parse(raw); if (!d || d.version !== 1 || !['point', 'editPoint', 'config', 'record', 'void'].includes(d.type) || !d.data) throw new Error('草稿格式不兼容'); S.storedDraft = normalizeDraft(d); }
    catch (_) { S.storageWarning = '本地草稿不可读取。新输入仍可提交，但请自行保留内容。'; }
  }
  function persist() {
    if (!S.draft) return;
    try { window.localStorage.setItem(DRAFT_KEY, JSON.stringify(S.draft)); S.storedDraft = clone(S.draft); }
    catch (_) { S.storageWarning = '浏览器未允许保存草稿或空间不足；离开前请自行保留输入。'; }
    renderDraftStatus();
  }
  function clearDraft() {
    S.draft = null; S.storedDraft = null;
    try { window.localStorage.removeItem(DRAFT_KEY); } catch (_) { S.storageWarning = '无法清除旧的本地草稿，请勿重复恢复已成功提交的草稿。'; }
    S.formErrors = []; S.conflict = null; S.preview = null;
    renderForm(); renderDraftStatus();
  }
  function renderDraftStatus() {
    const el = S.root && S.root.querySelector('#ot-draft-status');
    if (!el) return;
    el.innerHTML = (S.storageWarning ? '<span class="ot-warning">' + esc(S.storageWarning) + '</span> ' : '') + (S.draft ? '<span>仅本机草稿 · 未计入共享统计</span>' : S.storedDraft ? '<span>有未共享的本机草稿</span> ' + action('恢复草稿', 'restore') + ' ' + action('丢弃草稿', 'discard') : '');
  }
  function init() {
    const root = document && document.getElementById('ot-app');
    if (!root) return false;
    if (S.root === root) return true;
    S.root = root;
    root.innerHTML = '<div class="ot-shell"><header class="ot-header"><div class="ot-title"><h2>超温分析</h2><span>历史台账 · 非实时 DCS 监视</span></div><div class="ot-actions">' + action('刷新共享数据', 'refresh', null, 'btn-primary') + '</div></header><div id="ot-sync" class="ot-sync" role="status" aria-live="polite"></div><div id="ot-draft-status" class="ot-draft-status" role="status"></div><div id="ot-filters"></div><div class="ot-tabbar"><div class="ot-tabs" role="tablist" aria-label="超温子页">' + ['analysis', 'points', 'records'].map((tab, i) => '<button type="button" role="tab" id="ot-tab-' + tab + '" data-action="tab" data-id="' + tab + '" aria-controls="ot-content" aria-selected="' + (tab === S.tab) + '">' + ['累计分析', '测点台账', '温度记录'][i] + '</button>').join('') + '</div><div id="ot-toolbar" class="ot-toolbar"></div></div><div id="ot-composer"></div><div id="ot-content" role="tabpanel" aria-labelledby="ot-tab-analysis"></div><aside id="ot-history" aria-label="操作历史"></aside></div>';
    root.addEventListener('click', onClick); root.addEventListener('input', onInput); root.addEventListener('change', onChange); root.addEventListener('submit', onSubmit);
    root.addEventListener('keydown', event => { if (event.target.getAttribute('role') !== 'tab' || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return; event.preventDefault(); const tabs = ['analysis', 'points', 'records']; let i = tabs.indexOf(S.tab); i = event.key === 'Home' ? 0 : event.key === 'End' ? 2 : (i + (event.key === 'ArrowRight' ? 1 : 2)) % 3; selectTab(tabs[i]); root.querySelector('#ot-tab-' + tabs[i]).focus(); });
    root.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target.closest && event.target.closest('[data-action][role="button"]');
      if (!target) return;
      event.preventDefault();
      target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    readStoredDraft(); renderFilters(); renderToolbar(); renderDraftStatus(); renderSync(); renderContent();
    return true;
  }
  function active() { const view = document.getElementById('view-overtemperature'); return !!view && view.classList.contains('active'); }
  function renderSync() {
    if (!S.root) return;
    const missing = !core();
    const seed = seedApi();
    const loading = S.busy || summaryPending;
    const seedBanner = S.usingSeed && seed && S.serverEmpty && !S.syncingSeed ? action('同步基线到共享库', 'syncIplat') : '';
    S.root.querySelector('#ot-sync').innerHTML = missing ? '<div class="ot-alert" role="alert">核心校验模块未加载。请确认 assistant-core → overtemperature-core → overtemperature 的加载顺序后重载页面。' + action('重新检查', 'refresh') + '</div>' : (S.error ? '<div class="ot-alert" role="alert">' + esc(S.error) + ' ' + action('重试读取', 'refresh') + '<small>读取失败的数据不作为当前共享结果；本机草稿不参与统计。</small></div>' : '') + '<span class="ot-sync-dot' + (loading || S.syncingSeed ? ' ot-loading' : '') + '"></span><span>' + (loading ? (S.busy ? '正在读取共享服务…' : '正在读取共享累计…') : S.syncingSeed ? '正在批量写入共享数据库…' : S.usingSeed ? '预置基线 · ' + esc(seed?.meta?.monthRange || 'iplat_hourly') : S.syncedAt ? '最近服务端响应：' + esc(time(S.serverTime)) : '进入本页后读取共享数据') + '</span>' + seedBanner + (S.notice ? '<p class="ot-notice">' + esc(S.notice) + '</p>' : '');
    S.root.setAttribute('aria-busy', String(S.busy || S.syncingSeed));
  }
  function renderFilters() {
    if (!S.root) return;
    const f = S.filters;
    const scope = [];
    if (!f.from && !f.to) scope.push('全部时间');
    if (f.from) scope.push('自 ' + f.from.replace('T', ' '));
    if (f.to) scope.push('至 ' + f.to.replace('T', ' '));
    if (f.sys) scope.push(systemLabel(f.sys));
    if (f.pointId && S.tab !== 'points') scope.push(S.points.get(f.pointId)?.tag || f.pointId);
    if (f.q.trim()) scope.push('关键词 ' + f.q.trim());
    const units = [['', '全厂'], ['1', '1# 机组'], ['2', '2# 机组']].map(([v, label]) => '<button type="button" class="btn" data-action="unit" data-id="' + v + '" aria-pressed="' + (f.unit === v) + '">' + label + '</button>').join('');
    const selected = pointOptions(f.pointId, f.unit).replace(option('', '请选择已登记测点', f.pointId), '');
    const filtered = f.from || f.to || f.sys || f.q || f.pointId || f.unit || S.tubeCode;
    S.root.querySelector('#ot-filters').innerHTML = '<form id="ot-filter-form" class="ot-filter-form">' +
      '<div class="ot-unit-switch" role="group" aria-label="机组筛选">' + units + '</div>' +
      '<span class="ot-filter-summary">' + esc(scope.join(' · ')) + '</span>' + (filtered ? action('重置', 'reset') : '') +
      '<details class="ot-filter-more"><summary>筛选条件</summary><div class="ot-filter-grid">' +
      field('开始时间（北京时间）', input('from', f.from, 'datetime-local', 'step="1"')) + field('结束时间（北京时间）', input('to', f.to, 'datetime-local', 'step="1"')) +
      field('受热面', '<select name="sys">' + systemOptions(f.sys) + '</select>') + field('测点', '<select name="pointId">' + option('', '全部测点', '') + selected + '</select>') +
      field('搜索名称 / 编号 / 位置', input('q', f.q, 'search', 'maxlength="200" placeholder="输入关键词后查询"')) +
      '<div class="ot-filter-buttons"><button class="btn btn-primary" type="submit">应用筛选</button></div></div>' +
      '<div class="ot-help">时间留空表示不限制。测点单选与时间范围用于累计分析和温度记录。<span id="ot-option-status"></span></div></details>' +
      (S.tubeCode ? '<div class="ot-tube-filter">累计分析附加管段条件：<code>' + esc(S.tubeCode) + '</code> ' + action('取消管段条件', 'clearTube') + '<small>此条件仅用于累计摘要；台账与记录仍按上方筛选。</small></div>' : '') + '</form>';
    renderOptionStatus();
  }
  function renderOptionStatus() {
    const el = S.root && S.root.querySelector('#ot-option-status');
    if (!el) return;
    if (optionError) { el.innerHTML = ' 测点选项读取失败：' + esc(optionError) + ' ' + action('重试加载选项', 'moreOptions'); return; }
    el.innerHTML = S.optionsLoaded ? ' 测点选项已分页加载 ' + S.options.size + (finite(S.optionTotal) ? ' / ' + S.optionTotal : '') + ' 个。' + (S.optionCursor ? action('加载更多测点选项', 'moreOptions') : '') + ' 服务端统计不会因选项分页截断。' : ' 测点选项尚未读取。';
  }
  function renderToolbar() {
    if (!S.root) return;
    S.root.querySelectorAll('[role="tab"]').forEach(el => el.setAttribute('aria-selected', String(el.dataset.id === S.tab)));
    S.root.querySelector('#ot-content').setAttribute('aria-labelledby', 'ot-tab-' + S.tab);
    const seed = seedApi();
    const canOfferSync = seed && !S.usingSeed && finite(S.optionTotal) && S.optionTotal < (seed.meta?.pointCount || 260);
    const syncBtn = canOfferSync ? '<button type="button" class="btn btn-secondary" data-action="syncIplat"' + (S.syncingSeed ? ' disabled' : '') + '>' + (S.syncingSeed ? '同步中…' : '补齐 iplat 完整基线') + '</button>' : '';
    const actions = S.tab === 'points'
      ? syncBtn + action('新增测点 / 批量建点', 'newPoint') + action('导入测点台账', 'importPoints') + action('登记温度', 'newRecord', null, 'btn-primary')
      : syncBtn + action('登记温度', 'newRecord') + action('导入月度报表', 'importReport', null, 'btn-primary');
    const help = { analysis: '', points: '机组与测量类型创建后不可变；区域和限值使用不可变版本。', records: '时点观察不累计；未结束区间不推算时长。' };
    S.root.querySelector('#ot-toolbar').innerHTML = (help[S.tab] ? '<small>' + help[S.tab] + '</small>' : '') + (S.tab === 'analysis' ? '<details class="ot-tools"><summary>数据维护</summary><div class="ot-actions">' + actions + '</div></details>' : '<div class="ot-actions">' + actions + '</div>');
  }
  function filterQuery(f = S.filters) {
    const from = f.from ? core().parseTime(f.from) : null, to = f.to ? core().parseTime(f.to) : null;
    if (f.from && from === null || f.to && to === null) throw fail('筛选时间无效，请输入完整的北京时间');
    if (from != null && to != null && from >= to) throw fail('结束时间必须晚于开始时间');
    return { unit: f.unit, sys: f.sys, pointId: f.pointId, q: f.q.trim(), from, to };
  }
  function seedSystemConfigs(seed, q) {
    if (!q.sys) return null;
    return new Set(seed.configs.filter(c => (c.regions || []).some(r => canonicalSys(r.sys) === canonicalSys(q.sys))).map(c => c.id));
  }
  function selectSeedPoints(seed, q, systemConfigs = seedSystemConfigs(seed, q)) {
    const sysSet = systemConfigs && new Set(seed.configs.filter(c => systemConfigs.has(c.id)).map(c => c.pointId));
    const ids = q.pointId ? new Set(String(q.pointId).split(',').filter(Boolean)) : null;
    const kw = String(q.q || '').trim().toLowerCase();
    return seed.points.filter(p =>
      (!q.unit || p.unit === q.unit) &&
      (!ids || ids.has(p.id)) &&
      (!sysSet || sysSet.has(p.id)) &&
      (!kw || [p.id, p.tag, p.name, p.location, p.panel, p.group].some(v => String(v || '').toLowerCase().includes(kw)))
    );
  }
  function paginateSeed(items, cursor, limit) {
    const size = limit || PAGE_SIZE;
    const startIdx = cursor ? Math.max(0, Number(cursor) || 0) : 0;
    const page = items.slice(startIdx, startIdx + size);
    const nextCursor = startIdx + size < items.length ? String(startIdx + size) : null;
    return { items: page, nextCursor, total: items.length };
  }
  function buildSeedSummary(q, tubeCode) {
    const seed = seedApi().getSnapshot();
    const nowAt = now();
    const systemConfigs = seedSystemConfigs(seed, q);
    const pts = selectSeedPoints(seed, q, systemConfigs);
    const ptIds = new Set(pts.map(p => p.id));
    const cfgs = seed.configs.filter(c => ptIds.has(c.pointId));
    const recs = seed.records.filter(r => ptIds.has(r.pointId) && r.status === 'active' && (!systemConfigs || systemConfigs.has(r.configId)));
    const win = { from: q.from ?? undefined, to: q.to ?? undefined };
    const summary = core().summarize(recs, cfgs, win);
    const byPtMap = new Map(), versionsByPoint = new Map();
    cfgs.forEach(c => { if (!versionsByPoint.has(c.pointId)) versionsByPoint.set(c.pointId, []); versionsByPoint.get(c.pointId).push(c); });
    recs.forEach(r => { if (!byPtMap.has(r.pointId)) byPtMap.set(r.pointId, []); byPtMap.get(r.pointId).push(r); });
    const byPoint = pts.map(p => {
      const versions = versionsByPoint.get(p.id) || [];
      const own = byPtMap.get(p.id) || [];
      return {
        point: clone(p),
        configs: clone(versions),
        summary: core().summarize(own, versions, win),
        lifetime: core().lifetimeSummary(own, versions, p, { now: nowAt })
      };
    });
    const out = { summary, byPoint, durationSemantics: 'union_across_points_not_sum', lifetimeSemantics: 'per_exact_unit_tag_since_commissioning', serverTime: nowAt, fromSeed: true };
    if (tubeCode) {
      out.tubeEvidence = core().summarizeTube(tubeCode, pts, cfgs, recs, { ...win, installedAt: q.installedAt, now: nowAt });
    }
    return out;
  }
  function buildSeedPointsPage(q, cursor) {
    const seed = seedApi().getSnapshot();
    const pts = selectSeedPoints(seed, q);
    const page = paginateSeed(pts, cursor, PAGE_SIZE);
    const ids = new Set(page.items.map(p => p.id));
    return { items: clone(page.items), points: clone(page.items), configs: clone(seed.configs.filter(c => ids.has(c.pointId))), nextCursor: page.nextCursor, total: page.total, serverTime: now(), fromSeed: true };
  }
  function buildSeedRecordsPage(q, cursor) {
    const seed = seedApi().getSnapshot();
    const systemConfigs = seedSystemConfigs(seed, q);
    const pts = selectSeedPoints(seed, q, systemConfigs);
    const ids = new Set(pts.map(p => p.id));
    const recs = seed.records.filter(r =>
      ids.has(r.pointId) && (!systemConfigs || systemConfigs.has(r.configId)) &&
      (q.to == null || r.startAt < q.to) &&
      (q.from == null || (r.kind === 'observation' ? r.startAt >= q.from : r.endAt == null || r.endAt > q.from))
    ).sort((a, b) => b.startAt - a.startAt || (a.id < b.id ? -1 : 1));
    const page = paginateSeed(recs, cursor, PAGE_SIZE);
    const pagePtIds = new Set(page.items.map(r => r.pointId));
    return { items: clone(page.items), points: clone(pts.filter(p => pagePtIds.has(p.id))), configs: clone(seed.configs.filter(c => pagePtIds.has(c.pointId))), nextCursor: page.nextCursor, total: page.total, serverTime: now(), fromSeed: true };
  }
  function queryTubeEvidenceFromSeed(code, installedAt) {
    const seed = seedApi();
    if (!seed || !core()) return null;
    const snap = seed.getSnapshot();
    const nowAt = now();
    const tubeEvidence = core().summarizeTube(code, snap.points, snap.configs, snap.records, { installedAt: installedAt ?? undefined, now: nowAt });
    return { serverTime: nowAt, tubeEvidence, fromSeed: true };
  }
  function hydrateOptionsFromSeed() {
    const seed = seedApi();
    if (!seed) return;
    const snap = seed.getSnapshot();
    S.options.clear();
    snap.points.forEach(p => { S.points.set(p.id, clone(p)); S.options.add(p.id); });
    snap.configs.forEach(c => S.configs.set(c.id, clone(c)));
    S.optionCursor = null; S.optionTotal = snap.points.length; S.optionsLoaded = true;
  }
  async function syncIplatToServer() {
    if (S.syncingSeed) return;
    S.syncingSeed = true; S.error = ''; S.notice = ''; renderSync(); renderToolbar();
    try {
      const res = await request('/sync-iplat', { method: 'POST', body: { requestId: 'sync-iplat-' + uid() } });
      S.allPointsLoaded = false;
      S.notice = '已同步 iplat_hourly 超温基线至共享库：新增测点 ' + count(res.createdPoints) + ' 个、映射配置 ' + count((res.createdConfigs || 0) + (res.upgradedMappings || 0)) + ' 项、新增超温事件 ' + count(res.createdRecords) + ' 条（跳过已有 ' + count(res.skippedRecords) + ' 条）。';
      resetPage();
      window.dispatchEvent?.(new window.CustomEvent('bt-temperature-changed'));
      await refresh({ force: true, invalidateOptions: true });
    } catch (e) {
      S.error = '同步共享数据库未完成：' + e.message;
    } finally {
      S.syncingSeed = false; renderSync(); renderToolbar();
    }
  }
  function invalidateOptions() {
    optionsFlight = null;
    optionError = '';
    S.options.clear(); S.optionsLoaded = S.allPointsLoaded = false;
    S.optionTotal = S.optionCursor = null;
  }
  function loadOptions(more = false) {
    if (optionsFlight) return optionsFlight;
    const cursor = more ? S.optionCursor : '';
    const current = () => optionsFlight === flight;
    const flight = request('/points' + query({ limit: PAGE_SIZE, cursor }), null, current).then(data => {
      if (!current()) return;
      if (!Array.isArray(data.items)) throw fail('测点接口缺少 items，无法加载选项');
      accept({ configs: data.configs });
      if (!more) S.options.clear();
      data.items.forEach(p => {
        const known = S.points.get(p.id);
        if (!known || known.revision < p.revision) S.points.set(p.id, p);
        S.options.add(p.id);
      });
      S.optionCursor = data.nextCursor || null; S.optionTotal = data.total; S.optionsLoaded = true;
      optionError = '';
      // 后到的选项只更新下拉框，不覆盖用户尚未提交的筛选和登记内容。
      const filter = S.root.querySelector('#ot-filter-form select[name="pointId"]');
      if (filter) {
        const id = filter.value ?? S.filters.pointId;
        filter.innerHTML = pointOptions(id, S.filters.unit).replace(option('', '请选择已登记测点', id), option('', '全部测点', id));
      }
      if (S.draft?.type === 'record') {
        const select = S.root.querySelector('#ot-entry-form select[name="pointId"]');
        if (select) select.innerHTML = pointOptions(S.draft.data.pointId, '', !S.draft.original);
        renderRecordContext();
      }
      if (seedApi()) renderToolbar();
    }).catch(e => {
      if (current()) optionError = e.message;
    }).finally(() => {
      if (current()) { optionsFlight = null; renderOptionStatus(); }
    });
    optionsFlight = flight;
    return flight;
  }
  function invalidateReads() {
    ++S.epoch;
    refreshFlight = summaryFlight = null;
    S.summary = null;
    summaryPending = S.busy = false;
  }
  function refresh(options = {}) {
    if (options.force) {
      invalidateReads();
      if (S.usingSeed || options.invalidateOptions || !optionsFlight || S.optionsLoaded) invalidateOptions();
    }
    if (!init() || !active()) return Promise.resolve();
    if (!core()) { renderSync(); return Promise.resolve(); }
    const snapshot = { filters: Object.assign({}, S.filters), tubeCode: S.tubeCode, tab: S.tab, cursor: S.cursor };
    const key = JSON.stringify(snapshot);
    if (refreshFlight?.key === key) return refreshFlight.promise;
    const flight = { key, epoch: ++S.epoch };
    refreshFlight = flight;
    flight.promise = Promise.resolve().then(() => performRefresh(snapshot, flight.epoch, options.reuse)).finally(() => {
      if (refreshFlight === flight) refreshFlight = null;
    });
    return flight.promise;
  }
  function canFallbackToSeed(err) {
    if (!seedApi()) return false;
    if (!err) return true;
    return err.status === 0 || err.status === 404 || /未返回有效 JSON|无法连接共享服务/.test(String(err.message || ''));
  }
  async function readSummary(scope, current) {
    if (S.usingSeed) {
      // 重新探测共享库时，预置测点和数量均不能视为共享数据。
      invalidateOptions(); S.points.clear(); S.configs.clear(); S.records.clear();
      S.usingSeed = S.serverEmpty = false;
    }
    const options = S.optionsLoaded ? null : loadOptions();
    let data, serverEmpty = false;
    try {
      data = await request('/summary' + query(scope), null, current);
    } catch (e) {
      if (!canFallbackToSeed(e)) throw e;
    }
    if (!current()) return;
    if (data) {
      if (!data.summary || !Array.isArray(data.byPoint)) throw fail('统计接口缺少 summary / byPoint，未显示未确认的数据');
      if (seedApi() && !data.byPoint.length) {
        // 只有空结果需要等待全库测点数量，筛选无匹配不能冒充空库。
        await options;
        if (!current()) return;
        serverEmpty = S.optionsLoaded && S.optionTotal === 0;
      }
    }
    if (!data || serverEmpty) data = buildSeedSummary(scope, scope.tubeCode);
    // 保留管段过滤前的完整匹配集，记录关键词查询不受管段和选项分页影响。
    if (scope.q) data.matchingIds = data.byPoint.map(row => row.point.id).filter(id => !scope.pointId || id === scope.pointId);
    if (scope.tubeCode) {
      const evidence = data.tubeEvidence;
      if (!evidence?.summary || !Array.isArray(evidence.points) || evidence.errors?.length) throw fail(evidence?.errors?.join('；') || '管段摘要未返回，不能使用全厂统计替代');
      data.summary = evidence.summary; data.byPoint = evidence.points;
    }
    if (data.fromSeed) data.serverEmpty = serverEmpty;
    return data;
  }
  function loadSummary(scope) {
    const key = JSON.stringify(scope);
    if (summaryFlight?.key === key) return summaryFlight.promise;
    const flight = { key };
    summaryFlight = flight;
    const current = () => summaryFlight === flight;
    flight.promise = readSummary(scope, current).finally(() => { if (current()) summaryFlight = null; });
    return flight.promise;
  }
  function loadPage(tab, cursor, q, current) {
    if (tab === 'points') {
      const params = { unit: q.unit, sys: q.sys, q: q.q, cursor, limit: PAGE_SIZE };
      return S.usingSeed ? buildSeedPointsPage(params, cursor) : request('/points' + query(params), null, current);
    }
    if (S.usingSeed) return buildSeedRecordsPage(q, cursor);
    let pointId = q.pointId;
    if (q.q) {
      const ids = S.summary.matchingIds;
      if (ids.length > 100) throw fail('关键词匹配超过 100 个测点，请缩小搜索或选择单个测点后查看记录');
      if (!ids.length) return { items: [], total: 0, nextCursor: null };
      pointId = ids.join(',');
    }
    return request('/records' + query({ unit: q.unit, sys: q.sys, pointId, from: q.from, to: q.to, cursor, limit: PAGE_SIZE, includeVoid: 'true' }), null, current);
  }
  async function performRefresh(snapshot, epoch, reuse) {
    const current = () => epoch === S.epoch;
    if (!current()) return;
    const { tab, cursor, tubeCode } = snapshot;
    const hasPage = tab !== 'analysis';
    S.error = ''; S.list = S.next = S.total = null;
    let q;
    try { q = filterQuery(snapshot.filters); }
    catch (e) {
      invalidateReads(); S.error = e.message;
      renderSync(); renderContent(); return;
    }
    const scope = { ...q, tubeCode };
    const changed = JSON.stringify(scope) !== JSON.stringify(summaryScope);
    const age = Date.now() - summaryAt;
    if (changed || age < 0 || age >= SUMMARY_TTL_MS || (S.usingSeed && !reuse)) S.summary = null;
    if (changed) { hiddenTimelinePoints.clear(); queryPanel = ''; }
    summaryPending = !S.summary;
    S.busy = hasPage || summaryPending;
    // 记录关键词依赖全量匹配 ID，其他列表可直接按筛选条件分页。
    const dependsOnSummary = tab === 'records' && !!q.q;
    let summaryError = '', pageError = '';
    function paint(content) {
      S.error = [summaryError, pageError].filter(Boolean).join('；');
      renderSync();
      if (content) renderContent();
    }
    function showPage(list) {
      if (!Array.isArray(list.items)) throw fail(tab === 'points' ? '测点列表响应不完整' : '记录列表响应不完整');
      accept(list);
      const entries = tab === 'points' ? S.points : S.records;
      list.items.forEach(item => entries.set(item.id, item));
      S.list = list; S.next = list.nextCursor || null; S.total = list.total;
      pageError = '';
    }
    async function refreshPage() {
      const seed = S.usingSeed;
      const valid = () => current() && seed === S.usingSeed;
      try {
        const list = await loadPage(tab, cursor, q, valid);
        if (!valid()) return;
        showPage(list);
      } catch (e) {
        if (!valid()) return;
        pageError = '列表读取失败：' + e.message;
      }
      S.busy = false;
      paint(true);
    }
    async function refreshSummary() {
      try {
        const data = await loadSummary(scope);
        if (!current()) return;
        if (data.fromSeed) {
          // 远端分页可能先返回或仍在途。切换来源时整页替换，禁止混用。
          invalidateOptions(); S.points.clear(); S.configs.clear(); S.records.clear();
          S.usingSeed = true; S.serverEmpty = data.serverEmpty;
          hydrateOptionsFromSeed();
        }
        data.byPoint.forEach(row => {
          if (row.point && !(S.points.get(row.point.id)?.revision > row.point.revision)) S.points.set(row.point.id, row.point);
          (row.configs || []).forEach(c => S.configs.set(c.id, c));
        });
        summaryScope = scope; S.summary = data; summaryAt = Date.now();
      } catch (e) {
        if (!current()) return;
        summaryError = '累计读取失败：' + e.message;
      }
      summaryPending = false;
      if (!hasPage || (dependsOnSummary && !S.summary)) S.busy = false;
      if (!reuse || changed || S.usingSeed) renderFilters();
      renderToolbar();
      if (S.draft?.type === 'record') renderRecordContext();
      if (hasPage && S.summary && (dependsOnSummary || S.usingSeed)) return refreshPage();
      paint(!hasPage || dependsOnSummary || (tab === 'points' && S.list && S.summary));
    }
    if (!hasPage && S.summary) { paint(true); return; }
    paint(true);
    const summaryTask = summaryPending ? refreshSummary() : null;
    const pageTask = hasPage && (!dependsOnSummary || !summaryTask) ? refreshPage() : null;
    // 两个请求已并行发出。摘要回退预置库时已重建列表，无需等待被替换的远端分页。
    if (summaryTask) await summaryTask;
    if (pageTask && current() && !(summaryTask && S.usingSeed)) await pageTask;
  }
  function resetPage() { S.cursor = ''; S.page = 0; S.stack = []; S.next = null; S.list = null; }
  function selectTab(tab) { if (!['analysis', 'points', 'records'].includes(tab) || tab === S.tab) return; if (S.import) { S.import = null; renderForm(); } S.tab = tab; queryPanel = ''; resetPage(); renderToolbar(); renderContent(); refresh({ reuse: true }); }
  function summaryRow(id) { return S.summary && S.summary.byPoint.find(row => row.point && row.point.id === id); }
  function empty(message, label, name) { return '<div class="ot-empty"><strong>' + esc(message) + '</strong><p>这里只展示真实登记的数据，不生成示例测点、限值或映射。</p>' + (label ? action(label, name, null, 'btn-primary') : '') + '</div>'; }
  function pager(total, next) { return '<div class="ot-pager"><span>第 ' + (S.page + 1) + ' 页' + (finite(total) ? ' · 共 ' + count(total) + ' 条' : '') + ' · 每页 ' + PAGE_SIZE + ' 条</span><div><button type="button" class="btn" data-action="prev"' + (S.page === 0 || S.busy ? ' disabled' : '') + '>上一页</button><button type="button" class="btn" data-action="next"' + (!next || S.busy ? ' disabled' : '') + '>下一页</button></div></div>'; }
  function table(headers, rows) { return '<div class="table-wrap ot-table-wrap"><table class="ot-table"><thead><tr>' + headers.map(h => '<th scope="col">' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>'; }
  function pointCell(p) { return '<strong>' + esc(p.name) + '</strong><small>' + esc(p.unit) + '# · ' + esc(p.tag) + '</small>'; }
  function pointButtons(p) { return '<div class="ot-row-actions">' + action('登记', 'pointRecord', p.id) + action('配置区域/限值', 'config', p.id) + action('编辑', 'editPoint', p.id) + action('历史', 'historyPoint', p.id) + '</div>'; }
  const BEIJING_OFFSET_MS = 480 * 60000;
  function pad2(value) { return String(value).padStart(2, '0'); }
  function beijingDate(ms) { return new Date(ms + BEIJING_OFFSET_MS); }
  function monthKeyOf(ms) { const d = beijingDate(ms); return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1); }
  function monthStartOf(key) { const parts = key.split('-').map(Number); return Date.UTC(parts[0], parts[1] - 1, 1) - BEIJING_OFFSET_MS; }
  function nextMonthKey(key) { const parts = key.split('-').map(Number); const d = new Date(Date.UTC(parts[0], parts[1], 1)); return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1); }
  function yearKeyOf(ms) { return monthKeyOf(ms).slice(0, 4); }
  function yearStartOf(key) { return Date.UTC(Number(key), 0, 1) - BEIJING_OFFSET_MS; }
  function nextYearKey(key) { return String(Number(key) + 1); }
  function compactDuration(ms) {
    if (!finite(ms) || ms <= 0) return '0';
    const minutes = ms / 60000;
    if (minutes < 1) return Math.round(ms / 1000) + '秒';
    if (minutes < 60) return (minutes < 10 ? minutes.toFixed(1).replace(/\.0$/, '') : String(Math.round(minutes))) + '分';
    return (minutes / 60).toFixed(1).replace(/\.0$/, '') + '时';
  }
  function clockDuration(ms) {
    if (!finite(ms) || ms <= 0) return '0';
    const total = Math.round(ms / 1000), hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), seconds = total % 60;
    return (hours ? hours + ':' + pad2(minutes) : String(minutes)) + ':' + pad2(seconds);
  }
  function preciseDuration(ms) {
    const seconds = Math.round(ms / 1000);
    return Math.floor(seconds / 3600) + ':' + pad2(Math.floor(seconds / 60) % 60) + ':' + pad2(seconds % 60);
  }
  const POINT_COLORS = ['#33d6ff', '#4ade80', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c', '#22d3ee', '#f87171'];
  function heatmapBuckets(intervals) {
    const cells = Array.from({ length: 7 }, () => Array(24).fill(0));
    (intervals || []).forEach(interval => {
      if (!finite(interval.startAt) || !finite(interval.endAt) || interval.endAt <= interval.startAt) return;
      let cursor = interval.startAt, guard = 0;
      while (cursor < interval.endAt && guard < 10000) {
        const hourStart = Math.floor((cursor + BEIJING_OFFSET_MS) / 3600000) * 3600000 - BEIJING_OFFSET_MS;
        const next = Math.min(interval.endAt, hourStart + 3600000);
        const d = new Date(hourStart + BEIJING_OFFSET_MS);
        cells[(d.getUTCDay() + 6) % 7][d.getUTCHours()] += next - cursor;
        cursor = next; guard += 1;
      }
    });
    return cells;
  }
  function renderPointTrend(matrix, keys, yearly) {
    const title = yearly ? '年度 × 测点累计趋势' : '月份 × 测点累计趋势';
    if (!keys.length || !matrix.items.length) return '<figure class="ot-chart"><figcaption>' + title + '</figcaption><p class="ot-viz-empty">当前筛选窗口没有已核定的超温区间。</p></figure>';
    const points = matrix.items.slice(0, 8);
    const colorOf = item => POINT_COLORS[points.indexOf(item)];
    const period = yearly ? 'year' : 'month', drill = yearly ? 'focusYearPoint' : 'focusMonthPoint';
    const width = 820, height = 250, left = 58, right = 16, top = 24, bottom = 44;
    const plotW = width - left - right, plotH = height - top - bottom;
    const max = Math.max(1, ...points.reduce((all, item) => all.concat(item.cells.map(cell => cell.ms)), []));
    const step = plotW / keys.length;
    const groupW = Math.min(100, step * 0.78), barW = Math.max(3, groupW / points.length - 2);
    let svg = '<svg viewBox="0 0 ' + width + ' ' + height + '" role="group" aria-label="' + title + '，不同测点不合并">';
    for (let i = 0; i <= 3; i += 1) {
      const y = top + plotH * i / 3;
      svg += '<line x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (width - right) + '" y2="' + y.toFixed(1) + '" class="ot-grid-line"/>';
      svg += '<text x="' + (left - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" class="ot-axis">' + esc(compactDuration(max * (1 - i / 3))) + '</text>';
    }
    keys.forEach((key, index) => {
      const groupX = left + step * index + (step - groupW) / 2;
      points.forEach((item, pointIndex) => {
        const ms = item.cells[index].ms;
        if (!ms) return;
        const h = Math.max(ms / max * plotH, 1);
        const x = groupX + pointIndex * (barW + 2);
        const y = top + plotH - h;
        const label = timelinePoint(item.point) + ' · ' + key + ' · ' + preciseDuration(ms);
        svg += '<g class="ot-bar-row" data-action="' + drill + '" data-id="' + esc(item.point.id) + '" data-' + period + '="' + esc(key) + '" role="button" tabindex="0" aria-label="' + esc(label) + '"><title>' + esc(label) + '</title>' +
          '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2" style="fill:' + colorOf(item) + ';opacity:.9"/>' +
          '</g>';
      });
      svg += '<text x="' + (groupX + groupW / 2).toFixed(1) + '" y="' + (height - bottom + 16) + '" text-anchor="middle" class="ot-axis">' + esc(key) + '</text>';
    });
    svg += '</svg>';
    const legend = '<div class="ot-point-legend">' + points.map(item => '<button type="button" class="ot-legend-item" data-action="focusPoint" data-id="' + esc(item.point.id) + '"><i aria-hidden="true" style="background:' + colorOf(item) + '"></i><span>' + esc(item.point.name) + '<small>' + esc(item.point.unit + '# · ' + item.point.tag + ' · 所示期间累计 ' + preciseDuration(item.totalMs)) + '</small></span></button>').join('') + '</div>';
    const basis = yearly ? '同一测点先按月再按年累加，不同测点不合并' : '同一测点跨月累加，不同测点不合并';
    return '<figure class="ot-chart ot-point-trend"><figcaption>' + title + ' <small>累计前 ' + points.length + ' 个测点 · 点击柱形查看对应测点和期间。' + basis + '；空位无已核定区间，不代表正常</small></figcaption><div class="ot-trend-scroll" role="group" aria-label="超温时长趋势图" tabindex="0">' + svg + '</div>' + legend +
      (points.length < matrix.items.length ? '<p class="ot-chart-tip">趋势图仅显示累计前 8 个测点；完整点位见下方备查表。</p>' : '') +
      (matrix.truncated ? '<p class="ot-chart-tip">仅显示最近 ' + (yearly ? '5 个年度' : '12 个月') + '。</p>' : '') + '</figure>';
  }
  function renderMonthlyPointTrend(rows) {
    const matrix = monthPointMatrix(rows, 12);
    return renderPointTrend(matrix, matrix.months, false);
  }
  function renderYearlyPointTrend(rows) {
    const matrix = yearPointMatrix(rows, 5);
    return renderPointTrend(matrix, matrix.years, true);
  }
  function renderHeatmap(intervals) {
    if (!(intervals || []).length) return '<figure class="ot-chart"><figcaption>时段分布</figcaption><p class="ot-viz-empty">当前筛选窗口没有已核定的超温区间。</p></figure>';
    const cells = heatmapBuckets(intervals);
    const max = Math.max(1, ...cells.flat());
    const cw = 24, ch = 24, left = 38, top = 22, right = 6, bottom = 36;
    const width = left + 24 * cw + right, height = top + 7 * ch + bottom;
    const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    let svg = '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="按星期和小时统计的超温累计时长热力图">';
    for (let h = 0; h < 24; h += 3) svg += '<text x="' + (left + h * cw + cw / 2) + '" y="12" text-anchor="middle" class="ot-axis">' + pad2(h) + '</text>';
    names.forEach((name, day) => {
      const y = top + day * ch;
      svg += '<text x="' + (left - 8) + '" y="' + (y + 16) + '" text-anchor="end" class="ot-axis">' + name + '</text>';
      for (let h = 0; h < 24; h += 1) {
        const ms = cells[day][h], ratio = ms / max;
        const style = ms ? 'fill:var(--accent);fill-opacity:' + (0.14 + 0.76 * ratio).toFixed(2) + ';opacity:1' : 'fill:var(--line);fill-opacity:.35;opacity:1';
        svg += '<rect x="' + (left + h * cw + 1) + '" y="' + (y + 1) + '" width="' + (cw - 2) + '" height="' + (ch - 2) + '" rx="3" style="' + style + '"><title>' + esc(name + ' ' + pad2(h) + ':00–' + pad2(h + 1) + ':00 · ' + (ms ? formatDuration(ms) : '无已核定区间')) + '</title></rect>';
      }
    });
    svg += '</svg>';
    return '<figure class="ot-chart ot-heatmap"><figcaption>时段分布 <small>所选测点时间并集，不进入点位累计。悬停查看该小时累计时长，灰格表示无核定区间。</small></figcaption><div class="ot-heat-scroll">' + svg + '</div><div class="ot-heat-legend"><span>0</span><i style="background:var(--surface-sunken)"></i><i style="background:var(--accent);opacity:.3"></i><i style="background:var(--accent);opacity:.6"></i><i style="background:var(--accent)"></i><span>' + esc(preciseDuration(max)) + '（时:分:秒）</span></div></figure>';
  }
  function monthPointMatrix(rows, limit) {
    const list = (rows || []).filter(row => row && row.point);
    const bounds = [];
    list.forEach(row => {
      ((row.summary && row.summary.intervals) || []).forEach(interval => {
        if (finite(interval.startAt) && finite(interval.endAt) && interval.endAt > interval.startAt) bounds.push(monthKeyOf(interval.startAt), monthKeyOf(interval.endAt - 1));
      });
    });
    if (!bounds.length) return { months: [], items: [], truncated: false };
    const first = bounds.reduce((min, key) => key < min ? key : min);
    const last = bounds.reduce((max, key) => key > max ? key : max);
    const all = []; let key = first, guard = 0;
    while (key <= last && guard < 240) { all.push(key); key = nextMonthKey(key); guard += 1; }
    const truncated = all.length > limit;
    const months = truncated ? all.slice(-limit) : all;
    const items = list.map(row => {
      const intervals = ((row.summary && row.summary.intervals) || []).filter(interval => finite(interval.startAt) && finite(interval.endAt) && interval.endAt > interval.startAt);
      const cells = months.map(month => {
        const start = monthStartOf(month), end = monthStartOf(nextMonthKey(month));
        return { key: month, ms: intervals.reduce((sum, interval) => sum + Math.max(0, Math.min(end, interval.endAt) - Math.max(start, interval.startAt)), 0) };
      });
      return { point: row.point, cells: cells, totalMs: cells.reduce((sum, cell) => sum + cell.ms, 0) };
    }).filter(item => item.totalMs > 0).sort((a, b) => b.totalMs - a.totalMs || String(a.point.name).localeCompare(String(b.point.name), 'zh-CN'));
    return { months: months, items: items, truncated: truncated };
  }
  function renderMonthPointMatrix(rows) {
    const matrix = monthPointMatrix(rows, 12);
    if (!matrix.months.length || !matrix.items.length) return '<figure class="ot-chart"><figcaption>月份 × 测点累计</figcaption><p class="ot-viz-empty">当前筛选窗口没有已核定的超温区间。</p></figure>';
    const head = ['测点', '管屏（检修确认）'].concat(matrix.months.map(month => month.slice(0, 4) + '-' + month.slice(5))).concat(['该点跨月累计']);
    const peak = Math.max(1, ...matrix.items.reduce((all, item) => all.concat(item.cells.map(cell => cell.ms)), []));
    const body = matrix.items.map(item => {
      const p = item.point;
      const cells = item.cells.map(cell => cell.ms
        ? '<td class="ot-matrix-hit"><button type="button" class="ot-matrix-cell ot-matrix-l' + Math.max(1, Math.min(4, Math.ceil(cell.ms / peak * 4))) + '" data-action="focusMonthPoint" data-id="' + esc(p.id) + '" data-month="' + esc(cell.key) + '" title="' + esc(p.name + ' · ' + cell.key + '：' + clockDuration(cell.ms) + '（' + formatDuration(cell.ms) + '）') + '">' + esc(clockDuration(cell.ms)) + '</button></td>'
        : '<td class="ot-matrix-zero">—</td>').join('');
      return '<tr><td>' + pointCell(p) + '</td><td>' + (p.panel ? esc(p.panel) : badge('待确认', 'warn')) + '</td>' + cells + '<td class="ot-matrix-total">' + esc(clockDuration(item.totalMs)) + '</td></tr>';
    }).join('');
    return '<figure class="ot-chart ot-month-matrix"><figcaption>月份 × 测点累计 <small>单元格为该测点当月经区间并集后的超温时长；点击查看该月该测点明细</small></figcaption>' +
      '<div class="ot-matrix-scroll"><table class="ot-matrix"><thead><tr>' + head.map(label => '<th scope="col">' + esc(label) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>' +
      '<p class="ot-chart-tip">月度合计为所示月份之和；同一测点不同时间全部相加，不同测点分行显示，不合并。管屏留空表示待机组检修时确认。</p>' + (matrix.truncated ? '<p class="ot-chart-tip">仅显示最近 12 个月。</p>' : '') + '</figure>';
  }
  function yearPointMatrix(rows, limit) {
    const list = (rows || []).filter(row => row && row.point);
    const bounds = [];
    list.forEach(row => {
      ((row.summary && row.summary.intervals) || []).forEach(interval => {
        if (finite(interval.startAt) && finite(interval.endAt) && interval.endAt > interval.startAt) bounds.push(yearKeyOf(interval.startAt), yearKeyOf(interval.endAt - 1));
      });
    });
    if (!bounds.length) return { years: [], items: [], truncated: false };
    const first = Number(bounds.reduce((min, key) => key < min ? key : min));
    const last = Number(bounds.reduce((max, key) => key > max ? key : max));
    const all = []; let guard = 0;
    for (let year = first; year <= last && guard < 500; year += 1, guard += 1) all.push(String(year));
    const truncated = all.length > limit;
    const years = truncated ? all.slice(-limit) : all;
    const items = list.map(row => {
      const intervals = ((row.summary && row.summary.intervals) || []).filter(interval => finite(interval.startAt) && finite(interval.endAt) && interval.endAt > interval.startAt);
      const cells = years.map(year => {
        let ms = 0;
        for (let month = 0; month < 12; month += 1) {
          const start = Date.UTC(Number(year), month, 1) - BEIJING_OFFSET_MS;
          const end = Date.UTC(Number(year), month + 1, 1) - BEIJING_OFFSET_MS;
          ms += intervals.reduce((sum, interval) => sum + Math.max(0, Math.min(end, interval.endAt) - Math.max(start, interval.startAt)), 0);
        }
        return { key: year, ms: ms };
      });
      return { point: row.point, cells: cells, totalMs: cells.reduce((sum, cell) => sum + cell.ms, 0) };
    }).filter(item => item.totalMs > 0).sort((a, b) => b.totalMs - a.totalMs || String(a.point.name).localeCompare(String(b.point.name), 'zh-CN'));
    return { years: years, items: items, truncated: truncated };
  }
  function renderYearPointMatrix(rows) {
    const matrix = yearPointMatrix(rows, 5);
    if (!matrix.years.length || !matrix.items.length) return '<figure class="ot-chart"><figcaption>年度 × 测点累计</figcaption><p class="ot-viz-empty">当前筛选窗口没有已核定的超温区间。</p></figure>';
    const head = ['测点', '管屏（检修确认）'].concat(matrix.years.map(year => year + ' 年')).concat(['该点合计']);
    const peak = Math.max(1, ...matrix.items.reduce((all, item) => all.concat(item.cells.map(cell => cell.ms)), []));
    const body = matrix.items.map(item => {
      const p = item.point;
      const cells = item.cells.map(cell => cell.ms
        ? '<td class="ot-matrix-hit"><button type="button" class="ot-matrix-cell ot-matrix-l' + Math.max(1, Math.min(4, Math.ceil(cell.ms / peak * 4))) + '" data-action="focusYearPoint" data-id="' + esc(p.id) + '" data-year="' + esc(cell.key) + '" title="' + esc(p.name + ' · ' + cell.key + ' 年：' + clockDuration(cell.ms) + '（' + formatDuration(cell.ms) + '）') + '">' + esc(clockDuration(cell.ms)) + '</button></td>'
        : '<td class="ot-matrix-zero">—</td>').join('');
      return '<tr><td>' + pointCell(p) + '</td><td>' + (p.panel ? esc(p.panel) : badge('待确认', 'warn')) + '</td>' + cells + '<td class="ot-matrix-total">' + esc(clockDuration(item.totalMs)) + '</td></tr>';
    }).join('');
    return '<figure class="ot-chart ot-year-matrix"><figcaption>年度 × 测点累计 <small>先按月累加，再把同一测点的各月合计汇入所属年度；点击查看该年度该测点明细</small></figcaption>' +
      '<div class="ot-matrix-scroll"><table class="ot-matrix"><thead><tr>' + head.map(label => '<th scope="col">' + esc(label) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>' +
      '<p class="ot-chart-tip">年度累计 = 该测点该年度各月累计之和；不同测点分行显示，不合并。管屏留空表示待机组检修时确认。</p>' + (matrix.truncated ? '<p class="ot-chart-tip">仅显示最近 5 个年度。</p>' : '') + '</figure>';
  }
  function bandColumns() {
    const policy = core() && core().BAND_POLICY;
    const edges = policy && Array.isArray(policy.edgesC) && policy.edgesC.length ? policy.edgesC : [5, 10, 20];
    return edges.map((edge, index) => ({ key: 'b' + index, label: (index ? edges[index - 1] : 0) + '～<' + edge + '℃' })).concat([{ key: 'b' + edges.length, label: '≥' + edges[edges.length - 1] + '℃' }]);
  }
  function lifetimeBasisText(lifetime) {
    if (!lifetime) return '未载入';
    if (lifetime.basis === 'commissioned') return dateValue(lifetime.fromAt) + ' 投产';
    if (lifetime.basis === 'earliest_record') return dateValue(lifetime.fromAt) + ' 最早记录（未登记投产日期）';
    return '无起算依据';
  }
  function lifetimeMatrix(rows) {
    return (rows || []).filter(row => row && row.point && row.lifetime).map(row => {
      const byKey = {};
      (row.lifetime.bands || []).forEach(band => { byKey[band.key] = band; });
      return { point: row.point, lifetime: row.lifetime, bands: byKey };
    }).filter(item => item.lifetime.recordCount > 0 || item.lifetime.bandDurationMs > 0).sort((a, b) => b.lifetime.durationMs - a.lifetime.durationMs || String(a.point.tag).localeCompare(String(b.point.tag), 'zh-CN'));
  }
  function renderLifetimeMatrix(rows) {
    const columns = bandColumns(), items = lifetimeMatrix(rows);
    if (!items.length) return '<figure class="ot-chart ot-life-matrix"><figcaption>投产以来超温累计</figcaption><p class="ot-viz-empty">当前筛选范围内没有可用于投产以来累计的已登记记录。</p></figure>';
    const head = ['测点（精确点位）', '管屏（检修确认）'].concat(columns.map(column => column.label)).concat(['投产以来累计', '证据']);
    const body = items.map(item => {
      const p = item.point, l = item.lifetime;
      const cells = columns.map(column => {
        const band = item.bands[column.key], ms = band && finite(band.ms) ? band.ms : 0;
        const level = band && band.fromC >= 10 ? ' ot-band-danger' : band && band.fromC >= 5 ? ' ot-band-warn' : '';
        return '<td class="ot-band-cell' + level + '">' + (ms ? esc(clockDuration(ms)) : '<span class="ot-matrix-zero">—</span>') + '</td>';
      }).join('');
      const evidence = count(l.intervalRecordCount) + ' 区间' + (l.openCount ? ' · ' + count(l.openCount) + ' 未结束' : '') + '<small>' + (l.lastEvidenceAt != null ? '最近 ' + esc(time(l.lastEvidenceAt)) : '无有效证据') + '</small>';
      return '<tr><td>' + pointCell(p) + '<small>起算：' + esc(lifetimeBasisText(l)) + (l.beforeStartRecordCount ? ' · 起点前 ' + count(l.beforeStartRecordCount) + ' 条未计入' : '') + '</small></td><td>' + (p.panel ? esc(p.panel) : badge('待确认', 'warn')) + '</td>' + cells + '<td class="ot-matrix-total">' + esc(clockDuration(l.durationMs)) + '</td><td>' + evidence + '</td></tr>';
    }).join('');
    return '<figure class="ot-chart ot-life-matrix"><figcaption>投产以来 × 超限分档累计 <small>按“机组 + DCS Tag 完全一致”的单个测点归集，跨月跨年持续累加</small></figcaption><div class="ot-matrix-scroll"><table class="ot-matrix"><thead><tr>' + head.map(label => '<th scope="col">' + esc(label) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div><p class="ot-chart-tip">分档依据为每条已核定区间的最高温度相对当时有效限值的超限幅度；重叠时段只计一次并归入最高档，因此四档之和等于投产以来累计。名称或描述相同但 DCS Tag 不同的点位不合并。</p></figure>';
  }
  function renderChart(rows, scope) {
    const eligible = rows.filter(row => row.summary && row.summary.durationMs > 0);
    const values = eligible.sort((a, b) => b.summary.durationMs - a.summary.durationMs || timelinePoint(a.point).localeCompare(timelinePoint(b.point), 'zh-CN')).slice(0, 5);
    if (!values.length) return '<figure class="ot-chart"><figcaption>测点超温时长排行</figcaption><p class="ot-viz-empty">尚无已结束且核定的超温区间可绘图。</p></figure>';
    const max = values[0].summary.durationMs;
    const bars = values.map(({ point: p, summary: s }, i) => {
      const selectedPoint = scope.pointId === p.id;
      const desc = timelinePoint(p) + ' · ' + preciseDuration(s.durationMs) + ' · ' + s.recordCount + ' 条记录 · 峰值 ' + degrees(s.peakC);
      const label = (p.name || '').split(/[（(]/)[0] || p.tag;
      return '<li><button type="button" class="ot-rank-row" data-action="focusPoint" data-id="' + esc(p.id) + '" aria-pressed="' + selectedPoint + '" title="' + esc(desc) + '" aria-label="' + esc(desc) + '">' +
        '<span class="ot-rank-key">' + esc(p.unit + '# · ' + label) + '</span><span class="ot-rank-value">' + esc(compactDuration(s.durationMs)) + '</span>' +
        '<span class="ot-rank-track" aria-hidden="true"><i style="width:' + (s.durationMs / max * 100) + '%"></i></span></button></li>';
    }).join('');
    return '<figure class="ot-chart ot-rank"><figcaption>测点超温时长排行 <small>' + (eligible.length > 5 ? '前 5 名 · ' : '') + '共 ' + count(eligible.length) + ' 个核定测点</small></figcaption><ol>' + bars + '</ol></figure>';
  }
  function distinctPointOverlaps(lanes) {
    const events = [];
    lanes.forEach((lane, index) => {
      const point = core().pointIdentity(lane.point) || lane.point.id;
      if (!point) return;
      lane.intervals.forEach(i => events.push({ at: i.startAt, point, index, delta: 1 }, { at: i.endAt, point, index, delta: -1 }));
    });
    events.sort((a, b) => a.at - b.at);
    const active = new Map(), overlaps = [];
    for (let j = 0; j < events.length;) {
      const startAt = events[j].at;
      // Batch boundaries: touching intervals from different points do not overlap.
      do {
        const { point, index, delta } = events[j++];
        if (!active.has(point)) active.set(point, new Set());
        const indices = active.get(point);
        if (delta > 0) indices.add(index); else indices.delete(index);
        if (!indices.size) active.delete(point);
      } while (j < events.length && events[j].at === startAt);
      if (active.size < 2 || j === events.length) continue;
      const endAt = events[j].at;
      const laneIndices = Array.from(active.values()).flatMap(indices => Array.from(indices)).sort((a, b) => a - b);
      overlaps.push({ startAt, endAt, pointCount: active.size, laneIndices });
    }
    return overlaps;
  }
  const intervalDuration = intervals => intervals.reduce((sum, i) => sum + i.endAt - i.startAt, 0);
  function intervalTimeline(rows, scope = {}) {
    // Use the confirmed, filtered point summaries, never lifetime totals, options or paged records.
    const lanes = rows.map(row => ({ point: row.point, configs: row.configs || [], intervals: core().mergeIntervals(row.summary?.intervals, scope) }));
    const union = core().mergeIntervals(lanes.flatMap(lane => lane.intervals));
    const overlaps = distinctPointOverlaps(lanes);
    return { lanes, union, overlaps, scope, from: scope.from ?? union[0]?.startAt, to: scope.to ?? union[union.length - 1]?.endAt,
      durationMs: intervalDuration(union), overlapDurationMs: intervalDuration(overlaps) };
  }
  function currentTimeline(rows) {
    const model = intervalTimeline(rows.filter(row => !hiddenTimelinePoints.has(row.point.id)), summaryScope);
    model.availableLanes = rows.length;
    return model;
  }
  const timelineTitle = '核定超温时段';
  function timelinePoint(p) { return p.unit + '# · ' + p.tag + ' · ' + p.name; }
  function timelineScope(model) {
    const f = model.scope;
    return [f.unit ? f.unit + '# 机组' : '全厂', systemLabel(f.sys) || '全部受热面', f.pointId ? '测点 ' + f.pointId : '全部测点', f.q && '关键词 ' + f.q, f.tubeCode && '管段历史映射 ' + f.tubeCode,
      model.availableLanes > model.lanes.length && '对照 ' + model.lanes.length + '/' + model.availableLanes + ' 个测点',
      '北京时间 ' + (f.from == null ? '不限起点' : time(f.from)) + ' 至 ' + (f.to == null ? '不限终点' : time(f.to))].filter(Boolean).join(' · ');
  }
  const overlapLabel = '多测点重叠（≥2 点）', unionLabel = '所选测点时间并集';
  function timelineTracks(model) {
    return [{ key: 'overlap', label: overlapLabel, intervals: model.overlaps, empty: '无核定重叠' },
      { key: 'union', label: unionLabel, intervals: model.union, empty: '无已核定区间' },
      ...model.lanes.map((lane, index) => ({ key: String(index), label: timelinePoint(lane.point), intervals: lane.intervals, empty: '无已核定区间' }))];
  }
  function timelineEntries(model) {
    return timelineTracks(model).flatMap(track => track.intervals.length ? track.intervals.map((i, index) => ({ key: track.key, index, cells: [track.label, time(i.startAt), time(i.endAt), preciseDuration(i.endAt - i.startAt), i.pointCount ?? (track.key === 'union' ? '不适用' : 1)] })) : [{ cells: [track.label, track.empty, '—', '—', '—'] }]);
  }
  const timelineColumns = ['时段轨道', '开始（北京时间）', '结束（北京时间）', '核定时长（时:分:秒）', '同时覆盖的不同测点数'];
  function timeMarkAttrs(lane, index) {
    return 'data-action="timelineDetail" data-lane="' + lane + '" data-index="' + index + '" aria-controls="ot-time-detail" aria-pressed="false"';
  }
  function renderTimeline(model) {
    const intro = '<figcaption>' + timelineTitle + '<small>' + esc(timelineScope(model)) + '</small></figcaption>';
    const hint = '<p class="ot-help">各轨道共用北京时间轴。空白表示无已核定区间，不表示运行正常；时点观察和未结束记录均不推算时长。</p>';
    if (!model.union.length) return '<figure class="ot-chart">' + intro + hint + '<p class="ot-viz-empty">' + (model.lanes.length ? '所选测点无已核定区间。' : '未选择对照测点。') + '</p></figure>';
    const span = model.to - model.from;
    const rows = timelineTracks(model).map(track => {
      const bars = track.intervals.map((i, index) => {
        const left = (i.startAt - model.from) / span * 100, width = (i.endAt - i.startAt) / span * 100;
        const label = track.label + (i.pointCount ? ' · ' + i.pointCount + ' 个不同测点' : '');
        const desc = label + '：' + time(i.startAt) + ' 至 ' + time(i.endAt) + '，时长 ' + preciseDuration(i.endAt - i.startAt);
        return '<button type="button" class="ot-time-bar" ' + timeMarkAttrs(track.key, index) + ' style="left:' + left + '%;width:' + width + '%" aria-label="' + esc(desc) + '" title="' + esc(desc) + '">' + (i.pointCount ? '<span aria-hidden="true">' + i.pointCount + '</span>' : '') + '</button>';
      }).join('');
      const tone = track.key === 'union' ? ' ot-time-union' : track.key === 'overlap' ? ' ot-time-overlap' : '';
      return '<div class="ot-time-row' + tone + '"><strong>' + esc(track.label) + '</strong><div class="ot-time-track">' + (bars || esc(track.empty)) + '</div></div>';
    }).join('');
    const axis = '<div class="ot-time-row ot-time-axis-row"><strong>北京时间</strong><div class="ot-time-axis"><span>' + esc(time(model.from)) + '</span><span>' + esc(time(model.to)) + '</span></div></div>';
    const tableRows = timelineEntries(model).map(({ key, index, cells }) => '<tr>' + cells.map(text => '<td>' + esc(text) + '</td>').join('') + '<td>' + (key == null ? '—' : '<button type="button" class="btn" ' + timeMarkAttrs(key, index) + ' aria-label="' + esc('核对 ' + cells[0] + ' · ' + cells[1]) + '">核对</button>') + '</td></tr>');
    return '<figure class="ot-chart ot-timeline">' + intro + hint + '<div class="ot-time-plot" role="group" aria-label="核定超温时段对照" tabindex="0">' + axis + rows + '</div>' +
      '<p class="ot-help"><strong>重叠 ' + esc(preciseDuration(model.overlapDurationMs)) + '</strong>（≥2 个不同测点；条内数字为点数） · <strong>并集 ' + esc(preciseDuration(model.durationMs)) + '</strong>（任一测点覆盖）。时长单位为时:分:秒，均不重复计时，仅代表核定证据。</p>' +
      '<div id="ot-time-detail" class="ot-time-detail" role="region" aria-label="时段详情" tabindex="-1">选择时段查看详情；短时段也可从下方明细中核对。</div><details><summary>查看精确时段明细</summary>' + table(timelineColumns.concat(['详情']), tableRows) + '</details>' + (typeof window.addOperationalVizToReport === 'function' ? action('将时段视图加入报告', 'timelineReport') : '') + '</figure>';
  }
  function renderSelectedInterval(label, i, source, duration = i.endAt - i.startAt) {
    const panel = S.root.querySelector('#ot-time-detail');
    panel.innerHTML = '<strong>' + esc(label) + '</strong><p>北京时间 ' + esc(time(i.startAt)) + ' 至 ' + esc(time(i.endAt)) + ' · 本段内核定时长 ' + esc(preciseDuration(duration)) + '</p>' + source;
    panel.focus();
    return panel;
  }
  function showPointInterval(lane, i, parent) {
    const duration = intervalDuration(core().mergeIntervals(lane.intervals, { from: i.startAt, to: i.endAt }));
    const back = parent ? '<button type="button" class="btn btn-secondary" data-action="timelineDetail" data-lane="' + parent.key + '" data-index="' + parent.index + '">返回轨道详情</button>' : '';
    const panel = renderSelectedInterval(timelinePoint(lane.point), i, '<p>来源：人工登记的已结束核定区间，按测点合并。单个时段可能对应多条记录。</p>' + back + '<div class="ot-time-sources">' + action('核对原始记录', 'timelineSources') + '</div>', duration);
    timelineSelection = { model: timeline, lane, interval: i, panel, cursor: '', busy: false };
  }
  function showTimelineDetail(button) {
    const key = button.dataset.lane, index = Number(button.dataset.index);
    const lane = timeline.lanes[key], i = (key === 'union' ? timeline.union : key === 'overlap' ? timeline.overlaps : lane?.intervals)?.[index];
    if (!i) return;
    S.root.querySelectorAll('[data-action="timelineDetail"]').forEach(mark => mark.setAttribute('aria-pressed', String(mark.dataset.lane === key && Number(mark.dataset.index) === index)));
    if (lane) { showPointInterval(lane, i); return; }
    const participants = i.laneIndices || timeline.lanes.flatMap((item, n) => item.intervals.some(span => span.startAt < i.endAt && span.endAt > i.startAt) ? [n] : []);
    const label = key === 'overlap' ? overlapLabel + ' · ' + i.pointCount + ' 个不同测点' : unionLabel;
    const hint = key === 'overlap' ? '以下测点在本段均有核定区间覆盖。' : '以下测点覆盖本并集的部分或全部时间，不代表全程同时超温。';
    const panel = renderSelectedInterval(label, i, '<p>' + hint + ' 选择测点核对本段原始记录。</p><div class="ot-actions">' + participants.map(n => action(timelinePoint(timeline.lanes[n].point), 'timelineParticipant', n)).join('') + '</div>');
    timelineSelection = { model: timeline, interval: i, panel, participants, key, index };
  }
  async function loadTimelineSources() {
    const selection = timelineSelection;
    if (!selection?.lane || selection.busy) return;
    const { lane, interval, model } = selection, box = selection.panel.querySelector('.ot-time-sources');
    selection.busy = true;
    const control = box.querySelector('button');
    control.disabled = true;
    try {
      const page = await request('/records' + query({ pointId: lane.point.id, sys: model.scope.sys, from: interval.startAt, to: interval.endAt, cursor: selection.cursor, limit: PAGE_SIZE }));
      if (selection !== timelineSelection) return;
      if (!Array.isArray(page.items) || !Array.isArray(page.configs)) throw fail('记录明细响应不完整');
      // Match the historical tube association, not merely the point's current mapping.
      const allowed = new Set(lane.configs.map(c => c.id));
      const matching = page.items.filter(r => r.pointId === lane.point.id && allowed.has(r.configId) && core().summarize([r], page.configs, { from: interval.startAt, to: interval.endAt }).durationMs > 0);
      control.remove();
      const configsById = new Map(page.configs.map(c => [c.id, c]));
      matching.forEach(r => {
        const config = configsById.get(r.configId);
        box.insertAdjacentHTML('beforeend', '<p><strong>' + esc(r.id) + '</strong> · ' + esc(time(r.startAt)) + ' 至 ' + esc(time(r.endAt)) + ' · ' + esc(degrees(r.temperatureC)) + '<br>当时有效限值：' + esc(degrees(config.limitC)) + '（版本 ' + esc(config.revision) + ' · ' + esc(config.limitBasis) + '）<br>核定依据：' + esc(r.note) + '</p>');
      });
      selection.found = (selection.found || 0) + matching.length;
      selection.cursor = page.nextCursor || '';
      box.insertAdjacentHTML('beforeend', selection.cursor ? action('继续核对下一页', 'timelineSources') : '<p>' + (selection.found ? '已核对完毕，共 ' + count(selection.found) + ' 条原始记录。' : '当前没有匹配的原始记录；若记录已更正，请刷新共享数据。') + '</p>');
    } catch (e) {
      if (selection === timelineSelection) { control.disabled = false; control.textContent = e.message + ' · 重试核对'; }
    } finally { selection.busy = false; }
  }
  // 每月按测点计数，单点下钻后展示该点的并集时长。
  function renderExposureTrend(rows) {
    const { months, items, truncated } = monthPointMatrix(rows, 24);
    const single = rows.length === 1;
    const title = single ? '每月超温时长' : '每月超温测点数';
    if (!items.length) return '<figure class="ot-chart"><figcaption>' + title + '</figcaption><p class="ot-viz-empty">所选范围暂无核定区间，不能据此判断运行正常。</p></figure>';
    const values = months.map((_, i) => single ? items[0].cells[i].ms : items.filter(item => item.cells[i].ms > 0).length);
    const peak = Math.max(...values), peakIndex = values.indexOf(peak);
    const valueLabel = v => single ? compactDuration(v) : count(v) + ' 个';
    const monthLabel = key => key.slice(0, 4) + ' 年 ' + Number(key.slice(5)) + ' 月';
    const stride = Math.ceil(months.length / 5);
    const bars = months.map((key, i) => {
      const v = values[i], high = v === peak;
      const desc = monthLabel(key) + ' · ' + (v ? single ? preciseDuration(v) + '（时:分:秒）' : valueLabel(v) + '测点' : '无核定区间');
      const tick = i === 0 || i === months.length - 1 || (i % stride === 0 && i + stride / 2 < months.length - 1);
      return '<button type="button" class="ot-month-bar' + (high ? ' is-peak' : '') + '" data-action="focusMonth" data-month="' + key + '" aria-label="' + esc(desc) + '" title="' + esc(desc) + '"' + (!v ? ' disabled' : '') + '>' +
        '<i style="height:' + (100 * v / peak).toFixed(3) + '%"></i>' + (tick ? '<span>' + key.slice(2).replace('-', '/') + '</span>' : '') + '</button>';
    }).join('');
    return '<figure class="ot-chart ot-exposure"><figcaption>' + title + '<small>' + (truncated ? '最近 24 个月' : '点击柱形查看当月') + '</small></figcaption>' +
      '<div class="ot-peak"><strong>' + esc(valueLabel(peak)) + '</strong><span>' + monthLabel(months[peakIndex]) + ' · 月度峰值</span></div>' +
      '<div class="ot-month-bars" role="group" aria-label="' + title + '">' + bars + '</div></figure>';
  }
  const ANALYSIS_VIEWS = { overview: '概览', month: '月度对比', year: '年度对比', distribution: '时段热力图', timeline: '时间轴' };
  function renderAnalysisView(data) {
    timeline = null; timelineSelection = null;
    const rows = data.byPoint, s = data.summary;
    if (analysisView === 'month') return '<section class="ot-panel ot-viz-card">' + renderMonthlyPointTrend(rows) + '</section>';
    if (analysisView === 'year') return '<section class="ot-panel ot-viz-card">' + renderYearlyPointTrend(rows) + '</section>';
    if (analysisView === 'distribution') return '<section class="ot-panel ot-viz-card">' + renderHeatmap(s.intervals) + '</section>';
    if (analysisView === 'overview') {
      return '<div class="ot-viz-grid"><section class="ot-panel ot-viz-card">' + renderExposureTrend(rows) + '</section>' +
        '<section class="ot-panel ot-viz-card">' + renderChart(rows, summaryScope) + '</section></div>';
    }
    timeline = currentTimeline(rows);
    const pointPicker = '<details><summary>选择对照测点</summary><div class="ot-time-picker">' + rows.map(row => '<label class="ot-check"><input type="checkbox" data-time-point="' + esc(row.point.id) + '"' + checked(!hiddenTimelinePoints.has(row.point.id)) + '>' + esc(timelinePoint(row.point)) + '</label>').join('') + '</div></details>';
    return '<section class="ot-panel ot-viz-card"><div id="ot-time-view">' + renderTimeline(timeline) + '</div>' + pointPicker + '</section>';
  }
  function representativeTubeCode(p, configs) {
    if (!p || (p.unit !== '1' && p.unit !== '2')) return '';
    const sys = canonicalSys(p.system);
    const pos = Number.isSafeInteger(p.directPos) && p.directPos > 0 ? p.directPos : (Array.isArray(p.coverageRange) && p.coverageRange[0] > 0 ? p.coverageRange[0] : null);
    if (sys === 'DPGRQ') return p.unit + 'G-DPGRQ-GQ-L001-F001-F001-Q';
    if (pos !== null) {
      const pStr = 'L' + String(pos).padStart(3, '0');
      if (sys === 'DGRQ') return p.unit + 'G-DGRQ-GQ-1KJ-' + pStr + '-D001-Q';
      if (sys === 'DZRQ') return p.unit + 'G-DZRQ-GQ-1KJ-' + pStr + '-D001-Q';
      if (sys === 'PSGRQ') return p.unit + 'G-PSGRQ-GQ-' + pStr + '-F001-Q';
      if (sys === 'GGRQ') return p.unit + 'G-GGRQ-GQ-' + pStr + '-F001-Q';
      if (sys === 'GZRQ') return p.unit + 'G-GZRQ-GQ-' + pStr + '-F001-Q';
    }
    const cfg = (configs || []).find(c => c && c.mappingConfirmed && Array.isArray(c.regions) && c.regions.length);
    if (cfg && core()?.expandRegion) {
      const exp = core().expandRegion(cfg.regions[0], p.unit, undefined, 1);
      if (exp && exp.codes && exp.codes[0]) return exp.codes[0];
    }
    return '';
  }
  function renderPointCumulativeOverview(rows) {
    const sorted = rows.slice().sort((a, b) => ((b.summary?.durationMs || 0) - (a.summary?.durationMs || 0)) || ((b.summary?.recordCount || 0) - (a.summary?.recordCount || 0)) || String(a.point?.tag || '').localeCompare(String(b.point?.tag || '')));
    const overtempOnly = sorted.filter(r => (r.summary?.durationMs || 0) > 0 || (r.summary?.recordCount || 0) > 0);
    const showAll = S.pointLedgerScope === 'all' || !overtempOnly.length;
    const list = showAll ? sorted : overtempOnly;
    const maxMs = sorted.reduce((m, r) => Math.max(m, r.summary?.durationMs || 0), 0) || 1;
    const toggleHtml = '<div class="ot-ledger-switch" role="group" aria-label="测点范围"><button type="button" class="btn btn-secondary" data-action="pointScope" data-id="overtemp" aria-pressed="' + (!showAll) + '">有超温测点 (' + count(overtempOnly.length) + ')</button><button type="button" class="btn btn-secondary" data-action="pointScope" data-id="all" aria-pressed="' + showAll + '">全部测点 (' + count(sorted.length) + ')</button></div>';
    const bodyRows = list.map(row => {
      const p = row.point, sum = row.summary || {}, life = row.lifetime || {};
      const cfg = core().resolveConfig(row.configs || [], p.id, now()) || (row.configs && row.configs[0]) || null;
      const limitText = cfg && finite(cfg.limitC) ? degrees(cfg.limitC) : '未配';
      const durMs = sum.durationMs || 0;
      const pct = durMs > 0 ? Math.max(2, Math.min(100, Math.round(durMs / maxMs * 100))) : 0;
      const hoursText = (durMs / 3600000).toFixed(2) + ' h';
      const bands = Array.isArray(life.bands) ? life.bands : [];
      const bandBadges = bands.some(b => b.ms > 0)
        ? '<div class="ot-mini-bands">' + bands.map((b, idx) => b.ms > 0 ? '<span class="ot-mini-band ot-mb-' + idx + '" title="' + esc(b.label + '：' + clockDuration(b.ms)) + '">' + esc(b.label) + ' ' + esc(compactDuration(b.ms)) + '</span>' : '').join('') + '</div>'
        : '<span class="ot-muted">—</span>';
      const tfDirect = core().pointThermalFactor ? core().pointThermalFactor(p, bands, sum, { direct: true }) : { factor: 1, deltaPct: 0, eta: 0 };
      const tfNear = core().pointThermalFactor ? core().pointThermalFactor(p, bands, sum, { direct: false }) : { factor: 1, deltaPct: 0, eta: 0 };
      const factorCell = tfDirect.eta <= 0
        ? '<span class="ot-badge ot-muted">辅助测点 · 不修正壁厚</span>'
        : tfDirect.factor > 1
          ? '<strong class="ot-factor-val">×' + tfDirect.factor.toFixed(3) + '</strong> <span class="ot-factor-pct">+' + tfDirect.deltaPct.toFixed(1) + '%</span>' + (p.directPos != null ? '<small>邻近排 ×' + tfNear.factor.toFixed(3) + '</small>' : '<small>区域壁温共享</small>')
          : '<span class="ot-muted">×1.000（维持基线）</span>';
      const repCode = representativeTubeCode(p, row.configs);
      const panelHtml = (p.panel ? '<span>' + esc(p.panel) + '</span>' : badge('待确认', 'warn')) +
        (p.system ? '<small>' + esc(systemLabel(p.system)) + '</small>' : '<small>' + esc(TYPES[p.measurementType] || p.measurementType) + '</small>') +
        (repCode ? '<div class="ot-tube-jump"><button type="button" class="ot-link-btn" data-action="tube" data-id="' + esc(repCode) + '" title="打开 ' + esc(repCode) + ' 查看双轨寿命预测修正">查看炉管寿命修正 →</button></div>' : '');
      return '<tr><td><button type="button" class="ot-point-focus" data-action="focusPoint" data-id="' + esc(p.id) + '">' + pointCell(p) + '</button></td><td>' + panelHtml + '</td><td>' + esc(limitText) + '</td><td><div class="ot-dur-cell"><strong>' + (durMs > 0 ? esc(clockDuration(durMs)) : '00:00:00') + '</strong><small>' + (durMs > 0 ? esc(hoursText) : '无超温时长') + '</small><div class="ot-dur-track"><i style="width:' + pct + '%"></i></div></div></td><td>' + count(sum.mergedCount || 0) + ' 段<small>记录 ' + count(sum.recordCount || 0) + ' 条</small></td><td>' + esc(degrees(sum.peakC)) + '<small>超限 ' + esc(degrees(sum.maxExcessC)) + '</small></td><td>' + bandBadges + '</td><td>' + factorCell + '</td></tr>';
    });
    return '<section class="ot-panel ot-point-ledger-card" aria-label="各测点累计超温与寿命修正总览"><div class="ot-ledger-head"><div><h3>各测点累计超温与炉管寿命修正总览</h3><p class="ot-help">每个测点按“机组 + DCS Tag”独立统计区间并集累计时长，并按超限幅度四档计算关联炉管的减薄速率热劣化修正系数 ×α（点击覆盖管排可直接查看单管双轨寿命预测）。</p></div>' + toggleHtml + '</div>' + table(['测点（点击筛选）', '关联受热面 / 覆盖管排', '定值限值', '累计超温时长（并集）', '超温段数', '最高峰值 / 最大超限', '投产以来超限分档', '炉管寿命修正系数 (×α)'], bodyRows) + '</section>';
  }
  function backupSection(label, key, content) {
    return '<details class="ot-backup" data-backup="' + key + '"><summary>' + label + '</summary>' + content + '</details>';
  }
  function renderAttention(rows, missingDates, excluded) {
    const at = now(), mapping = [], limits = [];
    for (const row of rows) {
      const cfg = core().resolveConfig(row.configs || [], row.point.id, at);
      if (!cfg?.mappingConfirmed) mapping.push(row.point);
      if (!finite(cfg?.limitC) || !String(cfg?.limitBasis || '').trim()) limits.push(row.point);
    }
    const categories = [
      ['映射待确认', mapping, '核对当前受热面关联'],
      ['限值依据缺失', limits, '核对当前限值及依据'],
      ['投产日期待补', missingDates.map(item => item.point), '暂从最早记录起算']
    ];
    const items = categories.map(([label, points, hint]) => {
      const title = '<span class="ot-attention-count ' + (points.length ? 'is-open' : 'is-clear') + '">' + count(points.length) + '</span><span><strong>' + label + '</strong><small>' + (points.length ? hint : '暂无待处理测点') + '</small></span>';
      if (!points.length) return '<div class="ot-attention-item">' + title + '</div>';
      return '<details class="ot-issue"><summary class="ot-attention-item">' + title + '<span aria-hidden="true">⌄</span></summary><div class="ot-issue-list">' +
        points.map(p => '<button type="button" data-action="focusPoint" data-id="' + esc(p.id) + '">' + esc(timelinePoint(p)) + '</button>').join('') + '</div></details>';
    });
    items.push('<button type="button" class="ot-attention-item" data-action="tab" data-id="records"' + (excluded ? '' : ' disabled') + '><span class="ot-attention-count ' + (excluded ? 'is-open' : 'is-clear') + '">' + count(excluded) + '</span><span><strong>未纳入累计的区间</strong><small>' + (excluded ? '前往温度记录核对 →' : '暂无排除区间') + '</small></span></button>');
    return '<section class="ot-panel ot-attention-panel"><div class="ot-attention-head"><h3>待处理事项</h3>' + action('打开测点台账', 'tab', 'points') + '</div><div class="ot-attention-grid">' + items.join('') + '</div></section>';
  }
  const QUERY_PANELS = { ledger: '累计台账与寿命修正', metrics: '统计详情', issues: '待处理事项', reference: '精确数据与测点备查' };
  let queryPanel = '';
  function renderAnalysis() {
    if (!S.summary) return empty(S.error ? '共享累计尚未读取成功' : '尚未读取共享累计');
    if (!S.summary.byPoint.length) return empty('当前筛选条件下没有已登记测点或关联记录', '新增测点', 'newPoint');
    const switches = Object.entries(ANALYSIS_VIEWS).map(([key, label]) => '<button type="button" class="btn btn-secondary" data-action="analysisView" data-id="' + key + '" aria-controls="ot-analysis-view" aria-pressed="' + (analysisView === key) + '">' + label + '</button>').join('');
    const queries = Object.entries(QUERY_PANELS).map(([key, label]) => '<button type="button" data-action="queryPanel" data-id="' + key + '" aria-controls="ot-query-body" aria-expanded="' + (key === queryPanel) + '">' + label + '</button>').join('');
    return '<div class="ot-analysis-controls"><div class="ot-view-switch" role="group" aria-label="累计图表视图">' + switches + '</div></div>' +
      '<div id="ot-analysis-view">' + renderAnalysisView(S.summary) + '</div>' +
      '<div class="ot-query-bar" role="group" aria-label="按需查询">' + queries + '</div>' +
      '<div id="ot-query-body">' + renderQueryPanel() + '</div>';
  }
  function renderQueryPanel() {
    if (!queryPanel || !S.summary) return '';
    const rows = S.summary.byPoint, s = S.summary.summary;
    if (queryPanel === 'ledger') return renderPointCumulativeOverview(rows);
    if (queryPanel === 'metrics') return renderMetrics(rows, s);
    if (queryPanel === 'issues') return renderAttention(rows, lifetimeMatrix(rows).filter(item => item.lifetime.basis === 'earliest_record'), s.excludedIntervalCount || 0);
    return renderReference(rows);
  }
  function renderMetrics(rows, s) {
    const hasLimits = rows.some(row => (row.configs || []).some(c => finite(c.limitC) && String(c.limitBasis || '').trim()));
    const evidenceRows = rows.filter(row => row.summary && row.summary.durationMs > 0);
    const monthly = monthPointMatrix(rows, 240), annual = yearPointMatrix(rows, 240), lifetimeRows = lifetimeMatrix(rows);
    let annualLeader = null;
    for (const item of annual.items) {
      for (const cell of item.cells) {
        if (cell.ms > (annualLeader?.ms || 0)) annualLeader = { point: item.point, year: cell.key, ms: cell.ms };
      }
    }
    const lifetimeLeader = lifetimeRows[0];
    const maxPointText = !s.recordCount ? '无有效登记' : !hasLimits ? '限值未配' : annualLeader ? formatDuration(annualLeader.ms) : '无核定区间';
    const leaderLink = (p, prefix) => '<button type="button" class="ot-leader" data-action="focusPoint" data-id="' + esc(p.id) + '" title="' + esc(timelinePoint(p)) + '">' + esc(prefix + p.unit + '# · ' + p.tag) + ' →</button>';
    const cards = [
      ['核定超温测点', count(evidenceRows.length), '所选范围', '共 ' + count(rows.length) + ' 个测点 · 同一测点不同时间都相加'],
      ['单点最长年累计', maxPointText, '按自然年', annualLeader && hasLimits ? leaderLink(annualLeader.point, annualLeader.year + ' 年 · ') : '按所选范围分别累计'],
      ['单点投产以来最长', lifetimeLeader?.lifetime.durationMs ? formatDuration(lifetimeLeader.lifetime.durationMs) : '无有效登记', '不限时间', lifetimeLeader?.lifetime.durationMs ? leaderLink(lifetimeLeader.point, lifetimeLeader.lifetime.basis === 'earliest_record' ? '最早记录起 · ' : '') : '不受上方时间筛选限制']
    ];
    const moreCards = [['涉及月份', count(monthly.months.length), '跨 ' + count(annual.years.length) + ' 个年度'], ['有效人工记录', count(s.recordCount), '时点 ' + count(s.observationCount) + ' / 区间 ' + count(s.intervalRecordCount) + ' · 未结束 ' + count(s.openCount)], ['窗口内确定峰值', degrees(s.peakC), s.peakIncludesObservations ? '含人工时点观察，不据此推算时长' : '完整覆盖记录提供的峰值'], ['最大确定超限', degrees(s.maxExcessC), '使用各记录生效时的有据限值']];
    let html = '<div class="ot-stats">' + cards.map(([label, value, scope, detail]) =>
      '<article class="ot-stat ot-panel"><h3>' + label + '<span>' + scope + '</span></h3><strong>' + esc(value) + '</strong><small>' + detail + '</small></article>').join('') + '</div>';
    html += '<div class="ot-more-stats-grid">' + moreCards.map(([label, value, help]) => '<article class="ot-stat ot-panel"><h3>' + esc(label) + '</h3><strong>' + esc(value) + '</strong><small>' + esc(help) + '</small></article>').join('') + '</div>';
    if (s.partialPeak || s.partial || s.peakFromClippedInterval || finite(s.estimatedPeakC)) html += '<div class="ot-caution">部分区间被筛选边界裁剪。原完整区间峰值参考：' + esc(degrees(s.estimatedPeakC)) + '；它不是本窗口确定峰值，不用于声称窗口最大超限。</div>';
    const activePoints = rows.filter(row => row.summary && row.summary.recordCount > 0).length;
    html += '<p class="ot-help">测点 ' + rows.length + ' 个 · 有效登记 ' + count(activePoints) + ' 个 · 有超温证据 ' + count(evidenceRows.length) + ' 个 · 最新记录 ' + esc(time(s.latestAt)) + '。手工登记未覆盖的时间不能解释为未超温。</p>';
    if (S.tubeCode) html += '<p class="ot-caution">管段条件仅用于本页累计摘要，按记录引用的历史映射匹配；此处为区域历史，当前管换管后统计请查看管段档案。台账与记录页仍按上方筛选，不冒充本管独占记录。</p>';
    if (s.excludedIntervalCount) html += '<p class="ot-warning">有 ' + esc(s.excludedIntervalCount) + ' 条区间未纳入累计，请检查核定状态和版本依据。</p>';
    return html;
  }
  function renderReference(rows) {
    const lifetimeRows = lifetimeMatrix(rows);
    const missingDates = lifetimeRows.filter(item => item.lifetime.basis === 'earliest_record');
    const missingCommission = missingDates.length;
    const beforeStart = lifetimeRows.reduce((sum, item) => sum + (item.lifetime.beforeStartRecordCount || 0), 0);
    let html = '<p class="ot-help">累计口径：测点身份以“机组 + DCS Tag”完全一致为准；同一测点的不同时间区间先按时间并集累加，形成月度合计；同一测点的各月合计再按年度累加，投产以来累计再跨年度持续累加且不受上方时间筛选限制。不同测点即使名称或描述相同也独立统计，不合并。</p>';
    let lifetime = '<p class="ot-help">规范口径：DL/T 654-2022《火电机组寿命评估技术导则》和 GB/T 30580-2022《电站锅炉主要承压部件寿命评估技术导则》采用线性损伤累积、Larson-Miller 参数等专业方法评定寿命，需材料、金属壁温、应力与运行小时等输入。下方超限幅度分档是筛查模板，不是规范强制阈值，也不能折算成寿命损耗或剩余寿命。</p>' + renderLifetimeMatrix(rows);
    if (missingCommission) lifetime += '<p class="ot-caution">' + count(missingCommission) + ' 个测点未登记投产日期，投产以来累计暂从各自最早登记记录起算，是偏小的下限值；补填投产日期后需按新起点复核。</p>';
    if (beforeStart) lifetime += '<p class="ot-warning">有 ' + count(beforeStart) + ' 条记录早于投产以来累计的起算日期，已整条排除；请核对投产日期或记录日期。</p>';
    html += '<section class="ot-backups" aria-label="精确累计备查"><h3>精确数据与测点备查</h3>' + backupSection('月份 × 测点累计', 'month', renderMonthPointMatrix(rows)) + backupSection('年度 × 测点累计', 'year', renderYearPointMatrix(rows)) + backupSection('投产以来 × 超限分档累计', 'lifetime', lifetime);
    const pageRows = rows.slice(S.page * PAGE_SIZE, (S.page + 1) * PAGE_SIZE);
    const pointsTable = table(['测点', '证据状态', '窗口内累计', '投产以来累计', '最长连续', '确定峰值 / 超限', '记录 / 未结束', '最近记录', '操作'], pageRows.map(row => { const p = row.point, sum = row.summary || {}, life = row.lifetime || null; const limitKnown = (row.configs || []).some(c => finite(c.limitC) && String(c.limitBasis || '').trim()); return '<tr><td>' + pointCell(p) + '</td><td>' + pointState(p, sum, row.configs) + '</td><td>' + esc(!sum.recordCount ? '无有效登记' : !limitKnown ? '限值未配，不可判定' : formatDuration(sum.durationMs)) + '</td><td>' + (life && life.recordCount ? esc(clockDuration(life.durationMs)) + '<small>' + esc(lifetimeBasisText(life)) + '</small>' : '—') + '</td><td>' + esc(!sum.recordCount || !limitKnown ? '—' : formatDuration(sum.longestMs)) + '</td><td>' + esc(degrees(sum.peakC)) + '<small>超限 ' + esc(degrees(sum.maxExcessC)) + '</small>' + (sum.partialPeak ? badge('有裁剪区间', 'warn') : '') + '</td><td>' + count(sum.recordCount) + ' / ' + count(sum.openCount) + '</td><td>' + esc(time(sum.latestAt)) + '</td><td>' + pointButtons(p) + '</td></tr>'; }));
    return html + backupSection('测点明细与管理', 'points', pointsTable + pager(rows.length, (S.page + 1) * PAGE_SIZE < rows.length)) + '</section>';
  }
  function renderPoints() {
    if (!S.list || !S.list.items.length) return empty(S.error ? '共享测点尚未读取成功' : '当前筛选条件下没有测点', '新增测点 / 批量建点', 'newPoint');
    return table(['测点', '测量类型 / 位置', '管屏（检修确认）', '投产日期', '当前配置', '证据状态', '修订 / 更新时间', '操作'], S.list.items.map(p => { const c = currentConfig(p), row = summaryRow(p.id); return '<tr><td>' + pointCell(p) + '</td><td>' + esc(TYPES[p.measurementType] || p.measurementType) + '<small>' + esc(p.location || '位置待填写') + '</small></td><td>' + (p.panel ? esc(p.panel) : badge('待确认', 'warn')) + '</td><td>' + (finite(p.commissionedAt) ? esc(dateValue(p.commissionedAt)) : badge('未登记', 'warn')) + '</td><td>' + (c ? '版本 ' + esc(c.revision) + ' · ' + esc(degrees(c.limitC)) + '<small>自 ' + esc(time(c.effectiveFrom)) + '</small>' : '尚无已生效配置') + '</td><td>' + pointState(p, row && row.summary) + '</td><td>r' + esc(p.revision) + '<small>' + esc(time(p.updatedAt)) + '</small></td><td>' + pointButtons(p) + '</td></tr>'; })) + pager(S.total, S.next);
  }
  function renderRecords() {
    if (!S.list || !S.list.items.length) return empty(S.error ? '共享记录尚未读取成功' : '当前筛选条件下没有温度记录', '登记真实温度', 'newRecord');
    return '<p class="ot-help">包含作废记录以保留痕迹；作废记录不参与累计。当前页不是全部数据，使用分页查看。</p>' + table(['测点 / 类型', '时点或区间（北京时间）', '温度 / 版本限值', '核定状态', '依据 / 备注', '修订 / 操作'], S.list.items.map(r => { const p = S.points.get(r.pointId), c = S.configs.get(r.configId); return '<tr' + (r.status === 'void' ? ' class="ot-void-row"' : '') + '><td>' + (p ? pointCell(p) : esc(r.pointId)) + '<small>' + (r.kind === 'observation' ? '时点观察 · 不累计' : '人工超温区间') + '</small></td><td>' + esc(time(r.startAt)) + (r.kind === 'interval' ? '<small>至 ' + (r.endAt == null ? '未结束（不累计）' : esc(time(r.endAt))) + '</small>' : '') + '</td><td>' + esc(degrees(r.temperatureC)) + '<small>限值 ' + esc(degrees(c && c.limitC)) + ' / v' + esc(c ? c.revision : '?') + '</small></td><td>' + (r.status === 'void' ? badge('已作废', 'warn') : r.kind === 'observation' ? badge('观察 · 不累计') : r.endAt == null ? badge('未结束 · 不累计', 'warn') : r.verified ? badge('人工核定', 'danger') : badge('未核定 · 不累计', 'warn')) + '</td><td class="ot-note-cell">' + esc(r.note || '—') + '</td><td>r' + esc(r.revision) + '<div class="ot-row-actions">' + (r.status !== 'void' ? action('更正', 'editRecord', r.id) + action('作废', 'void', r.id) : '') + action('历史', 'historyRecord', r.id) + '</div></td></tr>'; })) + pager(S.total, S.next);
  }
  function renderContent() {
    timeline = null; timelineSelection = null;
    if (!S.root) return;
    const content = S.root.querySelector('#ot-content');
    const expanded = new Set(Array.from(content.querySelectorAll('details[data-backup][open]'), el => el.dataset.backup));
    content.innerHTML = !core() ? empty('等待核心校验模块') : S.tab === 'analysis' ? renderAnalysis() : S.tab === 'points' ? renderPoints() : renderRecords();
    content.querySelectorAll('details[data-backup]').forEach(el => { el.open = expanded.has(el.dataset.backup); });
  }
  function blankRegion(sys, comp) { const r = {}; REGION_KEYS.forEach(k => { r[k] = null; }); r.sys = sys || ''; r.comp = comp || ''; return r; }
  function openDraft(type, entity) {
    if (!core()) { renderSync(); return; }
    if (S.saving) return;
    if (S.import) S.import = null;
    if ((S.draft || S.storedDraft) && !window.confirm('将替换当前未共享草稿。是否继续？')) return;
    const d = { version: 1, type, entityId: uid(), data: {}, point: null, original: null, pending: null };
    if (type === 'point') d.data = { mode: 'single', unit: S.filters.unit, tag: '', name: '', measurementType: 'tube_wall', location: '', panel: '', commissionedAt: '', namePrefix: '', seqStart: '', seqEnd: '' };
    if (type === 'editPoint') { d.point = clone(entity); d.data = { name: entity.name, location: entity.location || '', panel: entity.panel || '', commissionedAt: dateValue(entity.commissionedAt), active: entity.active !== false, reason: '' }; }
    if (type === 'config') { d.point = clone(entity); d.data = { effectiveFrom: '', limitC: '', limitBasis: '', mappingConfirmed: false, mappingBasis: '', regions: [], reason: '', confirmBasis: false }; }
    if (type === 'record' || type === 'void') {
      const record = entity && entity.kind ? entity : null;
      const point = record ? S.points.get(record.pointId) : entity && entity.id ? entity : S.points.get(S.filters.pointId);
      d.point = point ? clone(point) : null; d.original = record ? clone(record) : null;
      d.data = { pointId: record ? record.pointId : point ? point.id : '', kind: record ? record.kind : 'observation', startAt: record ? core().toInputTime(record.startAt) : '', endAt: record && record.endAt != null ? core().toInputTime(record.endAt) : '', temperatureC: record ? String(record.temperatureC) : '', verified: record ? record.verified : false, note: record ? record.note : '', reason: '' };
    }
    S.draft = d; S.formErrors = []; S.conflict = null; S.preview = null; persist(); renderForm();
    const el = S.root.querySelector('#ot-composer'); if (el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const first = el.querySelector('input:not([disabled]),select:not([disabled]),textarea'); if (first) first.focus({ preventScroll: true });
  }
  function renderPointForm(d) {
    const v = d.data;
    if (d.type === 'editPoint') return '<p class="ot-help">' + esc(d.point.unit) + '# · ' + esc(d.point.tag) + ' · ' + esc(TYPES[d.point.measurementType]) + '（机组和测量类型不可改；已有配置后 DCS Tag 作为终身身份不可改）</p><div class="ot-form-grid">' + field('名称', input('name', v.name, 'text', 'required maxlength="120"')) + field('位置', input('location', v.location, 'text', 'maxlength="240"')) + field('管屏（可空）', input('panel', v.panel, 'text', 'maxlength="100" placeholder="检修时现场确认后补填"')) + field('投产日期（可空）', input('commissionedAt', v.commissionedAt, 'date'), '用于“投产以来”累计；留空则从最早登记记录起算并标注。') + '</div><label class="ot-check"><input name="active" type="checkbox"' + checked(v.active) + '>启用测点（停用保留全部记录与历史）</label>' + field('编辑原因（必填）', textarea('reason', v.reason, 'required maxlength="1000"'));
    return '<div class="ot-form-grid">' + field('创建方式', '<select name="mode">' + option('single', '单个测点', v.mode) + option('batch', '按名称序号批量创建', v.mode) + '</select>') + field('机组（必选单机组）', '<select name="unit" required>' + option('', '请选择机组', v.unit) + option('1', '1# 机组', v.unit) + option('2', '2# 机组', v.unit) + '</select>') + field('测量类型（创建后不可改）', '<select name="measurementType">' + Object.keys(TYPES).map(key => option(key, TYPES[key], v.measurementType)).join('') + '</select>') + (v.mode === 'batch' ? field('名称前缀', input('namePrefix', v.namePrefix, 'text', 'required maxlength="110" placeholder="如：低过出口集箱"')) + field('开始序号', input('seqStart', v.seqStart, 'number', 'required min="1" step="1"')) + field('结束序号', input('seqEnd', v.seqEnd, 'number', 'required min="1" step="1"')) : field('名称', input('name', v.name, 'text', 'required maxlength="120"')) + field('编号 / DCS Tag', input('tag', v.tag, 'text', 'maxlength="120"'), '可空；由服务端产生内部编号，不猜测 DCS Tag。')) + field('位置', input('location', v.location, 'text', 'maxlength="240"')) + (v.mode === 'batch' ? '' : field('管屏（可空）', input('panel', v.panel, 'text', 'maxlength="100" placeholder="暂不确定可留空，检修时补填"')) + field('投产日期（可空）', input('commissionedAt', v.commissionedAt, 'date'), '用于“投产以来”累计；留空则从最早登记记录起算并标注。')) + '</div><div class="ot-caution">' + (v.mode === 'batch' ? '批量最多 100 个，使用名称前缀 + 序号；编号由服务端生成，投产日期请在逐点编辑中补填。' : '') + '创建只登记测点，不自动建立真实区域、映射、限值或温度数值。保存后可逐点配置区域/限值；管屏可留空，待机组检修时现场确认。</div>';
  }
  function rangeValues(pair) { if (!pair) return []; return Array.from({ length: pair[1] - pair[0] + 1 }, (_, i) => pair[0] + i); }
  function regionField(index, key, label, html, help) { return field(label, html.replace('<select', '<select data-region="' + index + '" data-key="' + key + '"').replace('<input', '<input data-region="' + index + '" data-key="' + key + '"'), help); }
  function regionMulti(index, key, label, values, value) {
    return regionField(index, key, label, '<select multiple size="3" aria-label="' + esc(label) + '">' + '<option value=""' + (value === null ? ' selected' : '') + '>全部（null）</option>' + values.map(v => '<option value="' + esc(v) + '"' + (Array.isArray(value) && value.map(String).includes(String(v)) ? ' selected' : '') + '>' + esc(v) + '</option>').join('') + '</select>', '选“全部”则忽略其他选项；可 Ctrl / Command 多选。');
  }
  function renderRegion(r, index) {
    const all = matrix(), candidates = all.filter(row => row.sys === r.sys && row.comp === r.comp), rows = candidates.filter(row => !r.wall || row.pos === r.wall);
    const has = key => rows.some(row => !!row[key]);
    let html = '<fieldset class="ot-region"><legend>区域 ' + (index + 1) + '</legend><div class="ot-region-actions">' + action('删除本区域', 'removeRegion', index) + (r.sys ? action('查看受热面图纸', 'drawings', r.sys) : '') + '</div><div class="ot-form-grid">';
    html += regionField(index, 'sys', '系统 / 受热面', '<select required>' + option('', '请选择系统', r.sys) + unique(all.map(row => row.sys)).map(sys => option(sys, systemLabel(sys) + ' · ' + sys, r.sys)).join('') + '</select>');
    html += regionField(index, 'comp', '矩阵部件', '<select required>' + option('', '请选择矩阵支持的部件', r.comp) + unique(all.filter(row => row.sys === r.sys).map(row => row.comp)).map(comp => { const row = all.find(row => row.sys === r.sys && row.comp === comp); return option(comp, comp + ' · ' + row.name.replace(/[-（].*/, ''), r.comp); }).join('') + '</select>');
    if (candidates.some(row => row.pos)) html += regionField(index, 'wall', '墙位', '<select>' + option('', '全部墙位（null）', r.wall || '') + candidates.filter(row => row.pos).map(row => option(row.pos, row.name + ' · ' + row.pos, r.wall)).join('') + '</select>');
    if (has('spaces')) html += regionMulti(index, 'spaces', '空间集合', unique(rows.flatMap(row => rangeValues(row.spaces))), r.spaces);
    [['pMax', 'posFrom', 'posTo', '排 / 屏'], ['p2Max', 'pos2From', 'pos2To', '小屏'], ['tMax', 'tubeFrom', 'tubeTo', '管 / 回路']].forEach(([maxKey, from, to, title]) => { if (!has(maxKey)) return; const max = Math.min(...rows.filter(row => row[maxKey]).map(row => row[maxKey])); const direction = maxKey === 'pMax' ? (rows[0].posLetters || [])[0] : maxKey === 'p2Max' ? (rows[0].pos2Letters || [])[0] : ''; html += regionField(index, from, title + '开始' + (direction ? '（规范 ' + direction + '）' : ''), input('', r[from], 'number', 'step="1" min="1" max="' + max + '" placeholder="全部"'), '留空为全部下界；支持 1–' + max); html += regionField(index, to, title + '结束', input('', r[to], 'number', 'step="1" min="1" max="' + max + '" placeholder="全部"'), '留空为全部上界'); });
    if (has('dirs')) html += regionMulti(index, 'dirs', '规范方向（不是现场反向编号）', unique(rows.flatMap(row => row.dirs ? row.loopPairing ? row.dirs : row.dirs.slice(0, 1) : [])), r.dirs);
    if (rows.length) html += regionMulti(index, 'parts', '部位：Q 管子 / W 弯头', ['Q', 'W'], r.parts);
    if (has('corners')) html += regionMulti(index, 'corners', '燃烧器角', unique(rows.flatMap(row => rangeValues(row.corners))), r.corners);
    if (has('layers')) html += regionMulti(index, 'layers', '燃烧器层', unique(rows.flatMap(row => row.layers || [])), r.layers);
    if (has('nozzles')) html += regionMulti(index, 'nozzles', '燃烧器喷口', unique(rows.flatMap(row => rangeValues(row.nozzles))), r.nozzles);
    html += '</div><p class="ot-help">仅矩阵已确认范围可选。null 明确表示全部；排/屏按规范方向编号，非悬挂反向先换算；悬挂 F/B 分腿、W 归 F。现场待核范围不能当作已确认映射。</p></fieldset>';
    return html;
  }
  function renderConfigForm(d) {
    const v = d.data;
    return '<p><strong>' + esc(d.point.unit + '# · ' + d.point.name) + '</strong> · 本次新增不可变版本，旧版本保留。</p><div class="ot-form-grid">' + field('实际生效时间（北京时间，必填）', input('effectiveFrom', v.effectiveFrom, 'datetime-local', 'required step="1"'), '补历史记录需选择此前有依据的真实生效时间；不默认回填，不可跨越已登记记录。') + field('温度限值 ℃（可空）', input('limitC', v.limitC, 'number', 'step="any" placeholder="未配置，不代表 0"')) + field('限值依据（有值时必填）', textarea('limitBasis', v.limitBasis, 'maxlength="2000" placeholder="技术文件 / 页码 / 批准记录等"')) + field('映射依据（确认映射时必填）', textarea('mappingBasis', v.mappingBasis, 'maxlength="2000" placeholder="图纸编号、测点清单、现场核实依据等"')) + '</div><label class="ot-check"><input type="checkbox" name="mappingConfirmed"' + checked(v.mappingConfirmed) + '>已依据资料确认测点与以下区域对应（默认不确认）</label><div id="ot-regions">' + v.regions.map(renderRegion).join('') + '</div><div class="ot-actions">' + action('添加结构化区域', 'addRegion') + action('校验并预览命中范围', 'previewRegions', null, 'btn-primary') + '</div><div id="ot-region-preview" class="ot-region-preview"></div>' + field('新增版本原因（必填）', textarea('reason', v.reason, 'required maxlength="1000"')) + '<label class="ot-check"><input type="checkbox" name="confirmBasis"' + checked(v.confirmBasis) + '>保存前已核对生效时间、区域预览与限值 / 映射依据，不凭名称推断。</label><p class="ot-help">本机预检之外，服务端会以完整历史再次校验跨版本边界；历史记录不会被静默重分配。</p>';
  }
  function renderRecordForm(d) {
    const v = d.data;
    if (d.type === 'void') return '<div class="ot-caution">作废而不删除，记录及所有修订仍可审计。' + esc(time(d.original.startAt)) + ' · ' + esc(degrees(d.original.temperatureC)) + '</div>' + field('作废原因（必填）', textarea('reason', v.reason, 'required maxlength="1000"'));
    return '<div class="ot-form-grid">' + field('已登记测点', '<select name="pointId" required' + (d.original ? ' disabled' : '') + '>' + pointOptions(v.pointId, '', !d.original) + '</select>', '未列出的测点可在筛选区继续加载选项；停用点不能新增记录。') + field('记录类型', '<select name="kind">' + option('observation', '时点观察（不累计）', v.kind) + option('interval', '人工核定超温区间', v.kind) + '</select>') + field(v.kind === 'observation' ? '观察时点（北京时间）' : '区间开始（北京时间）', input('startAt', v.startAt, 'datetime-local', 'required step="1"')) + (v.kind === 'interval' ? field('区间结束（北京时间，可空）', input('endAt', v.endAt, 'datetime-local', 'step="1"'), '未结束只登记状态，不累计持续时长。') : '') + field(v.kind === 'observation' ? '观察温度 ℃' : '区间最高温度 ℃', input('temperatureC', v.temperatureC, 'number', 'required step="any"')) + '</div><div id="ot-record-context" class="ot-caution"></div>' + (v.kind === 'interval' ? '<label class="ot-check"><input type="checkbox" name="verified"' + checked(v.verified) + '>整个区间均经人工核定超温，而不只是记录了一个峰值（已结束区间必选）</label>' : '<p class="ot-help">观察只证明该时点的温度，不据此推算任何超温时长。</p>') + field(v.kind === 'interval' ? '核定依据 / 备注（区间必填）' : '备注', textarea('note', v.note, (v.kind === 'interval' ? 'required ' : '') + 'maxlength="4000"')) + (d.original ? field('更正原因（必填）', textarea('reason', v.reason, 'required maxlength="1000"')) : '');
  }
  /* ---------- 导入：基础测点台账 / 月度超温报表 ---------- */
  function importCore() { return window.BTOvertemperatureImport; }
  function delimiterFor(text) {
    const first = String(text || '').split(/\r?\n/, 1)[0] || '';
    return (first.match(/\t/g) || []).length > (first.match(/,/g) || []).length ? '\t' : ',';
  }
  function parseDelimited(text) {
    const source = String(text || '').replace(/^\uFEFF/, ''), delimiter = delimiterFor(source);
    const rows = []; let row = [], cell = '', quoted = false;
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      if (quoted) {
        if (ch === '"') { if (source[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false; }
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === delimiter) { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); if (row.some(value => String(value).trim() !== '')) rows.push(row); row = []; cell = ''; }
      else if (ch !== '\r') cell += ch;
    }
    row.push(cell);
    if (row.some(value => String(value).trim() !== '')) rows.push(row);
    return rows;
  }
  async function matrixFromFile(file) {
    const name = String(file && file.name || '').toLowerCase();
    if (/\.csv$/.test(name)) {
      const buffer = await file.arrayBuffer();
      let content = new window.TextDecoder('utf-8').decode(buffer);
      if (content.includes('\uFFFD')) {
        try { content = new window.TextDecoder('gbk').decode(buffer); } catch (_) { /* 保留 UTF-8 结果 */ }
      }
      return parseDelimited(content);
    }
    if (!window.BTLazy) throw fail('表格解析组件未加载，请刷新页面');
    await window.BTLazy.ensure('xlsx');
    if (!window.XLSX) throw fail('表格解析组件未加载，请刷新页面');
    const workbook = window.XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) throw fail('文件中没有可读取的工作表');
    return window.XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' });
  }
  async function ensureAllPoints() {
    if (S.allPointsLoaded) return;
    let cursor = '';
    do {
      const data = await request('/points' + query({ limit: 100, cursor }));
      if (!Array.isArray(data.items)) throw fail('测点接口响应不完整，无法建立导入匹配');
      accept(data);
      data.items.forEach(p => { S.points.set(p.id, p); S.options.add(p.id); });
      cursor = data.nextCursor || '';
    } while (cursor);
    S.allPointsLoaded = true; S.optionsLoaded = true; S.optionTotal = S.points.size;
  }
  async function loadExistingFingerprints(items) {
    const valid = items.filter(item => Number.isSafeInteger(item.startAt) && Number.isSafeInteger(item.endAt));
    if (!valid.length) return new Set();
    const from = Math.min(...valid.map(item => item.startAt));
    const to = Math.max(...valid.map(item => item.endAt)) + 1;
    const fingerprints = new Set();
    const units = unique(valid.map(item => item.unit).filter(unit => unit === '1' || unit === '2'));
    for (const unit of units) {
      let cursor = '';
      do {
        const data = await request('/records' + query({ unit, from, to, limit: 100, cursor, includeVoid: 'true' }));
        (data.items || []).forEach(record => {
          if (record.kind === 'interval' && record.endAt != null) fingerprints.add([record.pointId, record.startAt, record.endAt, 'interval'].join('|'));
        });
        cursor = data.nextCursor || '';
      } while (cursor);
    }
    return fingerprints;
  }
  async function ensureImportCore() {
    if (importCore()) return importCore();
    if (!window.BTLazy) throw fail('导入模块尚未加载，请刷新页面后重试。');
    if (!importLoad) importLoad = window.BTLazy.ensure('overtemperature-import').finally(() => { importLoad = null; });
    await importLoad;
    if (!importCore()) throw fail('导入模块尚未加载，请刷新页面后重试。');
    return importCore();
  }
  async function startImport(kind) {
    if (!core() || S.saving) return;
    if (S.draft && !window.confirm('导入会替换当前未共享草稿。是否继续？')) return;
    const draft = S.draft, tab = S.tab;
    await ensureImportCore();
    if (S.saving || S.draft !== draft || S.tab !== tab || !active()) return;
    S.draft = null;
    S.import = { kind: kind, fileName: '', rows: null, summary: null, confirmed: false, busy: false, error: '', result: null, progress: null };
    renderForm();
    const el = S.root.querySelector('#ot-composer'); if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function importStatus(status) {
    if (status === 'duplicate') return badge('跳过', 'muted');
    if (status === 'error') return badge('需处理', 'danger');
    return '<span class="ot-badge">可导入</span>';
  }
  function importMessages(row) { return (row.messages || []).join('；'); }
  function renderImportPreview(imp) {
    const s = imp.summary || { ok: 0, duplicate: 0, error: 0, total: 0 };
    const autoRows = (imp.rows || []).filter(row => row.willCreate).length;
    const cards = [['可导入', count(s.ok), '写入共享台账'], ['跳过', count(s.duplicate), '已存在或文件内重复'], ['需处理', count(s.error), '未匹配 / 缺配置 / 数据无效']];
    if (imp.kind === 'report' && autoRows) cards.splice(1, 0, ['自动建点', count(autoRows), '未登记点位；管屏留空待确认']);
    let html = '<div class="ot-stats">' + cards.map(([label, value, help]) => '<article class="ot-stat ot-panel"><h3>' + esc(label) + '</h3><strong>' + esc(value) + '</strong><small>' + esc(help) + '</small></article>').join('') + '</div>';
    html += '<p class="ot-help">文件来源：' + esc(imp.fileName || '粘贴内容') + ' · 共 ' + count(s.total) + ' 行；下表仅显示前 50 行。</p>';
    if (s.ok > 0) html += '<label class="ot-check"><input type="checkbox" id="ot-import-confirm"' + checked(imp.confirmed) + '>' + (autoRows ? '已核对文件来源和点位；未登记点位将按报表自动建点（管屏留空，待检修确认），确认写入共享台账' : '已核对文件来源、点位匹配和限值，确认写入共享台账') + '</label>';
    html += '<div class="ot-actions">' + (s.ok > 0 ? '<button class="btn btn-primary" type="button" data-action="runImport"' + (imp.busy ? ' disabled' : '') + '>开始导入 ' + count(s.ok) + ' 条</button>' : '') + action('取消导入', 'closeImport') + '</div>';
    if (imp.progress) html += '<p class="ot-help" role="status">正在写入 ' + count(imp.progress.done) + ' / ' + count(imp.progress.total) + ' 条…</p>';
    const rows = (imp.rows || []).slice(0, 50);
    if (imp.kind === 'points') {
      return html + table(['状态', '行', '机组', 'DCS Tag', '测点名称', '类型', '投产日期', '限值 / 管屏', '说明'], rows.map(row => '<tr><td>' + importStatus(row.status) + '</td><td>' + esc(row.item.row) + '</td><td>' + esc(row.item.unit) + '#</td><td>' + esc(row.item.tag) + '</td><td>' + esc(row.item.name) + '</td><td>' + esc(TYPES[row.item.measurementType] || row.item.measurementType) + '</td><td>' + esc(finite(row.item.commissionedAt) ? dateValue(row.item.commissionedAt) : '—') + '</td><td>' + esc(degrees(row.item.limitC)) + '<small>' + esc(row.item.panel || '管屏待确认') + '</small></td><td>' + esc(importMessages(row)) + '</td></tr>'));
    }
    return html + table(['状态', '行', '点位', '开始', '结束', '最值', '限值 / 管屏', '说明'], rows.map(row => '<tr><td>' + (row.willCreate ? badge('自动建点', 'warn') : importStatus(row.status)) + '</td><td>' + esc(row.item.row) + '</td><td>' + esc(row.item.tag) + '<small>' + esc(row.item.name) + '</small></td><td>' + esc(time(row.item.startAt)) + '</td><td>' + esc(time(row.item.endAt)) + '</td><td>' + esc(degrees(row.item.temperatureC)) + '</td><td>' + esc(degrees(row.item.limitC)) + '<small>' + (row.willCreate ? '管屏待确认' : '已登记测点') + '</small></td><td>' + esc(importMessages(row) || (row.willCreate ? '未登记点位，导入时自动建点' : '')) + '</td></tr>'));
  }
  function renderImportResult(imp) {
    const r = imp.result;
    let html = '<div class="ot-alert"><strong>导入完成</strong> 已导入 ' + count(r.created) + ' 条；跳过 ' + count(r.skipped) + ' 条；失败 ' + count((r.failed || []).length) + ' 条。' + (r.createdPoints ? ' 自动建点 ' + count(r.createdPoints) + ' 个（管屏留空，待检修确认）。' : '') + '</div>';
    if (r.failed && r.failed.length) html += '<div class="ot-alert"><ul>' + r.failed.map(item => '<li>行 ' + esc(item.row || '—') + '：' + esc(item.message) + '</li>').join('') + '</ul></div>';
    return html + '<div class="ot-actions">' + action('关闭导入', 'closeImport') + action('刷新共享数据', 'refresh') + '</div>';
  }
  function renderImport() {
    const host = S.root && S.root.querySelector('#ot-composer'), imp = S.import;
    if (!host) return;
    if (!imp) { if (!S.draft) host.innerHTML = ''; return; }
    const isPoints = imp.kind === 'points';
    const title = isPoints ? '导入基础测点台账' : '导入月度超温报表';
    let html = '<section class="ot-panel ot-composer" aria-label="' + title + '"><div class="ot-section-head"><h3>' + title + '</h3>' + action('关闭导入', 'closeImport') + '</div>';
    html += '<p class="ot-help">' + (isPoints
      ? '支持 CSV / XLS / XLSX。按“机组 + DCS Tag”建点；已有 Tag 跳过，不覆盖；限值写入新配置（基线生效时间 2000-01-01），映射保持待确认。'
      : '支持 DCS 月报 .xls / .xlsx / CSV。按“点位”匹配已登记测点；未登记点位自动建点（管屏留空，待检修确认），预览确认后才写入，相同区间自动跳过。') + '</p>';
    if (!imp.rows && !imp.result) {
      html += '<div class="ot-form-grid">' + field('选择文件', '<input id="ot-import-file" type="file" accept=".csv,.xls,.xlsx"' + (imp.busy ? ' disabled' : '') + '>', isPoints ? '列：机组、DCS Tag、测点名称、测量类型、安装位置、温度限值(℃)、限值依据' : '列：点位、描述、限值、最值、开始时间、结束时间、总时长(秒)') + field('或粘贴 CSV', '<textarea id="ot-import-text" rows="6" placeholder="' + esc(isPoints ? '机组,DCS Tag,测点名称,测量类型,安装位置,温度限值(℃),限值依据' : '点位,描述,限值,最值,开始时间,结束时间,总时长(秒)') + '"></textarea>') + '</div>';
      html += '<div class="ot-actions">' + action('解析粘贴内容', 'parseImportText', null, 'btn-primary') + (imp.busy ? '<span class="ot-help" role="status">正在读取文件…</span>' : '') + '</div>';
    } else if (imp.result) {
      html += renderImportResult(imp);
    } else {
      html += renderImportPreview(imp);
    }
    if (imp.error) html += '<div class="ot-alert">' + esc(imp.error) + '</div>';
    host.innerHTML = html + '</section>';
  }
  async function buildImportPreview(matrix, fileName) {
    const imp = S.import;
    if (!imp) throw fail('导入模块不可用，请刷新页面');
    const api = await ensureImportCore();
    await ensureAllPoints();
    if (imp.kind === 'points') {
      const parsed = api.normalizePointMatrix(matrix, core().parseTime);
      const existing = new Set(knownPoints().map(p => p.unit + '|' + String(p.tag || '').toUpperCase()));
      const evaluated = api.evaluatePoints(parsed.items, existing);
      imp.rows = evaluated.rows; imp.summary = evaluated.summary;
    } else {
      const parsed = api.normalizeReportMatrix(matrix, core().parseTime);
      const existing = await loadExistingFingerprints(parsed.items);
      const pointsByTag = {};
      knownPoints().forEach(p => { pointsByTag[p.unit + '|' + String(p.tag || '').toUpperCase()] = p; });
      const evaluated = api.evaluateReport(parsed.items, { core: core(), now: now(), pointsByTag, configsFor, existing, autoCreate: true });
      imp.rows = evaluated.rows; imp.summary = evaluated.summary;
    }
    imp.fileName = fileName || '粘贴内容';
    imp.confirmed = false; imp.progress = null; imp.error = '';
  }
  async function loadImportFile(file) {
    const imp = S.import; if (!imp || !file) return;
    imp.busy = true; imp.error = ''; imp.result = null; renderForm();
    try { await buildImportPreview(await matrixFromFile(file), file.name); }
    catch (e) { imp.error = e.message || String(e); }
    finally { imp.busy = false; renderForm(); }
  }
  async function parseImportText() {
    const imp = S.import; if (!imp) return;
    const el = S.root.querySelector('#ot-import-text');
    const raw = el ? el.value : '';
    if (!String(raw).trim()) { imp.error = '请先粘贴 CSV 内容，或选择文件'; renderForm(); return; }
    imp.busy = true; imp.error = ''; imp.result = null; renderForm();
    try { await buildImportPreview(parseDelimited(raw), '粘贴内容'); }
    catch (e) { imp.error = e.message || String(e); }
    finally { imp.busy = false; renderForm(); }
  }
  async function importPoints(imp, summary) {
    const api = importCore(), items = imp.rows.filter(row => row.importable).map(row => row.item);
    let created = 0; const failed = [];
    for (let offset = 0; offset < items.length; offset += 100) {
      const chunk = items.slice(offset, offset + 100);
      const points = chunk.map(item => {
        const point = { unit: item.unit, tag: item.tag, name: item.name, measurementType: item.measurementType, location: item.location, panel: item.panel || '', active: item.active };
        if (item.commissionedAt !== null && item.commissionedAt !== undefined) point.commissionedAt = item.commissionedAt;
        if (item.limitC !== null) point.config = { effectiveFrom: core().parseTime('2000-01-01T00:00:00'), regions: [], mappingConfirmed: false, mappingBasis: '', limitC: item.limitC, limitBasis: item.limitBasis };
        return point;
      });
      const body = { points: points, reason: '导入基础温度测点台账：' + (imp.fileName || '文件') };
      const requestId = api.stableId('imp', [JSON.stringify(body)]);
      try {
        const result = await request('/points', { method: 'POST', body: Object.assign({ requestId }, body) });
        created += (result.items || []).length;
      } catch (e) {
        failed.push({ row: chunk.map(item => item.row).join(','), message: e.message });
      }
    }
    return { created, skipped: summary.duplicate, failed };
  }
  async function importRecords(imp, summary) {
    const api = importCore(), rows = imp.rows.filter(row => row.importable);
    let created = 0, skipped = summary.duplicate, createdPoints = 0; const failed = [];
    const createGroups = new Map();
    rows.filter(row => row.willCreate).forEach(row => {
      const key = row.item.unit + '|' + String(row.item.tag || '').toUpperCase();
      if (!createGroups.has(key)) createGroups.set(key, { item: row.item, point: row.draftPoint, rows: [] });
      createGroups.get(key).rows.push(row);
    });
    if (createGroups.size) {
      const groups = Array.from(createGroups.values());
      imp.progress = { done: 0, total: groups.length, phase: '自动建点' };
      for (let offset = 0; offset < groups.length; offset += 100) {
        const chunk = groups.slice(offset, offset + 100);
        const points = chunk.map(group => ({
          unit: group.point.unit, tag: group.point.tag, name: group.point.name,
          measurementType: group.point.measurementType, location: '', panel: '', active: true,
          config: {
            effectiveFrom: core().parseTime('2000-01-01T00:00:00'), regions: [], mappingConfirmed: false, mappingBasis: '',
            limitC: group.item.limitC, limitBasis: '月度超温报表限值（待定值单复核）'
          }
        }));
        const body = { points: points, reason: '导入月度超温报表自动建点（管屏留空待确认）：' + (imp.fileName || '文件') };
        const requestId = api.stableId('imp', [JSON.stringify(body)]);
        try {
          const result = await request('/points', { method: 'POST', body: Object.assign({ requestId }, body) });
          const pointsByTag = new Map((result.items || []).map(point => [point.unit + '|' + String(point.tag || '').toUpperCase(), point]));
          const configsByPoint = new Map((result.configs || []).map(config => [config.pointId, config]));
          chunk.forEach(group => {
            const key = group.item.unit + '|' + String(group.item.tag || '').toUpperCase();
            const point = pointsByTag.get(key), config = point ? configsByPoint.get(point.id) : null;
            if (!point || !config) {
              group.rows.forEach(row => { row.importable = false; failed.push({ row: row.item.row, message: '自动建点响应缺少测点或限值配置' }); });
              return;
            }
            createdPoints += 1;
            group.rows.forEach(row => { row.point = point; row.config = config; });
          });
        } catch (e) {
          chunk.forEach(group => group.rows.forEach(row => { row.importable = false; failed.push({ row: row.item.row, message: '自动建点失败：' + e.message }); }));
        }
      }
    }
    imp.progress = { done: 0, total: rows.length, phase: '写入记录' };
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row.importable || !row.point || !row.config) continue;
      const record = api.recordFrom(row.item, row.point, row.config, imp.fileName);
      const body = { record: record };
      const requestId = api.stableId('imp', [JSON.stringify(body)]);
      try {
        const result = await request('/records', { method: 'POST', body: Object.assign({ requestId }, body) });
        if (result.item) S.records.set(result.item.id, result.item);
        created += 1;
      } catch (e) {
        if (e.status === 409 && (!e.details || e.details.code === 'RECORD_EXISTS')) skipped += 1;
        else failed.push({ row: row.item.row, message: e.message });
      }
      imp.progress.done = i + 1;
      if (i % 5 === 4) renderForm();
    }
    return { created, skipped, createdPoints, failed };
  }
  async function runImport() {
    const imp = S.import;
    if (!imp || !imp.rows || imp.busy) return;
    if (!imp.confirmed) { imp.error = '请先勾选“已核对文件来源和点位”'; renderForm(); return; }
    if (!imp.summary || imp.summary.ok < 1) { imp.error = '没有可导入的数据'; renderForm(); return; }
    const summary = imp.summary;
    imp.busy = true; imp.error = ''; renderForm();
    try {
      imp.result = imp.kind === 'points' ? await importPoints(imp, summary) : await importRecords(imp, summary);
      imp.rows = null; imp.summary = null; imp.confirmed = false; imp.progress = null;
      S.allPointsLoaded = false; S.optionsLoaded = false;
      window.dispatchEvent(new window.CustomEvent('bt-temperature-changed', { detail: { entity: 'import', kind: imp.kind } }));
      resetPage();
      await refresh({ force: true, invalidateOptions: true });
    } catch (e) {
      imp.error = e.message || String(e);
    } finally {
      imp.busy = false; renderForm(); renderSync();
    }
  }
  function renderForm() {
    if (!S.root) return;
    if (S.import) { renderImport(); return; }
    const host = S.root.querySelector('#ot-composer'), d = S.draft;
    if (!d) { host.innerHTML = ''; return; }
    const title = { point: '登记测点', editPoint: '编辑测点', config: '新增配置版本', record: d.original ? '更正温度记录' : '登记温度记录', void: '作废记录（保留历史）' }[d.type];
    host.innerHTML = '<section class="ot-panel ot-composer" aria-label="' + title + '"><div class="ot-section-head"><h3>' + title + '</h3>' + action('收起并保留草稿', 'closeDraft') + '</div><div id="ot-form-errors" role="alert"></div><form id="ot-entry-form" novalidate><fieldset class="ot-form-body" data-form-body' + (S.saving ? ' disabled' : '') + '>' + (d.type === 'point' || d.type === 'editPoint' ? renderPointForm(d) : d.type === 'config' ? renderConfigForm(d) : renderRecordForm(d)) + '<div class="ot-form-footer"><button class="btn btn-primary" type="submit">' + (S.saving ? '正在提交共享服务…' : d.type === 'void' ? '提交作废并留痕' : '保存到共享服务') + '</button>' + action('丢弃草稿', 'discard') + '<small>只有服务端确认成功后才清草稿、刷新统计。</small></div></fieldset></form></section>';
    renderFormErrors(); if (d.type === 'config') renderPreview(); if (d.type === 'record') renderRecordContext();
  }
  function renderFormErrors() {
    const el = S.root && S.root.querySelector('#ot-form-errors'); if (!el) return;
    el.innerHTML = (S.formErrors.length ? '<div class="ot-alert"><strong>尚未保存到共享服务</strong><ul>' + S.formErrors.map(e => '<li>' + esc(errorText(e)) + '</li>').join('') + '</ul></div>' : '') + (S.conflict ? '<details class="ot-conflict" open><summary>远端当前版本（本地表单未覆盖）</summary><pre>' + esc(JSON.stringify(S.conflict, null, 2)) + '</pre><p>不得盲目重试覆盖；先读取远端，重新核对原因与内容，再保存新修订。</p>' + action('显式读取远端版本', 'loadRemote') + '</details>' : '');
  }
  function buildRecord(d) {
    const v = d.data, startAt = core().parseTime(v.startAt), c = core().resolveConfig(configsFor(v.pointId), v.pointId, startAt);
    return { id: d.original ? d.original.id : d.entityId, pointId: v.pointId, configId: c ? c.id : '', kind: v.kind, startAt, endAt: v.kind === 'interval' && v.endAt ? core().parseTime(v.endAt) : null, temperatureC: blank(v.temperatureC) ? null : Number(v.temperatureC), verified: v.kind === 'interval' && v.verified === true, note: String(v.note || '').trim(), status: 'active', revision: d.original ? d.original.revision + 1 : 1 };
  }
  function renderRecordContext() {
    const el = S.root && S.root.querySelector('#ot-record-context'), d = S.draft;
    if (!el || !d || d.type !== 'record') return;
    const r = buildRecord(d), point = S.points.get(r.pointId) || d.point, c = r.configId && S.configs.get(r.configId);
    if (!point || r.startAt === null) { el.textContent = '选择测点并填写真实时点 / 开始时间后，按当时生效的配置自动选版本。'; return; }
    if (!c) { el.innerHTML = '该开始时间没有唯一有效配置。请先配置真实生效时间，不能以当前限值追溯替代。 ' + action('查看测点配置历史', 'historyPoint', point.id); return; }
    const end = typeof core().getConfigEffectiveTo === 'function' ? core().getConfigEffectiveTo(c, configsFor(point.id)) : null;
    const validation = core().validateRecord(r, point, configsFor(point.id), now());
    el.innerHTML = '<strong>采用版本 v' + esc(c.revision) + '</strong> · 限值 ' + esc(degrees(c.limitC)) + '<small>生效 ' + esc(time(c.effectiveFrom)) + (end == null ? ' 起，暂无下一版本' : ' 至 ' + esc(time(end)) + '（不含）') + '</small><small>限值依据：' + esc(c.limitBasis || '未配置') + '</small><small>映射：' + (c.mappingConfirmed ? '已确认 · ' + esc(c.mappingBasis) : '待确认，不作为管段已映射证据') + '；区域 ' + esc((c.regions || []).length) + ' 条</small>' + (validation.ok ? '' : '<ul>' + validation.errors.map(e => '<li>' + esc(errorText(e)) + '</li>').join('') + '</ul>');
  }
  function regionValue(r) {
    const result = clone(r); NUM_KEYS.forEach(key => { result[key] = blank(result[key]) ? null : Number(result[key]); });
    ARRAY_KEYS.forEach(key => { if (result[key] == null) result[key] = null; });
    return result;
  }
  function previewRegions(d) {
    const entries = [], set = new Set(), errors = [], values = [];
    (d.data.regions || []).forEach((raw, i) => {
      const valid = core().validateRegion(regionValue(raw), matrix());
      if (!valid.ok) { errors.push('区域 ' + (i + 1) + '：' + valid.errors.map(errorText).join('；')); entries.push({ errors: valid.errors }); return; }
      const expanded = core().expandRegion(valid.value, d.point.unit, matrix(), 100000);
      if (expanded.codes.length !== expanded.count) errors.push('区域 ' + (i + 1) + ' 过大，无法完整去重；请缩小范围');
      expanded.codes.forEach(code => set.add(code)); values.push(valid.value); entries.push({ count: expanded.count, codes: expanded.codes.slice(0, 12) });
    });
    return { ok: !errors.length, errors, values, entries, count: set.size, codes: Array.from(set).slice(0, 20) };
  }
  function codeLinks(codes) { return '<div class="ot-code-list">' + codes.map(code => '<button type="button" class="ot-code" data-action="tube" data-id="' + esc(code) + '">' + esc(code) + '</button>').join('') + '</div>'; }
  function renderPreview() {
    const el = S.root && S.root.querySelector('#ot-region-preview'); if (!el) return;
    const p = S.preview;
    el.innerHTML = !p ? '<p class="ot-help">新增或修改区域后，请重新预览再确认依据。未添加区域时为待映射。</p>' : p.entries.map((entry, i) => '<div><strong>区域 ' + (i + 1) + '：' + (entry.errors ? '校验未通过' : count(entry.count) + ' 个规范码') + '</strong>' + (entry.errors ? '<p class="ot-warning">' + esc(entry.errors.map(errorText).join('；')) + '</p>' : codeLinks(entry.codes)) + '</div>').join('') + '<div class="ot-preview-total"><strong>' + (p.ok ? '所有区域去重总命中：' + count(p.count) : '尚不能确认总命中数量') + '</strong><small>按规范管子 / 弯头身份统计，不包含未确认现场位置；仅展示前若干码。</small>' + codeLinks(p.codes) + '</div>';
  }
  function changed() { if (S.draft) { S.draft.pending = null; S.formErrors = []; S.conflict = null; persist(); renderFormErrors(); } }
  function captureInput(target, isChange) {
    if (!S.draft || S.saving || !target.closest('#ot-entry-form')) return;
    const d = S.draft, v = d.data;
    if (target.dataset.region !== undefined) {
      const index = Number(target.dataset.region), key = target.dataset.key, r = v.regions[index]; if (!r || !REGION_KEYS.includes(key)) return;
      let value = target.value;
      if (ARRAY_KEYS.includes(key)) { const values = Array.from(target.selectedOptions).map(o => o.value); value = !values.length || values.includes('') ? null : values.map(value => ['spaces', 'corners', 'nozzles'].includes(key) ? Number(value) : value); }
      else if (key === 'wall') value = value || null;
      r[key] = value;
      if (key === 'sys') v.regions[index] = blankRegion(value, '');
      if (key === 'comp') v.regions[index] = blankRegion(r.sys, value);
      if (key === 'wall') r.dirs = null;
      v.confirmBasis = false; S.preview = null; changed();
      if (isChange && ['sys', 'comp', 'wall'].includes(key)) renderForm(); else { const ack = S.root.querySelector('[name="confirmBasis"]'); if (ack) ack.checked = false; renderPreview(); }
      return;
    }
    const name = target.name; if (!name || !Object.prototype.hasOwnProperty.call(v, name)) return;
    v[name] = target.type === 'checkbox' ? target.checked : target.value;
    if (d.type === 'config' && name !== 'confirmBasis' && name !== 'reason') { v.confirmBasis = false; const ack = S.root.querySelector('[name="confirmBasis"]'); if (ack) ack.checked = false; }
    if (d.type === 'record' && name === 'pointId') d.point = S.points.has(v.pointId) ? clone(S.points.get(v.pointId)) : null;
    changed();
    if (isChange && (name === 'mode' || name === 'kind')) renderForm(); else if (d.type === 'record') renderRecordContext();
  }
  function onInput(event) { if (event.target.tagName === 'SELECT' || event.target.type === 'checkbox') return; captureInput(event.target, false); }
  function onChange(event) {
    const pointId = event.target.dataset?.timePoint;
    if (pointId && timeline && S.summary && !S.busy) {
      if (event.target.checked) hiddenTimelinePoints.delete(pointId); else hiddenTimelinePoints.add(pointId);
      timelineSelection = null; timeline = currentTimeline(S.summary.byPoint);
      S.root.querySelector('#ot-time-view').innerHTML = renderTimeline(timeline);
      return;
    }
    if (event.target.id === 'ot-import-file') {
      const file = event.target.files && event.target.files[0];
      if (file) loadImportFile(file);
      return;
    }
    if (event.target.id === 'ot-import-confirm') {
      if (S.import) S.import.confirmed = event.target.checked;
      return;
    }
    captureInput(event.target, true);
  }
  function buildSubmission(d) {
    const v = d.data, errors = [];
    if (d.type === 'point') {
      if (!['1', '2'].includes(v.unit)) errors.push('机组必须选择 1# 或 2#，不能选全厂');
      if (!Object.prototype.hasOwnProperty.call(TYPES, v.measurementType)) errors.push('请选择有效测量类型');
      let names = [];
      const commissionedAt = blank(v.commissionedAt) ? null : dateEpoch(v.commissionedAt);
      if (!blank(v.commissionedAt) && commissionedAt === null) errors.push('投产日期无效，请使用公历日期');
      else if (commissionedAt !== null && commissionedAt > now()) errors.push('投产日期不能填写未来时间');
      if (v.mode === 'batch') {
        const start = Number(v.seqStart), end = Number(v.seqEnd);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start + 1 > 100) errors.push('批量起止必须为正整数，结束不早于开始，单次最多 100 个');
        if (!String(v.namePrefix).trim()) errors.push('批量名称前缀不能为空');
        if (!errors.length) names = Array.from({ length: end - start + 1 }, (_, i) => v.namePrefix.trim() + (start + i));
      } else { if (!String(v.name).trim()) errors.push('名称不能为空'); names = [String(v.name).trim()]; }
      if (errors.length) return { errors };
      return { method: 'POST', path: '/points', body: { points: names.map(name => Object.assign({ unit: v.unit, name, tag: v.mode === 'batch' ? '' : String(v.tag || '').trim(), measurementType: v.measurementType, location: String(v.location || '').trim(), panel: v.mode === 'batch' ? '' : String(v.panel || '').trim(), active: true }, v.mode !== 'batch' && commissionedAt !== null ? { commissionedAt } : {})) } };
    }
    if (d.type === 'editPoint') {
      if (!String(v.name).trim()) errors.push('名称不能为空'); if (!String(v.reason).trim()) errors.push('编辑原因不能为空');
      const commissionedAt = blank(v.commissionedAt) ? null : dateEpoch(v.commissionedAt);
      if (!blank(v.commissionedAt) && commissionedAt === null) errors.push('投产日期无效，请使用公历日期');
      else if (commissionedAt !== null && commissionedAt > now()) errors.push('投产日期不能填写未来时间');
      return errors.length ? { errors } : { method: 'PUT', path: '/points/' + encodeURIComponent(d.point.id), body: { revision: d.point.revision, name: v.name.trim(), location: v.location.trim(), panel: String(v.panel || '').trim(), commissionedAt, active: v.active, reason: v.reason.trim() } };
    }
    if (d.type === 'config') {
      const p = previewRegions(d); S.preview = p;
      if (!p.ok) errors.push(...p.errors);
      if (!v.confirmBasis) errors.push('请先核对区域预览、生效时间及依据，并勾选保存前确认');
      if (!String(v.reason).trim()) errors.push('新增版本原因不能为空');
      const at = core().parseTime(v.effectiveFrom); if (at !== null && at > now()) errors.push('生效时间不能填写未来时间，请选择已有依据的实际生效时间');
      const existing = configsFor(d.point.id);
      const config = { id: d.entityId, pointId: d.point.id, revision: existing.reduce((n, c) => Math.max(n, c.revision || 0), 0) + 1, effectiveFrom: at, limitC: blank(v.limitC) ? null : Number(v.limitC), limitBasis: String(v.limitBasis || '').trim(), mappingConfirmed: v.mappingConfirmed === true, mappingBasis: String(v.mappingBasis || '').trim(), regions: p.values };
      const valid = core().validateConfig(config, d.point, existing, Array.from(S.records.values()).filter(r => r.pointId === d.point.id));
      if (!valid.ok) errors.push(...valid.errors);
      if (errors.length) return { errors };
      const payload = Object.assign({}, valid.value); delete payload.id; delete payload.pointId; delete payload.revision;
      return { method: 'POST', path: '/points/' + encodeURIComponent(d.point.id) + '/configs', body: { revision: d.point.revision, config: payload, reason: v.reason.trim() } };
    }
    if (d.type === 'void') {
      if (!String(v.reason).trim()) return { errors: ['作废原因不能为空'] };
      return { method: 'PUT', path: '/records/' + encodeURIComponent(d.original.id), body: { revision: d.original.revision, record: { status: 'void' }, reason: v.reason.trim() } };
    }
    const r = buildRecord(d), point = S.points.get(r.pointId) || d.point;
    if (!point) errors.push('请先选择已登记测点');
    if (point && point.active === false && !d.original) errors.push('停用测点不能新增记录，请先确认是否需要重新启用');
    if (v.endAt && r.kind === 'interval' && core().parseTime(v.endAt) === null) errors.push('结束时间无效');
    if (r.kind === 'interval' && !r.note) errors.push('超温区间必须填写核定依据 / 备注');
    if (d.original && !String(v.reason).trim()) errors.push('更正原因不能为空');
    const valid = core().validateRecord(r, point, configsFor(r.pointId), now());
    if (!valid.ok) errors.push(...valid.errors);
    if (errors.length) return { errors: unique(errors.map(errorText)) };
    const record = Object.assign({}, valid.value); delete record.id; delete record.revision;
    return { method: d.original ? 'PUT' : 'POST', path: d.original ? '/records/' + encodeURIComponent(d.original.id) : '/records', body: d.original ? { revision: d.original.revision, record, reason: v.reason.trim() } : { record } };
  }
  async function save() {
    if (!S.draft || S.saving) return;
    const d = S.draft; let sub;
    try { sub = buildSubmission(d); } catch (e) { S.formErrors = ['校验失败：' + e.message]; renderFormErrors(); return; }
    if (sub.errors) { S.formErrors = sub.errors; renderFormErrors(); renderPreview(); return; }
    const fingerprint = JSON.stringify([sub.method, sub.path, sub.body]);
    if (!d.pending || d.pending.fingerprint !== fingerprint) d.pending = { fingerprint, requestId: uid() };
    persist(); S.saving = true; S.formErrors = []; renderForm();
    try {
      const result = await request(sub.path, { method: sub.method, body: Object.assign({ requestId: d.pending.requestId }, sub.body) });
      if (d.type === 'point' ? !Array.isArray(result.items) || !result.items.length : !result.item || !result.item.id) throw fail('响应未包含保存结果，暂不能确认共享；请保留草稿重试同一请求');
      accept(result);
      if (d.type === 'point') {
        result.items.forEach(p => { S.points.set(p.id, p); S.options.add(p.id); });
        S.optionsLoaded = false;
      }
      else if (d.type === 'editPoint' || d.type === 'config') S.points.set(result.item.id, result.item);
      else S.records.set(result.item.id, result.item);
      if (result.config) S.configs.set(result.config.id, result.config);
      S.notice = d.type === 'point' ? '服务端已确认登记 ' + result.items.length + ' 个测点；尚未自动配置映射或限值，请在台账点“配置区域/限值”。' : '服务端已确认保存，变更已共享并留痕。';
      S.saving = false; clearDraft(); resetPage();
      if (d.type === 'point') { S.tab = 'points'; S.filters = { unit: '', sys: '', pointId: '', q: '', from: '', to: '' }; renderToolbar(); }
      window.dispatchEvent(new window.CustomEvent('bt-temperature-changed', { detail: { entity: d.type, id: result.item && result.item.id, requestId: d.pending.requestId } }));
      await refresh({ force: true, invalidateOptions: true });
    } catch (e) {
      S.formErrors = [e.message];
      if (e.details && Array.isArray(e.details.errors)) S.formErrors.push(...e.details.errors);
      if (e.status === 409) S.conflict = e.details || { message: e.message };
      persist();
    } finally { S.saving = false; renderForm(); renderSync(); }
  }
  async function freshPoint(id) {
    const known = S.points.get(id) || (S.draft && S.draft.point);
    if (!known) throw fail('测点尚未载入，请刷新台账后重新打开');
    let cursor = '';
    do { const data = await request('/points' + query({ q: known.tag || known.name, limit: PAGE_SIZE, cursor })); accept(data); data.items.forEach(p => S.points.set(p.id, p)); const p = data.items.find(p => p.id === id); if (p) return p; cursor = data.nextCursor || ''; } while (cursor);
    throw fail('无法在共享服务找到该测点，保留草稿并联系管理员');
  }
  async function loadRemote() {
    const d = S.draft; if (!d || !S.conflict || !window.confirm('显式读取远端版本：测点/记录编辑将替换本地输入；配置草稿保留但更新版本并要求重新确认。继续？')) return;
    try {
      if (d.type === 'config' || d.type === 'editPoint') { const p = await freshPoint(d.point.id); d.point = clone(p); if (d.type === 'editPoint') d.data = { name: p.name, location: p.location || '', panel: p.panel || '', active: p.active !== false, reason: '' }; else d.data.confirmBasis = false; }
      else if (d.original) {
        const remote = S.conflict.current || S.conflict.currentRecord || S.conflict.details && S.conflict.details.current;
        if (!remote || remote.id !== d.original.id || !remote.kind) throw fail('冲突响应未包含完整远端记录，请收起草稿并在记录列表刷新查看');
        if (remote.status === 'void') throw fail('远端记录已作废，不能重新激活或覆盖；请保留草稿并重新登记有据记录');
        d.original = clone(remote); d.data = { pointId: remote.pointId, kind: remote.kind, startAt: core().toInputTime(remote.startAt), endAt: remote.endAt == null ? '' : core().toInputTime(remote.endAt), temperatureC: String(remote.temperatureC), verified: remote.verified, note: remote.note || '', reason: '' };
        await freshPoint(remote.pointId);
      } else throw fail('请收起草稿，刷新台账后核对可能重复的登记');
      changed(); S.notice = '已显式载入远端版本，尚未提交任何覆盖；请重新核对后保存。'; renderForm(); renderSync();
    } catch (e) { S.formErrors = [e.message]; renderFormErrors(); }
  }
  async function showHistory(id, point, more) {
    const epoch = ++S.historyEpoch;
    if (!more) S.history = { id, point, items: [], next: null, busy: true, error: '' }; else S.history.busy = true;
    renderHistory();
    try { const data = await request('/history' + query({ entityId: id, cursor: more && S.history.next, limit: PAGE_SIZE })); if (epoch !== S.historyEpoch) return; if (!Array.isArray(data.items)) throw fail('历史接口响应不完整'); S.history.items.push(...data.items); S.history.next = data.nextCursor || null; S.history.total = data.total; S.history.error = ''; }
    catch (e) { if (epoch === S.historyEpoch) S.history.error = e.message; }
    finally { if (epoch === S.historyEpoch && S.history) { S.history.busy = false; renderHistory(); } }
  }
  function renderHistory() {
    const el = S.root && S.root.querySelector('#ot-history'); if (!el) return; const h = S.history;
    if (!h) { el.innerHTML = ''; return; }
    const versions = h.point ? configsFor(h.id).sort((a, b) => b.revision - a.revision) : [];
    el.innerHTML = '<section class="ot-panel ot-history-panel"><div class="ot-section-head"><h3>操作历史 / 不可变配置</h3>' + action('关闭历史', 'closeHistory') + '</div><p class="ot-help">实体：' + esc(h.id) + ' · 操作者与时间均来自共享服务。</p>' + versions.map(c => '<details><summary>配置 v' + esc(c.revision) + ' · ' + esc(time(c.effectiveFrom)) + ' · 限值 ' + esc(degrees(c.limitC)) + '</summary><pre>' + esc(JSON.stringify(c, null, 2)) + '</pre></details>').join('') + (h.error ? '<div class="ot-alert">' + esc(h.error) + action('重试历史', 'retryHistory') + '</div>' : '') + (h.busy ? '<p role="status">正在读取审计历史…</p>' : '') + (!h.items.length && !h.busy && !h.error ? '<p>暂无操作历史。</p>' : '') + h.items.map(entry => '<details class="ot-audit-entry"><summary>' + esc(time(entry.at)) + ' · ' + esc(typeof entry.actor === 'object' ? JSON.stringify(entry.actor) : entry.actor || '未提供操作者') + ' · ' + esc(entry.reason || entry.action || '创建') + '</summary><div class="ot-audit-diff"><div><strong>变更前</strong><pre>' + esc(JSON.stringify(entry.before == null ? null : entry.before, null, 2)) + '</pre></div><div><strong>变更后</strong><pre>' + esc(JSON.stringify(entry.after == null ? null : entry.after, null, 2)) + '</pre></div></div></details>').join('') + (h.next && !h.busy ? action('继续加载历史', 'moreHistory') : '') + '</section>';
  }
  function onSubmit(event) {
    if (event.target.id === 'ot-entry-form') { event.preventDefault(); save(); }
    if (event.target.id === 'ot-filter-form') { event.preventDefault(); const form = event.target; ['sys', 'pointId', 'q', 'from', 'to'].forEach(key => { S.filters[key] = form.elements.namedItem(key).value; }); resetPage(); refresh(); }
  }
  async function onClick(event) {
    const button = event.target.closest('[data-action]'); if (!button || !S.root.contains(button) || button.disabled) return;
    const name = button.dataset.action, id = button.dataset.id;
    if (S.saving && !['tube', 'drawings'].includes(name)) return;
    if (S.import && S.import.busy && !['closeImport'].includes(name)) return;
    try {
      if (name === 'refresh') { if (!core()) { renderSync(); return; } renderFilters(); await refresh({ force: true, invalidateOptions: true }); }
      else if (name === 'syncIplat') await syncIplatToServer();
      else if (name === 'queryPanel' && S.tab === 'analysis' && !S.busy && Object.hasOwn(QUERY_PANELS, id)) {
        queryPanel = queryPanel === id ? '' : id;
        S.root.querySelectorAll('[data-action="queryPanel"]').forEach(el => el.setAttribute('aria-expanded', String(el.dataset.id === queryPanel)));
        S.root.querySelector('#ot-query-body').innerHTML = renderQueryPanel();
        if (queryPanel) button.scrollIntoView?.({ block: 'nearest' });
      }
      else if (name === 'pointScope' && (id === 'overtemp' || id === 'all')) { S.pointLedgerScope = id; renderContent(); }
      else if (name === 'tab') selectTab(id);
      else if (name === 'unit') { S.filters.unit = id; S.filters.pointId = ''; resetPage(); renderFilters(); await refresh(); }
      else if (name === 'analysisView' && S.tab === 'analysis' && !S.busy && Object.hasOwn(ANALYSIS_VIEWS, id) && id !== analysisView) {
        analysisView = id;
        S.root.querySelectorAll('[data-action="analysisView"]').forEach(mark => mark.setAttribute('aria-pressed', String(mark.dataset.id === id)));
        S.root.querySelector('#ot-analysis-view').innerHTML = renderAnalysisView(S.summary);
      }
      else if (name === 'timelineDetail' && timeline && !S.busy) showTimelineDetail(button);
      else if (name === 'timelineParticipant' && timeline && !S.busy && timelineSelection?.participants?.includes(Number(id))) showPointInterval(timeline.lanes[id], timelineSelection.interval, timelineSelection);
      else if (name === 'timelineSources' && timeline && !S.busy) await loadTimelineSources();
      else if (name === 'timelineReport' && timeline && !S.busy && typeof window.addOperationalVizToReport === 'function') {
        await window.addOperationalVizToReport({ title: timelineTitle, scope: timelineScope(timeline) + ' · 多测点重叠 ' + preciseDuration(timeline.overlapDurationMs) + ' · 任一测点覆盖的时间并集 ' + preciseDuration(timeline.durationMs), unit: '时:分:秒', columns: timelineColumns.slice(), rows: timelineEntries(timeline).map(entry => entry.cells) });
      }
      else if (name === 'focusPoint') { if (!id) return; S.filters.pointId = id; resetPage(); renderFilters(); await refresh(); if (S.tab === 'analysis') S.root.querySelector('#ot-tab-analysis')?.focus?.(); }
      else if (name === 'focusMonth') {
        const month = button.dataset.month;
        if (!/^\d{4}-\d{2}$/.test(month || '') || !summaryScope) return;
        const from = Math.max(monthStartOf(month), summaryScope.from ?? -Infinity);
        const to = Math.min(monthStartOf(nextMonthKey(month)), summaryScope.to ?? Infinity);
        if (from >= to) return;
        S.filters.from = core().toInputTime(from);
        S.filters.to = core().toInputTime(to);
        resetPage(); renderFilters(); await refresh();
      }
      else if (name === 'focusMonthPoint') {
        const month = button.dataset.month;
        if (!id || !/^\d{4}-\d{2}$/.test(String(month || ''))) return;
        S.filters.pointId = id;
        S.filters.from = core().toInputTime(monthStartOf(month));
        S.filters.to = core().toInputTime(monthStartOf(nextMonthKey(month)));
        resetPage(); renderFilters(); await refresh();
      }
      else if (name === 'focusYearPoint') {
        const year = button.dataset.year;
        if (!id || !/^\d{4}$/.test(String(year || ''))) return;
        S.filters.pointId = id;
        S.filters.from = core().toInputTime(yearStartOf(year));
        S.filters.to = core().toInputTime(yearStartOf(nextYearKey(year)));
        resetPage(); renderFilters(); await refresh();
      }
      else if (name === 'reset') { analysisView = 'overview'; queryPanel = ''; S.filters = { unit: '', sys: '', pointId: '', q: '', from: '', to: '' }; S.tubeCode = ''; resetPage(); renderFilters(); await refresh(); }
      else if (name === 'clearTube') { S.tubeCode = ''; resetPage(); renderFilters(); await refresh(); }
      else if (name === 'moreOptions') { if (!S.optionCursor && !optionError) return; button.disabled = true; await loadOptions(!!S.optionCursor); }
      else if (name === 'next' || name === 'prev') {
        if (S.tab === 'analysis') { const total = S.summary ? S.summary.byPoint.length : 0; S.page = Math.max(0, Math.min(Math.ceil(total / PAGE_SIZE) - 1, S.page + (name === 'next' ? 1 : -1))); renderContent(); }
        else { if (name === 'next' && S.next) { S.stack.push(S.cursor); S.cursor = S.next; S.page += 1; } else if (name === 'prev' && S.stack.length) { S.cursor = S.stack.pop(); S.page -= 1; } else return; await refresh({ reuse: true }); }
      }
      else if (name === 'newPoint') openDraft('point');
      else if (name === 'importPoints') await startImport('points');
      else if (name === 'importReport') await startImport('report');
      else if (name === 'parseImportText') await parseImportText();
      else if (name === 'runImport') await runImport();
      else if (name === 'closeImport') { if (S.import && S.import.busy) return; S.import = null; renderForm(); }
      else if (name === 'newRecord') openDraft('record');
      else if (name === 'pointRecord') openDraft('record', S.points.get(id));
      else if (name === 'config' || name === 'editPoint') { const p = S.points.get(id); if (!p) throw fail('测点未载入，请刷新'); openDraft(name, p); }
      else if (name === 'editRecord' || name === 'void') { const r = S.records.get(id); if (!r) throw fail('记录未载入，请刷新'); openDraft(name === 'void' ? 'void' : 'record', r); }
      else if (name === 'closeDraft') { persist(); S.draft = null; renderForm(); renderDraftStatus(); }
      else if (name === 'discard') { if (window.confirm('丢弃本机未共享草稿？共享台账和记录不会受影响。')) clearDraft(); }
      else if (name === 'restore') { if (S.storedDraft) { S.draft = normalizeDraft(clone(S.storedDraft)); S.preview = null; S.formErrors = []; S.conflict = null; if (S.draft.point && !S.points.has(S.draft.point.id)) S.points.set(S.draft.point.id, S.draft.point); renderForm(); renderDraftStatus(); } }
      else if (name === 'addRegion') { if (S.draft.data.regions.length >= 24) throw fail('单次配置最多编辑 24 条区域，请合并有据范围'); S.draft.data.regions.push(blankRegion()); S.draft.data.confirmBasis = false; S.preview = null; changed(); renderForm(); }
      else if (name === 'removeRegion') { S.draft.data.regions.splice(Number(id), 1); S.draft.data.confirmBasis = false; S.preview = null; changed(); renderForm(); }
      else if (name === 'previewRegions') { S.preview = previewRegions(S.draft); renderPreview(); }
      else if (name === 'loadRemote') await loadRemote();
      else if (name === 'historyPoint' || name === 'historyRecord') await showHistory(id, name === 'historyPoint', false);
      else if (name === 'moreHistory') await showHistory(S.history.id, S.history.point, true);
      else if (name === 'retryHistory') await showHistory(S.history.id, S.history.point, false);
      else if (name === 'closeHistory') { S.historyEpoch += 1; S.history = null; renderHistory(); }
      else if (name === 'tube') { if (typeof window.openTubeProfile !== 'function') throw fail('管段档案入口尚未接入，请联系管理员'); window.openTubeProfile(id); }
      else if (name === 'drawings') { if (typeof window.openDrawingsForSys !== 'function') throw fail('图纸入口尚未接入，请联系管理员'); window.openDrawingsForSys(id); }
    } catch (e) { if (S.draft) { S.formErrors = [e.message]; renderFormErrors(); } else { S.error = e.message; renderSync(); } }
  }
  function openForTube(code) {
    if (typeof code !== 'string' || !code.trim()) return;
    S.tubeCode = code.trim(); S.filters = { unit: '', sys: '', pointId: '', q: '', from: '', to: '' }; S.tab = 'analysis'; resetPage();
    init(); renderFilters(); renderToolbar();
    if (typeof window.switchView === 'function') window.switchView('overtemperature');
    else { S.error = '页面切换入口尚未接入，请从导航进入“超温分析”'; renderSync(); }
    if (active()) refresh();
  }
  window.BTOvertemperature = { init, refresh, request, openForTube, formatDuration, intervalTimeline, monthPointMatrix, yearPointMatrix, queryTubeEvidenceFromSeed, representativeTubeCode, lifetimeMatrix };
  function start() {
    init();
    // The bundle entry point refreshes after evidence wiring finishes. Static
    // integrations still initialize themselves when no group is loading.
    if (window.BTLazy?.onReady && !window.BTLazy.isReady('overtemperature')) {
      window.BTLazy.onReady('overtemperature', () => { if (active() && !S.summary && !S.error) refresh(); });
    } else if (active()) refresh();
  }
  if (document) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
    document.addEventListener('visibilitychange', () => { if (!document.hidden && active() && !S.saving) refresh(); });
  }
})(window, document);
