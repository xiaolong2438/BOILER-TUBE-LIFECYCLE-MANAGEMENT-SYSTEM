
// ========== LOCAL DB (CSV 数据录入模块) ==========
function readLocalUserDB() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem('boiler_user_db') || 'null'); }
  catch (error) { console.warn('[本机数据] 缓存无法读取，保留原值并等待云端恢复。'); }
  const db = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const validRecord = record => record && typeof record === 'object' && !Array.isArray(record);
  if(!Array.isArray(db.events) || !db.events.every(validRecord) || !Array.isArray(db.replacements) || !db.replacements.every(validRecord)) {
    // 启动恢复出的空数组不代表用户删除；清除旧基线，首次保存也必须保留云端独有记录。
    try { localStorage.removeItem('boiler_cloud_baseline:boiler_user_db'); } catch {}
  }
  return { ...db,
    events: Array.isArray(db.events) ? db.events.filter(validRecord) : [],
    replacements: Array.isArray(db.replacements) ? db.replacements.filter(validRecord) : [] };
}
let userDB = readLocalUserDB();
/* 所有写入（含原地编辑）经 saveDB/云端/演示/材料变更在刷新前清空；
   数组身份/长度及按需助手的编码归一能力变化也会切换修订。 */
let tubeDataRevision = 0;
let tubeDataCache = null;
function invalidateTubeDataCache() {
  tubeDataRevision += 1;
  tubeDataCache = null;
}
function getTubeDataCache() {
  const canonical = window.BTAssistantCore?.canonicalTubeCode;
  const demo = demoDataEnabled();
  const pipeTypes = JSON.stringify(window.__tubePipeTypes || {});
  if(!tubeDataCache || tubeDataCache.db !== userDB || tubeDataCache.events !== userDB.events ||
    tubeDataCache.replacements !== userDB.replacements || tubeDataCache.eventCount !== userDB.events.length ||
    tubeDataCache.replacementCount !== userDB.replacements.length || tubeDataCache.canonical !== canonical ||
    tubeDataCache.demo !== demo || tubeDataCache.pipeTypes !== pipeTypes) {
    tubeDataCache = { revision: ++tubeDataRevision, db: userDB, events: userDB.events, replacements: userDB.replacements,
      eventCount: userDB.events.length, replacementCount: userDB.replacements.length, canonical, demo, pipeTypes,
      derived: new Map(), eventsByPosition: null, installedByPosition: null };
  }
  return tubeDataCache;
}
function cachedTubeData(key, build) {
  const cache = getTubeDataCache();
  if(!cache.derived.has(key)) cache.derived.set(key, build());
  return cache.derived.get(key);
}
function tubeHistoryIndex() {
  const cache = getTubeDataCache();
  if(!cache.eventsByPosition) {
    cache.eventsByPosition = new Map();
    cache.installedByPosition = new Map();
    cache.replacementsByPosition = new Map();
    userDB.events.forEach(event => {
      const key = tubePositionKey(event.code);
      if(!cache.eventsByPosition.has(key)) cache.eventsByPosition.set(key, []);
      cache.eventsByPosition.get(key).push(event);
    });
    userDB.replacements.forEach(record => {
      const date = String(record.date || '');
      new Set([record.oldCode, record.newCode].filter(Boolean).map(tubePositionKey)).forEach(key => {
        if(!cache.replacementsByPosition.has(key)) cache.replacementsByPosition.set(key, []);
        cache.replacementsByPosition.get(key).push(record);
        if(date > (cache.installedByPosition.get(key) || '')) cache.installedByPosition.set(key, date);
      });
    });
  }
  return cache;
}
const LLM_CONFIG_KEY = 'boiler_llm_config';
const LLM_PROVIDER_PRESETS = {
  custom: { baseUrl: '', model: '' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  kimi: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k' },
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' }
};
function escapeHTML(value) { return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }
function showToast(message, type = 'info', duration = 3600) {
  const host = document.getElementById('toast-host');
  if(!host) { alert(message); return; }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', 'status');
  const textSpan = document.createElement('span');
  textSpan.className = 'toast-text';
  textSpan.textContent = String(message == null ? '' : message);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.textContent = '×';
  el.append(textSpan, closeBtn);
  host.appendChild(el);
  const dismiss = () => { if(!el.parentNode) return; el.classList.add('leaving'); setTimeout(() => el.remove(), 240); };
  closeBtn.addEventListener('click', dismiss);
  if(duration > 0) setTimeout(dismiss, duration);
}
function downloadBlob(filename, content, type = 'text/plain;charset=utf-8;') { const blob = new Blob([content], { type }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click(); URL.revokeObjectURL(a.href); }
const CLOUD_STORAGE_ENDPOINT = '/api/storage';
/* 多设备覆盖保护：记录本机最后一次写入时间；云端覆盖本机前先备份 */
const LOCAL_DB_AT_KEY = 'boiler_user_db_local_at';
const DB_BACKUP_KEY = 'boiler_user_db_backup';
const MATERIAL_BACKUP_KEY = 'boiler_material_library_backup';
function parseCloudTime(value) {
  if(!value) return 0;
  const text = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? text.replace(' ', 'T') + 'Z' : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}
function safeParseJson(raw, fallback) {
  try { return raw ? JSON.parse(raw) : fallback; } catch(err) { return fallback; }
}
const cloudSaveTimers = new Map();
/* 云端并发控制：业务键用 updated_at 作乐观版本；按共同基线合并，无法确定时停止覆盖。 */
const cloudRevisions = new Map();
const cloudPendingValues = new Map();
const cloudSaveChains = new Map();
const cloudWriteEpochs = new Map();
const cloudBaselines = new Map();
const cloudMergeConflicts = new Map();
const CLOUD_CONFLICT_KEYS = new Set(['boiler_user_db', 'boiler_material_library', 'boiler_design_drawings_meta']);
function cloudValuesEqual(left, right) {
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}
function validCloudValue(key, value) {
  const records = rows => Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && !Array.isArray(row));
  if(key === 'boiler_user_db') return Boolean(value && !Array.isArray(value) && records(value.events) && records(value.replacements));
  if(key === 'boiler_material_library') return records(value);
  if(key === 'boiler_design_drawings_meta') return records(value) && value.every(row => Boolean(normalizeDrawingMeta(row)));
  return true;
}
function readCloudBaseline(key) {
  if(cloudBaselines.has(key)) return cloudBaselines.get(key);
  let saved;
  try { saved = JSON.parse(localStorage.getItem('boiler_cloud_baseline:' + key) || 'null'); } catch {}
  if(!saved || saved.version !== 1 || !validCloudValue(key, saved.value)) return null;
  cloudBaselines.set(key, saved);
  return saved;
}
function rememberCloudBaseline(key, value, updatedAt) {
  if(!CLOUD_CONFLICT_KEYS.has(key) || !validCloudValue(key, value)) return;
  // 深拷贝实际已读取/确认的快照，后续原地编辑不能改写共同基线。
  const saved = JSON.parse(JSON.stringify({ version: 1, updatedAt: updatedAt || null, value }));
  cloudBaselines.set(key, saved);
  try { localStorage.setItem('boiler_cloud_baseline:' + key, JSON.stringify(saved)); }
  catch {
    // 旧基线会把远端有意回退误判成“未修改”，配额不足时也不能留下它。
    try { localStorage.removeItem('boiler_cloud_baseline:' + key); } catch {}
    console.warn('[云同步] 基线未能持久保存；下次启动将保守合并，不按本机时钟覆盖云端。');
  }
  cloudMergeConflicts.delete(key);
  try { localStorage.removeItem('boiler_cloud_conflict:' + key); } catch {}
}
/* 三方合并只自动处理独立新增和可确定的字段修改；同字段冲突、身份碰撞、删改冲突都停止写入。 */
function mergeCloudSnapshots(key, local, remote, baseline) {
  const conflicts = [];
  const mergeRecord = (left, right, before, path) => {
    if(cloudValuesEqual(left, right)) return left;
    if(baseline !== undefined && cloudValuesEqual(left, before)) return right;
    if(baseline !== undefined && cloudValuesEqual(right, before)) return left;
    if(left === undefined || right === undefined || before === undefined) {
      if(left !== undefined && right !== undefined || before !== undefined) conflicts.push(path);
      return left === undefined && before === undefined ? right : left;
    }
    const merged = Object.create(null);
    for(const field of new Set([...Object.keys(left), ...Object.keys(right), ...Object.keys(before)])) {
      let value;
      if(cloudValuesEqual(left[field], right[field])) value = left[field];
      else if(cloudValuesEqual(left[field], before[field])) value = right[field];
      else if(cloudValuesEqual(right[field], before[field])) value = left[field];
      else { conflicts.push(path + '.' + field); value = left[field]; }
      if(value !== undefined) merged[field] = value;
    }
    return merged;
  };
  const mergeRows = (left, right, before, keyOf, path) => {
    const index = (rows, side) => {
      const map = new Map();
      for(const row of rows || []) {
        const identity = keyOf(row);
        if(map.has(identity)) conflicts.push(path + '.' + identity + ':duplicate-' + side);
        else map.set(identity, row);
      }
      return map;
    };
    const l = index(left, 'local'), r = index(right, 'remote'), b = index(before, 'baseline');
    const rows = [];
    for(const identity of new Set([...l.keys(), ...r.keys(), ...b.keys()])) {
      const row = mergeRecord(l.get(identity), r.get(identity), b.get(identity), path + '.' + identity);
      if(row !== undefined) rows.push(row);
    }
    return rows;
  };
  let value;
  if(key === 'boiler_user_db') {
    const metadata = input => Object.fromEntries(Object.entries(input || {}).filter(([field]) => field !== 'events' && field !== 'replacements'));
    value = { ...mergeRecord(metadata(local), metadata(remote), baseline === undefined ? undefined : metadata(baseline), key),
      events: mergeRows(local.events, remote.events, baseline?.events, cloudEventKey, 'events'),
      replacements: mergeRows(local.replacements, remote.replacements, baseline?.replacements, cloudReplacementKey, 'replacements') };
  } else {
    const normalize = rows => key === 'boiler_design_drawings_meta' ? rows.map(normalizeDrawingMeta) : rows;
    value = mergeRows(normalize(local), normalize(remote), baseline === undefined ? undefined : normalize(baseline),
      key === 'boiler_material_library' ? materialKey : row => row.id, key);
  }
  return { value, conflicts };
}
function recordCloudMergeConflict(key, local, remote, baseline, conflicts) {
  const saved = JSON.parse(JSON.stringify({ at: new Date().toISOString(), key, fields: conflicts, local, remote, baseline: baseline || null }));
  cloudMergeConflicts.set(key, saved);
  let persisted = false;
  try { localStorage.setItem('boiler_cloud_conflict:' + key, JSON.stringify(saved)); persisted = true; } catch {}
  showToast('云端与本机存在记录冲突，已停止覆盖并保留双方' + (persisted ? '副本。' : '内存副本（本机存储空间不足）。') + '请点击「导出同步冲突副本」备份后核对。', 'error', 15000);
  return { ok: false, mergeConflict: true, conflicts };
}
function exportCloudConflictBackup() {
  const conflicts = [...CLOUD_CONFLICT_KEYS].map(key => {
    if(cloudMergeConflicts.has(key)) return cloudMergeConflicts.get(key);
    try { return JSON.parse(localStorage.getItem('boiler_cloud_conflict:' + key) || 'null'); } catch { return null; }
  }).filter(Boolean);
  if(!conflicts.length) { showToast('当前没有待处理的云同步冲突。', 'info'); return; }
  downloadBlob('云同步冲突备份_' + new Date().toISOString().slice(0,10) + '.json', JSON.stringify({ version: 1, conflicts }, null, 2), 'application/json;charset=utf-8;');
}
async function readCurrentCloudSnapshot(key) {
  // 忽略本页并发写入完成前发出的旧GET，避免旧响应被误当成服务端删除。
  for(let attempt = 0; attempt < 3; attempt++) {
    const revision = cloudRevisions.get(key);
    const remote = await cloudStorageRequest(key, 'GET', undefined, readCloudBaseline(key));
    if(revision === cloudRevisions.get(key)) return remote ? { ...remote, localReadRevision: revision } : null;
  }
  return null;
}
let currentAuthSession = null;
function cloudStorageEnabled() { return location.protocol.startsWith('http') && location.host && location.origin !== 'null'; }
async function cloudStorageRequest(key, method = 'GET', value, baseline = null) {
  if(!cloudStorageEnabled()) return null;
  try {
    const version = baseline?.updatedAt;
    const conditional = method === 'GET' && validCloudVersion(version);
    const query = conditional ? '?ifUpdatedAt=' + encodeURIComponent(version) : '';
    const response = await fetch(`${CLOUD_STORAGE_ENDPOINT}/${encodeURIComponent(key)}${query}`, {
      method,
      priority: key === 'boiler_user_db' ? 'high' : 'auto',
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify({ value })
    });
    if(response.status === 404) return { found: false };
    if(!response.ok) return null;
    const payload = await response.json().catch(() => null);
    if(method !== 'GET') return payload;
    // 只复用请求发出时确认的远端副本。本机可能已离线编辑，仍须走合并和冲突检查。
    if(conditional && payload?.notModified === true && payload.found === true && payload.key === key &&
      payload.updatedAt === version && !Object.hasOwn(payload, 'value')) {
      return { found: true, key, updatedAt: version, value: JSON.parse(JSON.stringify(baseline.value)) };
    }
    if(payload && !payload.notModified && (payload.key === undefined || payload.key === key) &&
      (payload.found === false || (payload.found === true && Object.hasOwn(payload, 'value')))) return payload;
    // 无法验证的轻量响应仅重试一次完整读，不能把未知状态当成删除。
    return conditional ? cloudStorageRequest(key) : null;
  } catch {
    return null;
  }
}
async function cloudStorageWrite(key, value, options = {}) {
  if(!cloudStorageEnabled()) return { ok: false, unavailable: true };
  const body = { value };
  if(Object.prototype.hasOwnProperty.call(options, 'baseUpdatedAt')) body.baseUpdatedAt = options.baseUpdatedAt;
  try {
    const serialized = JSON.stringify(body);
    const response = await fetch(`${CLOUD_STORAGE_ENDPOINT}/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: serialized
    });
    const payload = await response.json().catch(() => null);
    if(response.ok && payload && payload.ok) {
      if(options.saveEpoch === undefined || options.saveEpoch === (cloudWriteEpochs.get(key) || 0)) {
        if(payload.updatedAt) cloudRevisions.set(key, payload.updatedAt);
        rememberCloudBaseline(key, JSON.parse(serialized).value, payload.updatedAt);
      }
      return { ok: true, status: response.status, body: payload, updatedAt: payload.updatedAt };
    }
    if(response.status === 409) return { ok: false, conflict: true, status: 409, body: payload };
    if(response.status === 401 || response.status === 403) {
      return { ok: false, unauthorized: true, status: response.status, body: payload };
    }
    return { ok: false, status: response.status, body: payload };
  } catch (error) {
    return { ok: false, networkError: true, error };
  }
}
/* 只问「这个键在不在云端」，不下载内容：同步图纸时避免把几十 MB 原图全拉一遍。
   明确区分 404（不存在）与 401/403/5xx/断网（状态未知），未知时绝不盲目写回。 */
async function cloudStorageProbe(key) {
  if(!cloudStorageEnabled()) return { found: null, status: null };
  try {
    const response = await fetch(`${CLOUD_STORAGE_ENDPOINT}/${encodeURIComponent(key)}?probe=1`);
    if(response.status === 404) return { found: false, status: 404 };
    if(!response.ok) return { found: null, status: response.status };
    const payload = await response.json().catch(() => null);
    if(payload && payload.found === true) return { found: true, status: response.status };
    if(payload && payload.found === false) return { found: false, status: response.status };
    return { found: null, status: response.status };
  } catch {
    return { found: null, status: null };
  }
}
function describeCloudFailure(result, fallback = '网络异常') {
  if(!result || typeof result !== 'object') return fallback;
  if(result.mergeConflict) return '存在同步冲突，请先导出同步冲突副本';
  if(result.unavailable) return '未连接云端';
  if(result.networkError) return '网络中断';
  const status = Number(result.status);
  const serverMsg = result.body && typeof result.body.error === 'string' ? result.body.error.trim() : '';
  if(status === 401) return 'HTTP 401（登录已失效，请重新登录）';
  if(status === 403) return 'HTTP 403（当前账号无写入权限）';
  if(status === 409) return 'HTTP 409（云端并发冲突）';
  if(status) return serverMsg ? 'HTTP ' + status + '（' + serverMsg + '）' : 'HTTP ' + status;
  return serverMsg || fallback;
}
function cloudEventContentKey(record) {
  return ['code', 'date', 'type', 'desc', 'spec', 'material', 'thickness', 'hardness']
    .map(key => String(record && record[key] !== undefined && record[key] !== null ? record[key] : ''))
    .join('|');
}
function cloudEventKey(record) {
  if(record && record.sourceId) return 'src:' + String(record.sourceId);
  if(record && record.ts !== undefined && record.ts !== null && record.ts !== '') return 'ts:' + String(record.ts);
  return 'content:' + cloudEventContentKey(record);
}
function cloudReplacementKey(record) {
  if(record && record.ts !== undefined && record.ts !== null && record.ts !== '') return 'ts:' + String(record.ts);
  return 'content:' + ['oldCode', 'newCode', 'date', 'reason']
    .map(key => String(record && record[key] !== undefined && record[key] !== null ? record[key] : ''))
    .join('|');
}
function mergeCountNotice(addedFromCloud, conflicts) {
  const parts = [];
  if(addedFromCloud) parts.push('云端新增 ' + addedFromCloud + ' 条已并入');
  if(conflicts) parts.push('同键冲突 ' + conflicts + ' 条保留本机版本');
  return parts.length ? '云端数据已自动合并：' + parts.join('，') + '。' : '';
}
/* 旧格式并集兼容工具；受保护业务键的同步与写入使用 mergeCloudSnapshots 三方合并。 */
function mergeUserDBValues(local, remote) {
  const localRecords = local && typeof local === 'object' ? local : {};
  const remoteRecords = remote && typeof remote === 'object' ? remote : {};
  const localEvents = Array.isArray(localRecords.events) ? localRecords.events : [];
  const remoteEvents = Array.isArray(remoteRecords.events) ? remoteRecords.events : [];
  const localReplacements = Array.isArray(localRecords.replacements) ? localRecords.replacements : [];
  const remoteReplacements = Array.isArray(remoteRecords.replacements) ? remoteRecords.replacements : [];

  const events = localEvents.slice();
  const eventKeys = new Set(events.map(cloudEventKey));
  const localSourceIds = new Set(events.filter(item => item && item.sourceId).map(item => String(item.sourceId)));
  const localContentKeys = new Set(events.map(cloudEventContentKey));
  let addedEvents = 0;
  let conflictEvents = 0;
  remoteEvents.forEach(record => {
    if(!record || typeof record !== 'object') return;
    const key = cloudEventKey(record);
    if(eventKeys.has(key)) { conflictEvents += 1; return; }
    if(record.sourceId ? localSourceIds.has(String(record.sourceId)) : localContentKeys.has(cloudEventContentKey(record))) {
      conflictEvents += 1;
      return;
    }
    events.push(record);
    eventKeys.add(key);
    localContentKeys.add(cloudEventContentKey(record));
    if(record.sourceId) localSourceIds.add(String(record.sourceId));
    addedEvents += 1;
  });

  const replacements = localReplacements.slice();
  const replacementKeys = new Set(replacements.map(cloudReplacementKey));
  let addedReplacements = 0;
  let conflictReplacements = 0;
  remoteReplacements.forEach(record => {
    if(!record || typeof record !== 'object') return;
    const key = cloudReplacementKey(record);
    if(replacementKeys.has(key)) { conflictReplacements += 1; return; }
    replacements.push(record);
    replacementKeys.add(key);
    addedReplacements += 1;
  });

  const addedFromCloud = addedEvents + addedReplacements;
  const conflicts = conflictEvents + conflictReplacements;
  return {
    value: { ...localRecords, events, replacements },
    addedFromCloud,
    conflicts,
    notice: mergeCountNotice(addedFromCloud, conflicts)
  };
}
function mergeMaterialValues(local, remote) {
  const localRows = Array.isArray(local) ? local : [];
  const remoteRows = Array.isArray(remote) ? remote : [];
  const merged = localRows.slice();
  const keys = new Set(merged.filter(item => item && typeof item === 'object').map(item => materialKey(item)));
  let added = 0;
  let conflicts = 0;
  remoteRows.forEach(item => {
    if(!item || typeof item !== 'object') return;
    const key = materialKey(item);
    if(keys.has(key)) { conflicts += 1; return; }
    merged.push(item);
    keys.add(key);
    added += 1;
  });
  return { value: merged, addedFromCloud: added, conflicts, notice: mergeCountNotice(added, conflicts) };
}
function mergeDrawingMetaValues(local, remote) {
  const localRows = (Array.isArray(local) ? local : []).map(normalizeDrawingMeta).filter(Boolean);
  const remoteRows = (Array.isArray(remote) ? remote : []).map(normalizeDrawingMeta).filter(Boolean);
  const merged = localRows.slice();
  const ids = new Set(merged.map(item => item.id));
  let added = 0;
  let conflicts = 0;
  remoteRows.forEach(item => {
    if(ids.has(item.id)) { conflicts += 1; return; }
    merged.push(item);
    ids.add(item.id);
    added += 1;
  });
  return { value: merged, addedFromCloud: added, conflicts, notice: mergeCountNotice(added, conflicts) };
}
function mergeCloudValue(key, local, remote) {
  if(key === 'boiler_user_db') return mergeUserDBValues(local, remote);
  if(key === 'boiler_material_library') return mergeMaterialValues(local, remote);
  if(key === 'boiler_design_drawings_meta') return mergeDrawingMetaValues(local, remote);
  return { value: local, addedFromCloud: 0, conflicts: 0, notice: '' };
}
function currentCloudValue(key) {
  if(key === 'boiler_user_db') return userDB;
  if(key === 'boiler_material_library') {
    try { return JSON.parse(localStorage.getItem(MATERIAL_LIBRARY_KEY) || 'null'); } catch { return null; }
  }
  if(key === 'boiler_design_drawings_meta') return designDrawings;
  return null;
}
function applyCloudValue(key, value) {
  if(key === 'boiler_user_db') {
    userDB = value;
    try {
      localStorage.setItem('boiler_user_db', JSON.stringify(value));
      localStorage.setItem(LOCAL_DB_AT_KEY, new Date().toISOString());
    } catch (err) { /* 配额不足时保留内存版本，后续仍会推云端 */ }
    invalidateTubeViews();
    return;
  }
  if(key === 'boiler_material_library') {
    try { localStorage.setItem(MATERIAL_LIBRARY_KEY, JSON.stringify(value)); } catch (err) {}
    invalidateViews(['components', 'dashboard', 'tube-analysis', 'maintenance-plan', 'inventory', 'diagram']);
  window.refreshWallMode?.();
    return;
  }
  if(key === 'boiler_design_drawings_meta') {
    designDrawings = value;
    try { localStorage.setItem(DESIGN_DRAWINGS_META_KEY, JSON.stringify(value)); } catch (err) {}
    renderDesignDrawings();
  }
}
function notifyCloudMerge(key, merged) {
  if(!merged || !merged.notice) return;
  showToast(merged.notice, 'warn', 9000);
  try {
    if(window.BTMaintenanceLog && typeof window.BTMaintenanceLog.hook === 'function') {
      window.BTMaintenanceLog.hook('system', {
        summary: merged.notice,
        meta: { key: key, addedFromCloud: merged.addedFromCloud, conflicts: merged.conflicts }
      });
    }
  } catch (err) { /* 留痕失败不影响保存 */ }
}
function enqueueCloudStorageWrite(key, operation) {
  const previous = cloudSaveChains.get(key) || Promise.resolve();
  const task = previous.catch(() => null).then(operation);
  cloudSaveChains.set(key, task);
  return task.finally(() => { if(cloudSaveChains.get(key) === task) cloudSaveChains.delete(key); });
}
function saveCloudValueWithMerge(key, value) {
  // 图纸等直接保存和防抖队列使用同一条链；迟到的 ACK 不能倒退共同基线。
  const epoch = cloudWriteEpochs.get(key) || 0;
  return enqueueCloudStorageWrite(key, () => saveCloudValueAttempt(key, currentCloudValue(key), 0, epoch));
}
async function saveCloudValueAttempt(key, value, attempt = 0, epoch = cloudWriteEpochs.get(key) || 0) {
  if(epoch !== (cloudWriteEpochs.get(key) || 0)) return { ok: false, cancelled: true };
  if(!validCloudValue(key, value)) {
    return recordCloudMergeConflict(key, value, null, readCloudBaseline(key), ['invalid-local-schema']);
  }
  let base = cloudRevisions.get(key);
  let baseline = readCloudBaseline(key);
  if(base === undefined || !baseline || baseline.updatedAt !== base) {
    const remote = await readCurrentCloudSnapshot(key);
    if(epoch !== (cloudWriteEpochs.get(key) || 0)) return { ok: false, cancelled: true };
    if(remote === null) {
      console.warn('[云同步] 无法读取 ' + key + ' 的云端版本，已保留本机数据');
      return { ok: false, networkError: true };
    }
    // 启动同步可能在 GET 等待期间接纳了更新快照，使用消费时的共同基线。
    baseline = readCloudBaseline(key);
    const remoteValue = remote.found ? remote.value : (key === 'boiler_user_db' ? { events: [], replacements: [] } : []);
    if(!validCloudValue(key, remoteValue)) return recordCloudMergeConflict(key, currentCloudValue(key), remoteValue, baseline, ['invalid-remote-schema']);
    const localValue = currentCloudValue(key);
    if(!validCloudValue(key, localValue)) return recordCloudMergeConflict(key, localValue, remoteValue, baseline, ['invalid-local-schema']);
    const merged = mergeCloudSnapshots(key, localValue, remoteValue, baseline?.value);
    if(merged.conflicts.length) return recordCloudMergeConflict(key, currentCloudValue(key), remoteValue, baseline, merged.conflicts);
    value = merged.value;
    if(!cloudValuesEqual(currentCloudValue(key), value)) applyCloudValue(key, value);
    base = remote && remote.found ? (remote.updatedAt || null) : null;
    cloudRevisions.set(key, base);
    rememberCloudBaseline(key, remoteValue, base);
  }
  const result = await cloudStorageWrite(key, value, { baseUpdatedAt: base, saveEpoch: epoch });
  if(epoch !== (cloudWriteEpochs.get(key) || 0)) return { ok: false, cancelled: true };
  if(result.ok) return result;
  if(!result.conflict) {
    if(result.networkError) console.warn('[云同步] ' + key + ' 写入失败，稍后重试', result.error);
    else if(result.unauthorized) console.warn('[云同步] ' + key + ' 未登录，未写入云端');
    else console.warn('[云同步] ' + key + ' 写入失败：HTTP ' + result.status);
    return result;
  }
  if(attempt >= 2) {
    showToast('云端数据持续变更，已保留本机数据；请导出备份并刷新页面后重试。', 'error', 9000);
    return result;
  }
  const remote = await readCurrentCloudSnapshot(key);
  if(epoch !== (cloudWriteEpochs.get(key) || 0)) return { ok: false, cancelled: true };
  if(remote === null) {
    console.warn('[云同步] 冲突后无法读取云端 ' + key + '，已保留本机数据');
    return { ok: false, networkError: true };
  }
  const localValue = currentCloudValue(key);
  const remoteValue = remote.found ? remote.value : (key === 'boiler_user_db' ? { events: [], replacements: [] } : []);
  if(!validCloudValue(key, localValue)) return recordCloudMergeConflict(key, localValue, remoteValue, readCloudBaseline(key), ['invalid-local-schema']);
  if(!validCloudValue(key, remoteValue)) return recordCloudMergeConflict(key, localValue, remoteValue, readCloudBaseline(key), ['invalid-remote-schema']);
  const merged = mergeCloudSnapshots(key, localValue, remoteValue, readCloudBaseline(key)?.value);
  if(merged.conflicts.length) return recordCloudMergeConflict(key, localValue, remoteValue, readCloudBaseline(key), merged.conflicts);
  applyCloudValue(key, merged.value);
  cloudRevisions.set(key, remote.updatedAt || null);
  rememberCloudBaseline(key, remoteValue, remote.updatedAt);
  notifyCloudMerge(key, { notice: '云端更新已按共同基线合并，正在重试保存。', addedFromCloud: 0, conflicts: 0 });
  return saveCloudValueAttempt(key, merged.value, attempt + 1, epoch);
}
function flushCloudStorageSave(key) {
  cloudSaveTimers.delete(key);
  const value = cloudPendingValues.get(key);
  cloudPendingValues.delete(key);
  if(value === undefined) return Promise.resolve();
  // 前一个任务可能已合并云端并替换本机对象；出队时读取当前值，不能再提交排队时的旧快照。
  const task = CLOUD_CONFLICT_KEYS.has(key)
    ? saveCloudValueWithMerge(key, currentCloudValue(key))
    : enqueueCloudStorageWrite(key, () => cloudStorageWrite(key, value));
  return task.catch(error => console.warn('[云同步] 保存 ' + key + ' 失败', error));
}
function queueCloudStorageSave(key, value) {
  if(!cloudStorageEnabled()) return;
  cloudPendingValues.set(key, value);
  const prev = cloudSaveTimers.get(key);
  if(prev) clearTimeout(prev);
  cloudSaveTimers.set(key, setTimeout(() => { flushCloudStorageSave(key); }, 250));
}
// 控制台 console.table(BTReadTimings())。只输出固定路由分类和耗时，不采集参数、键名和响应。
window.BTReadTimings = function () {
  const rows = [];
  const round = value => Math.round(value * 10) / 10;
  for(const entry of window.performance?.getEntriesByType?.('resource') || []) {
    const url = new URL(entry.name);
    if(url.origin !== location.origin || !url.pathname.startsWith('/api/')) continue;
    const route = url.pathname.match(/^\/api\/(bootstrap|auth\/session|temperature\/(?:points|records|summary|history)|llm\/status|drawing-probes|storage)(?:\/|$)/)?.[1] || 'other';
    const row = { route, startMs: round(entry.startTime), elapsedMs: round(entry.duration) };
    if(entry.responseStart && entry.requestStart) {
      row.beforeRequestMs = round(entry.requestStart - entry.startTime);
      row.ttfbMs = round(entry.responseStart - entry.requestStart);
      row.downloadMs = round(entry.responseEnd - entry.responseStart);
    }
    for(const item of entry.serverTiming || []) {
      if(['auth', 'handler', 'total', 'db', 'compute'].includes(item.name)) row[item.name + 'Ms'] = round(item.duration);
    }
    rows.push(row);
  }
  return rows;
};
function validCloudVersion(version) {
  return typeof version === 'string' && /^\d{4}-\d{2}-\d{2}(?:T\d\d:\d\d:\d\d(?:\.\d{3})?Z| \d\d:\d\d:\d\d)$/.test(version) && parseCloudTime(version);
}
function prepareCloudStartup() {
  if(!cloudStorageEnabled()) return null;
  // 冷启动直接并行下载，不在首份数据之前串行等待版本查询。
  for(const key of CLOUD_CONFLICT_KEYS) {
    const baseline = readCloudBaseline(key);
    if(!baseline || (baseline.updatedAt !== null && !validCloudVersion(baseline.updatedAt))) return null;
  }
  return fetch('/api/bootstrap', { priority: 'high', cache: 'no-store' }).then(async response => {
    if(response.status === 401) return { unauthorized: true };
    if(!response.ok) return null;
    const { session, versions } = await response.json();
    if(session?.authenticated !== true || !session.username || !versions) return null;
    for(const key of [...CLOUD_CONFLICT_KEYS, DESIGN_DRAWINGS_KEY]) {
      if(versions[key] !== null && !validCloudVersion(versions[key])) return null;
    }
    return { session, versions };
  }).catch(() => null);
}
// 已确认副本、本机缓存及内存逐字一致时跳过合并，仍要拦截重复身份。
function acceptUnchangedBaseline(key, baseline) {
  const value = baseline.value;
  const raw = JSON.stringify(value);
  if(cloudMergeConflicts.has(key) || localStorage.getItem('boiler_cloud_conflict:' + key) || localStorage.getItem(key) !== raw) return false;
  const unique = (rows, identity) => new Set(rows.map(identity)).size === rows.length;
  if(key === 'boiler_user_db') {
    if(JSON.stringify(userDB) !== raw || !unique(value.events, cloudEventKey) || !unique(value.replacements, cloudReplacementKey)) return false;
  } else if(key === DESIGN_DRAWINGS_META_KEY) {
    if(legacyLocalDrawings || JSON.stringify(designDrawings) !== raw || !unique(value, row => row.id)) return false;
  } else if(!unique(value, materialKey)) return false;
  cloudRevisions.set(key, baseline.updatedAt);
  if(key === DESIGN_DRAWINGS_META_KEY) {
    drawingRepairPending = true;
    startPendingDrawingRepair();
  }
  return true;
}
async function bootstrapCloudStorage(startup = null) {
  if(!cloudStorageEnabled()) return;
  const epochs = startup && new Map(cloudWriteEpochs);
  const cancelled = key => startup && epochs.get(key) !== cloudWriteEpochs.get(key);
  async function initialSnapshot(key) {
    if(!startup) return readCurrentCloudSnapshot(key);
    const revision = cloudRevisions.get(key);
    const baseline = readCloudBaseline(key);
    const result = await startup;
    if(cancelled(key) || result?.unauthorized) return null;
    if(!result || revision !== cloudRevisions.get(key) || baseline !== readCloudBaseline(key)) return readCurrentCloudSnapshot(key);
    const version = result.versions[key];
    const noLegacy = key !== DESIGN_DRAWINGS_META_KEY || version !== null || result.versions[DESIGN_DRAWINGS_KEY] === null;
    if(baseline && baseline.updatedAt === version && noLegacy) {
      const empty = key === 'boiler_user_db' ? { events: [], replacements: [] } : [];
      if((version || cloudValuesEqual(baseline.value, empty)) && acceptUnchangedBaseline(key, baseline)) return null;
      if(version) return { found: true, key, updatedAt: version, value: JSON.parse(JSON.stringify(baseline.value)), localReadRevision: revision };
    }
    if(version === null) return { found: false, noLegacy, localReadRevision: revision };
    return readCurrentCloudSnapshot(key);
  }
  // 各键独立消费，慢材料、旧图纸下载及迁移均不阻塞检测记录和风险视图。
  async function syncRecords(key, apply) {
    for(let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await (attempt ? readCurrentCloudSnapshot(key) : initialSnapshot(key));
      if(!snapshot || cancelled(key)) return;
      // 从读函数返回到实际消费间仍可能收到本页写入 ACK。
      if(snapshot.localReadRevision !== cloudRevisions.get(key)) continue;
      apply(snapshot);
      return;
    }
  }
  function applyUserDB(remoteUserDB) {
    let changed = false;
    let conflictNotice = '';
    const localRaw = localStorage.getItem('boiler_user_db') || '';
    const remoteValue = remoteUserDB.found ? remoteUserDB.value : { events: [], replacements: [] };
    const localDB = safeParseJson(localRaw, null);
    const localCacheUsable = validCloudValue('boiler_user_db', localDB);
    if(!validCloudValue('boiler_user_db', remoteValue)) {
      recordCloudMergeConflict('boiler_user_db', userDB, remoteValue, readCloudBaseline('boiler_user_db'), ['invalid-remote-schema']);
    } else {
      const baseline = readCloudBaseline('boiler_user_db');
      const merged = localCacheUsable
        ? mergeCloudSnapshots('boiler_user_db', userDB, remoteValue, baseline?.value)
        : { value: remoteValue, conflicts: [] };
      if(merged.conflicts.length) {
        recordCloudMergeConflict('boiler_user_db', userDB, remoteValue, baseline, merged.conflicts);
      } else {
        const nextRaw = JSON.stringify(merged.value);
        let cached = false;
        try {
          if(localRaw && localRaw !== nextRaw) {
            localStorage.setItem(DB_BACKUP_KEY, JSON.stringify({
              at: new Date().toISOString(),
              reason: localCacheUsable ? 'cloud-three-way-merge' : 'local-cache-invalid',
              remoteUpdatedAt: remoteUserDB.updatedAt || '',
              data: localDB,
              ...(!localCacheUsable ? { raw: localRaw } : {})
            }));
          }
          if(localRaw !== nextRaw) localStorage.setItem('boiler_user_db', nextRaw);
          cached = true;
        } catch {
          recordCloudMergeConflict('boiler_user_db', userDB, remoteValue, baseline, ['local-cache-write-failed']);
          showToast('本机缓存或备份写入失败，已暂停该项同步；请导出备份并检查浏览器存储空间。', 'error', 12000);
        }
        if(cached) {
          if(localRaw && localRaw !== nextRaw) conflictNotice = localCacheUsable
            ? '本机与云端数据已按共同基线合并，本机原数据已备份。'
            : '本机缓存格式异常，已备份原始内容并从云端恢复数据。';
          if(!cloudValuesEqual(userDB, merged.value)) { userDB = merged.value; changed = true; }
          cloudRevisions.set('boiler_user_db', remoteUserDB.found ? (remoteUserDB.updatedAt || null) : null);
          rememberCloudBaseline('boiler_user_db', remoteValue, cloudRevisions.get('boiler_user_db'));
          if(!cloudValuesEqual(merged.value, remoteValue)) queueCloudStorageSave('boiler_user_db', userDB);
        }
      }
    }
    if(changed) invalidateTubeViews();
    if(conflictNotice) {
      showToast(conflictNotice, 'warn', 9000);
      try {
        window.BTMaintenanceLog?.hook?.('system', { summary: conflictNotice });
      } catch(err) { /* 留痕失败不影响主流程 */ }
    }
  }
  function applyMaterials(remoteMaterialLibrary) {
    let changed = false;
    const localMatRaw = localStorage.getItem('boiler_material_library') || '';
    const localValue = safeParseJson(localMatRaw, null);
    const remoteValue = remoteMaterialLibrary.found ? remoteMaterialLibrary.value : [];
    const baseline = readCloudBaseline('boiler_material_library');
    if(!validCloudValue('boiler_material_library', remoteValue)) {
      recordCloudMergeConflict('boiler_material_library', localValue, remoteValue, baseline, ['invalid-remote-schema']);
    } else {
      const merged = validCloudValue('boiler_material_library', localValue)
        ? mergeCloudSnapshots('boiler_material_library', localValue, remoteValue, baseline?.value)
        : { value: remoteValue, conflicts: [] };
      if(merged.conflicts.length) recordCloudMergeConflict('boiler_material_library', localValue, remoteValue, baseline, merged.conflicts);
      else {
        const remoteMatRaw = JSON.stringify(merged.value);
        let cached = false;
        try {
          if(localMatRaw !== remoteMatRaw) {
            if(localMatRaw) localStorage.setItem(MATERIAL_BACKUP_KEY, JSON.stringify({ at: new Date().toISOString(), reason: 'cloud-three-way-merge', data: localMatRaw }));
            localStorage.setItem('boiler_material_library', remoteMatRaw);
            changed = true;
          }
          cached = true;
        } catch {
          recordCloudMergeConflict('boiler_material_library', localValue, remoteValue, baseline, ['local-cache-write-failed']);
          showToast('材料库缓存或备份写入失败，已暂停该项同步；请导出备份并检查浏览器存储空间。', 'error', 12000);
        }
        if(cached) {
          cloudRevisions.set('boiler_material_library', remoteMaterialLibrary.found ? (remoteMaterialLibrary.updatedAt || null) : null);
          rememberCloudBaseline('boiler_material_library', remoteValue, cloudRevisions.get('boiler_material_library'));
          if(!cloudValuesEqual(merged.value, remoteValue)) queueCloudStorageSave('boiler_material_library', merged.value);
        }
      }
    }
    if(changed) invalidateTubeViews();
  }
  async function syncDrawings() {
    for(let attempt = 0; attempt < 3; attempt++) {
      const remoteDrawingMeta = await (attempt ? readCurrentCloudSnapshot(DESIGN_DRAWINGS_META_KEY) : initialSnapshot(DESIGN_DRAWINGS_META_KEY));
      if(!remoteDrawingMeta || cancelled(DESIGN_DRAWINGS_META_KEY)) return;
      // 仅元数据缺失时下载旧格式。等候大文件期间若元数据已写入，重新核对，丢弃旧源。
      const remoteLegacyDrawings = remoteDrawingMeta.found === false && !remoteDrawingMeta.noLegacy
        ? await cloudStorageRequest(DESIGN_DRAWINGS_KEY) : null;
      if(cancelled(DESIGN_DRAWINGS_META_KEY)) return;
      if(remoteDrawingMeta.localReadRevision !== cloudRevisions.get(DESIGN_DRAWINGS_META_KEY)) continue;
      await syncDesignDrawingsFromCloud(remoteDrawingMeta, remoteLegacyDrawings);
      return;
    }
  }
  await Promise.all([
    syncRecords('boiler_user_db', applyUserDB),
    syncRecords('boiler_material_library', applyMaterials),
    syncDrawings()
  ]);
}
/* 图纸元数据按共同基线合并；同字段或删改冲突停写。
   旧格式内容先校验并按缺失条件上传，全部成功且元数据确认后才清理旧缓存。 */
async function syncDesignDrawingsFromCloud(remoteMeta, remoteLegacy) {
  if(!remoteMeta) return; /* 网络失败：保持本机现状 */
  const key = DESIGN_DRAWINGS_META_KEY;
  const startIds = new Set((Array.isArray(designDrawings) ? designDrawings : []).map(item => item.id));
  const legacyRaw = JSON.stringify(legacyLocalDrawings);
  let observedRevision = Object.prototype.hasOwnProperty.call(remoteMeta, 'localReadRevision')
    ? remoteMeta.localReadRevision : cloudRevisions.get(key);
  if(!validCloudValue(key, designDrawings) || (remoteMeta.found && !validCloudValue(key, remoteMeta.value))) {
    recordCloudMergeConflict(key, designDrawings, remoteMeta.value, readCloudBaseline(key), ['invalid-drawing-schema']);
    return;
  }
  const legacyItems = [];
  if(Array.isArray(legacyLocalDrawings)) legacyItems.push(...legacyLocalDrawings);
  if(remoteLegacy && remoteLegacy.found === true && Array.isArray(remoteLegacy.value)) {
    remoteLegacy.value.forEach(item => { if(item && typeof item.data === 'string') legacyItems.push(item); });
  }
  const legacyById = new Map();
  for(const item of legacyItems) {
    const meta = normalizeDrawingMeta(item);
    if(!meta || !DRAWING_DATA_RE.test(String(item.data || ''))) {
      showToast('旧格式图纸存在无法校验的条目，已保留原缓存，请核对后重试。', 'warn', 9000);
      return;
    }
    const prior = legacyById.get(meta.id);
    if(prior && (!cloudValuesEqual(prior.meta, meta) || prior.data !== item.data)) {
      recordCloudMergeConflict(key, designDrawings, remoteMeta.value, readCloudBaseline(key), ['legacy-drawing-identity-collision:' + meta.id]);
      return;
    }
    legacyById.set(meta.id, { meta, data: item.data });
  }
  const migrated = [];
  for(const { meta, data } of legacyById.values()) {
    // 旧源不能覆写同 ID 已存在的新格式内容；并发迁移相同文件可安全复用。
    const contentKey = drawingContentKey(meta.id);
    const current = await cloudStorageRequest(contentKey);
    if(!current) {
      showToast('图纸原图状态尚未确认，已保留旧缓存，请检查网络后重试。', 'warn', 9000);
      return;
    }
    if(current.found && current.value !== data) {
      recordCloudMergeConflict(key, designDrawings, remoteMeta.value, readCloudBaseline(key), ['legacy-drawing-content-conflict:' + meta.id]);
      return;
    }
    let stored = current.found ? { ok: true } : await cloudStorageWrite(contentKey, data, { baseUpdatedAt: null });
    if(stored.conflict) {
      const existing = await cloudStorageRequest(contentKey);
      if(existing?.found && existing.value === data) stored = { ok: true };
      else {
        recordCloudMergeConflict(key, designDrawings, remoteMeta.value, readCloudBaseline(key), ['legacy-drawing-content-conflict:' + meta.id]);
        return;
      }
    }
    if(!stored.ok) {
      showToast('图纸内容尚未全部同步到云端，已保留本机数据；下次启动会重试。', 'warn', 9000);
      return;
    }
    migrated.push(meta);
  }
  // 内容迁移有异步等待：不能用开始时的元数据覆盖这期间已确认的新增、改名或删除。
  for(let attempt = 0; observedRevision !== cloudRevisions.get(key) && attempt < 3; attempt++) {
    remoteMeta = await readCurrentCloudSnapshot(key);
    if(!remoteMeta) return;
    observedRevision = remoteMeta.localReadRevision;
  }
  if(observedRevision !== cloudRevisions.get(key)) return;
  const remoteList = remoteMeta.found ? remoteMeta.value : [];
  const baseline = readCloudBaseline(key);
  if(!validCloudValue(key, designDrawings) || !validCloudValue(key, remoteList)) {
    recordCloudMergeConflict(key, designDrawings, remoteList, baseline, ['invalid-drawing-schema']);
    return;
  }
  const localList = designDrawings.map(normalizeDrawingMeta);
  const candidate = localList.slice();
  const ids = new Set(candidate.map(item => item.id));
  const baselineIds = new Set((baseline?.value || []).map(item => item.id));
  migrated.forEach(meta => {
    if(ids.has(meta.id) || startIds.has(meta.id) || baselineIds.has(meta.id)) return;
    candidate.push(meta);
    ids.add(meta.id);
  });
  const merged = mergeCloudSnapshots(key, candidate, remoteList, baseline?.value);
  if(merged.conflicts.length) {
    recordCloudMergeConflict(key, candidate, remoteList, baseline, merged.conflicts);
    return;
  }
  try { localStorage.setItem(key, JSON.stringify(merged.value)); }
  catch {
    recordCloudMergeConflict(key, candidate, remoteList, baseline, ['local-drawing-cache-write-failed']);
    showToast('图纸缓存写入失败，已暂停图纸同步并保留旧缓存，请检查浏览器存储空间。', 'error', 12000);
    return;
  }
  designDrawings = merged.value;
  cloudRevisions.set(key, remoteMeta.found ? (remoteMeta.updatedAt || null) : null);
  rememberCloudBaseline(key, remoteList, cloudRevisions.get(key));
  renderDesignDrawings();
  if(!cloudValuesEqual(merged.value, remoteList.map(normalizeDrawingMeta))) {
    const persisted = await persistDrawingMeta();
    if(!persisted.ok) {
      showToast('图纸列表已在本机更新，但云端保存未确认；请检查网络后重试。', 'warn', 9000);
      return;
    }
  }
  if(migrated.length && JSON.stringify(legacyLocalDrawings) === legacyRaw) {
    try { localStorage.removeItem(DESIGN_DRAWINGS_KEY); legacyLocalDrawings = null; } catch (err) {}
  }
  if(!cloudValuesEqual(localList, designDrawings) || migrated.length) {
    const previousIds = new Set(localList.map(item => item.id));
    const remoteIds = new Set(remoteList.map(item => item.id));
    const mergedIds = new Set(designDrawings.map(item => item.id));
    const addedFromCloud = remoteList.filter(item => !previousIds.has(item.id) && mergedIds.has(item.id)).length;
    const localOnly = candidate.filter(item => !remoteIds.has(item.id) && mergedIds.has(item.id)).length;
    const parts = [];
    if(addedFromCloud) parts.push('云端新增 ' + addedFromCloud + ' 张');
    if(localOnly) parts.push('本机 ' + localOnly + ' 张已补推');
    if(migrated.length) parts.push('旧格式迁移 ' + migrated.length + ' 张');
    showToast('受热面图纸已按共同基线同步：' + parts.join('，') + '，共 ' + designDrawings.length + ' 张。', 'ok', 8000);
  }
  drawingRepairPending = true;
  startPendingDrawingRepair();
}
// 只在元数据成功合并且可写会话已确认时消费一次，避免先扫描过期列表再重复补传。
let drawingRepairPending = false;
function startPendingDrawingRepair() {
  if(!drawingRepairPending || typeof repairLocalDrawingAssets !== 'function' || !canRepairCloudDrawings()) return;
  drawingRepairPending = false;
  repairLocalDrawingAssets().catch(() => null);
}
async function loadAuthSession(startup = null) {
  if(!cloudStorageEnabled()) return;
  try {
    const result = startup && await startup;
    const response = result ? null : await fetch('/api/auth/session');
    if(result?.unauthorized || response?.status === 401) {
      location.href = '/login';
      return;
    }
    if(response && !response.ok) return;
    const session = result?.session || await response.json();
    currentAuthSession = session;
    const userEl = document.getElementById('auth-user');
    if(userEl && session.username) userEl.textContent = `账号：${session.username}${session.role === 'admin' ? '（管理员）' : ''}`;
    const resetTab = document.getElementById('password-tab-reset');
    if(resetTab) resetTab.hidden = session.role !== 'admin';
    startPendingDrawingRepair();
  } catch {
    currentAuthSession = null;
    const userEl = document.getElementById('auth-user');
    if(userEl) { userEl.textContent = '本地模式 · 数据保存在本浏览器'; userEl.title = '未连接云端服务，数据仅存储于 localStorage'; }
    const resetTab = document.getElementById('password-tab-reset');
    if(resetTab) resetTab.hidden = true;
  }
}
async function logoutUser() {
  if(!cloudStorageEnabled()) {
    location.reload();
    return;
  }
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => null);
  location.href = '/login';
}
function openPasswordManager() {
  const modal = document.getElementById('password-modal');
  if(!modal) return;
  setPasswordMessage('', '');
  switchPasswordTab('change');
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  const resetTab = document.getElementById('password-tab-reset');
  if(resetTab) resetTab.hidden = currentAuthSession?.role !== 'admin';
  setTimeout(() => document.getElementById('current-password')?.focus(), 0);
}
function closePasswordManager() {
  const modal = document.getElementById('password-modal');
  if(!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
}
function switchPasswordTab(tab) {
  const isReset = tab === 'reset' && currentAuthSession?.role === 'admin';
  const activeTab = isReset ? 'reset' : 'change';
  document.getElementById('password-tab-change')?.classList.toggle('active', activeTab === 'change');
  document.getElementById('password-tab-reset')?.classList.toggle('active', activeTab === 'reset');
  const changeForm = document.getElementById('change-password-form');
  const resetForm = document.getElementById('reset-password-form');
  if(changeForm) changeForm.hidden = activeTab !== 'change';
  if(resetForm) resetForm.hidden = activeTab !== 'reset';
  setPasswordMessage('', '');
}
function setPasswordMessage(message, type = '') {
  const messageEl = document.getElementById('password-message');
  if(!messageEl) return;
  messageEl.textContent = message;
  messageEl.className = `password-message${type ? ` ${type}` : ''}`;
}
async function submitPasswordChange(event) {
  event.preventDefault();
  if(!cloudStorageEnabled()) {
    setPasswordMessage('本地文件预览模式不能修改云端密码。', 'error');
    return;
  }
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  const body = Object.fromEntries(new FormData(form).entries());
  submitButton.disabled = true;
  setPasswordMessage('正在更新密码...', '');
  try {
    const response = await fetch('/api/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const result = await response.json().catch(() => ({}));
    if(!response.ok) throw new Error(result.error || '密码更新失败');
    form.reset();
    setPasswordMessage(result.message || '密码已更新，请重新登录。', 'ok');
    setTimeout(() => logoutUser(), 900);
  } catch (error) {
    setPasswordMessage(error.message || '密码更新失败', 'error');
  } finally {
    submitButton.disabled = false;
  }
}
async function submitAdminPasswordReset(event) {
  event.preventDefault();
  if(!cloudStorageEnabled()) {
    setPasswordMessage('本地文件预览模式不能修改云端密码。', 'error');
    return;
  }
  const form = event.currentTarget;
  const formData = new FormData(form);
  const targetUsername = String(formData.get('targetUsername') || '').trim();
  const submitButton = form.querySelector('button[type="submit"]');
  if(!targetUsername) {
    setPasswordMessage('请输入目标账号。', 'error');
    return;
  }
  submitButton.disabled = true;
  setPasswordMessage('正在重置密码...', '');
  try {
    const response = await fetch(`/api/admin/users/${encodeURIComponent(targetUsername)}/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        newPassword: formData.get('newPassword'),
        confirmPassword: formData.get('confirmPassword')
      })
    });
    const result = await response.json().catch(() => ({}));
    if(!response.ok) throw new Error(result.error || '密码重置失败');
    form.reset();
    setPasswordMessage(result.message || `已重置 ${targetUsername} 的密码。`, 'ok');
    if(currentAuthSession?.username === targetUsername) setTimeout(() => logoutUser(), 900);
  } catch (error) {
    setPasswordMessage(error.message || '密码重置失败', 'error');
  } finally {
    submitButton.disabled = false;
  }
}
document.getElementById('change-password-form')?.addEventListener('submit', submitPasswordChange);
document.getElementById('reset-password-form')?.addEventListener('submit', submitAdminPasswordReset);
document.getElementById('password-modal')?.addEventListener('click', event => {
  if(event.target?.id === 'password-modal') closePasswordManager();
});
document.addEventListener('keydown', event => {
  if(event.key === 'Escape') closePasswordManager();
});
document.getElementById('dataEditModal')?.addEventListener('click', event => {
  if(event.target?.id === 'dataEditModal') closeDataEditModal();
});
/* 图纸查看器工具栏：缩放与全屏（事件委托，重渲染面板后无需重新绑定） */
document.getElementById('dataEditModal')?.addEventListener('click', event => {
  const target = event.target && event.target.closest ? event.target.closest('[data-drawing-zoom], [data-drawing-fullscreen], [data-drawing-recover]') : null;
  if(!target) return;
  if(target.hasAttribute('data-drawing-recover')) { openDrawingViewer(target.getAttribute('data-drawing-recover'), { remoteLegacy: true }); return; }
  if(target.hasAttribute('data-drawing-fullscreen')) { toggleDrawingFullscreen(); return; }
  applyDrawingZoomAction(target.getAttribute('data-drawing-zoom'));
});
document.addEventListener('keydown', event => {
  if(event.key === 'Escape') closeDataEditModal();
});
function parseCSVLine(line) {
  const result = []; let current = ''; let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i+1] === '"') { current += '"'; i++; }
      else { inQuotes = !inQuotes; }
    } else if (char === ',' && !inQuotes) {
      result.push(current); current = '';
    } else { current += char; }
  }
  result.push(current); return result;
}
/* 必须在完整文本上解析：导出的带引号字段可以包含逗号、引号和多行检测结论。 */
function parseCSVRows(text) {
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for(let i = 0; i < text.length; i++) {
    const char = text[i];
    if(char === '"') {
      if(inQuotes && text[i + 1] === '"') { cell += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if(char === ',' && !inQuotes) {
      row.push(cell); cell = '';
    } else if((char === '\n' || char === '\r') && !inQuotes) {
      row.push(cell);
      if(row.some(value => value.trim() !== '')) rows.push(row);
      row = []; cell = '';
      if(char === '\r' && text[i + 1] === '\n') i++;
    } else cell += char;
  }
  if(inQuotes) throw new Error('CSV 引号未闭合');
  row.push(cell);
  if(row.some(value => value.trim() !== '')) rows.push(row);
  return rows;
}
function csvEscape(value) { return `"${String(value ?? '').replace(/"/g, '""')}"`; }
function saveDB() { localStorage.setItem('boiler_user_db', JSON.stringify(userDB)); localStorage.setItem(LOCAL_DB_AT_KEY, new Date().toISOString()); queueCloudStorageSave('boiler_user_db', userDB); invalidateTubeViews(); if(typeof nudgeDemoToggleOnce === 'function') nudgeDemoToggleOnce(); if(typeof applyDemoDataToggle === 'function') applyDemoDataToggle(); }
/* 维护记录（操作日志）统一入口：日志失败绝不影响主流程 */
function mlog(kind, payload) {
  try {
    if(window.BTMaintenanceLog && typeof window.BTMaintenanceLog.hook === 'function') return window.BTMaintenanceLog.hook(kind, payload);
  } catch(err) { console.warn('[维护记录] 写入失败：', err); }
  return null;
}
function getBoilerFromCode(code) {
  const match = String(code || '').trim().toUpperCase().match(/^([12])G-/);
  return match ? match[1] : '';
}
function normalizeBoiler(value) {
  const match = String(value || '').trim().match(/[12]/);
  return match ? match[0] : '';
}
function getBatchBoilerFilter() {
  const host = document.getElementById('dm-batch-boiler');
  if (host && host.classList.contains('unit-switch')) {
    const active = host.querySelector('button.active') || host.querySelector('button');
    return active?.dataset.boiler || 'all';
  }
  return host?.value || 'all';
}
/* 批量范围分段按钮（与主页机组切换同款）：点击切换、记忆在本地 */
function setDmBoilerFilter(value) {
  const host = document.getElementById('dm-batch-boiler');
  if (host) host.querySelectorAll('button').forEach(btn => btn.classList.toggle('active', btn.dataset.boiler === value));
  localStorage.setItem('boiler_dm_boiler_filter', value || 'all');
  renderDataManagerTables();
}
/* 批量数据管理：受热面多选筛选（按编码系统码），与批量范围/编码查询叠加作用于记录表与导出。
   状态为一组系统码数组；空数组 = 全部受热面。旧版本地存储的单选字符串自动迁移为数组。 */
function getDmSysFilter() {
  return [...document.querySelectorAll('#dm-sys-options input[type="checkbox"]:checked')].map(box => box.value);
}
function readDmSysSaved() {
  const raw = localStorage.getItem('boiler_dm_sys_filter') || '';
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(value => typeof value === 'string') : [];
  } catch (err) {
    return [raw];
  }
}
function setDmSysFilter(values) {
  const list = Array.isArray(values) ? values : [];
  localStorage.setItem('boiler_dm_sys_filter', JSON.stringify(list));
  document.querySelectorAll('#dm-sys-options input[type="checkbox"]').forEach(box => { box.checked = list.includes(box.value); });
  syncDmSysTrigger();
  renderDataManagerTables();
}
function dmSysSetAll(all) {
  setDmSysFilter(all ? CODE_SYSTEMS.map(item => item.sys) : []);
}
function onDmSysOptionChange() {
  localStorage.setItem('boiler_dm_sys_filter', JSON.stringify(getDmSysFilter()));
  syncDmSysTrigger();
  renderDataManagerTables();
}
function syncDmSysTrigger() {
  const text = document.getElementById('dm-sys-trigger-text');
  if (!text) return;
  const selected = getDmSysFilter();
  if (!selected.length) { text.textContent = '全部受热面'; return; }
  if (selected.length === 1) {
    const item = CODE_SYSTEMS.find(rule => rule.sys === selected[0]);
    text.textContent = item ? `${item.sys} · ${item.label}` : selected[0];
    return;
  }
  text.textContent = `已选 ${selected.length} 项受热面`;
}
function toggleDmSysPanel(event) {
  event.stopPropagation();
  const panel = document.getElementById('dm-sys-panel');
  if (!panel) return;
  panel.hidden = !panel.hidden;
  document.getElementById('dm-sys-trigger')?.setAttribute('aria-expanded', String(!panel.hidden));
}
function closeDmSysPanel() {
  const panel = document.getElementById('dm-sys-panel');
  if (panel) panel.hidden = true;
  document.getElementById('dm-sys-trigger')?.setAttribute('aria-expanded', 'false');
}
/* 编码查询：大小写不敏感的包含匹配，事件旧码/新码任一命中即保留该行 */
let dmSearchRenderTimer = 0;
function scheduleDataManagerRender() {
  if(dmSearchRenderTimer) clearTimeout(dmSearchRenderTimer);
  dmSearchRenderTimer = setTimeout(() => {
    dmSearchRenderTimer = 0;
    renderDataManagerTables();
  }, 220);
}
function getDmCodeQuery() {
  return String(document.getElementById('dm-code-search')?.value || '').trim().toUpperCase();
}
function dmRowInScope(boilerOf, codes, boilerFilter, sysFilter, codeQuery) {
  if (boilerFilter !== 'all' && boilerOf !== boilerFilter) return false;
  if (sysFilter && sysFilter.length && !codes.some(c => sysFilter.includes(getCodeSystem(c)))) return false;
  if (codeQuery && !codes.some(c => String(c || '').toUpperCase().includes(codeQuery))) return false;
  return true;
}
/* 事件类型查询：单选，选项 = 内置事件类型 + 台账中已出现的类型，空值 = 全部类型。
   与批量范围/受热面/编码查询叠加，作用于事件表、查重报告与 CSV/XLSX 导出；
   更换登记不属于事件类型口径，开启类型筛选时不参与展示与导出。 */
function readDmTypeSaved() {
  return localStorage.getItem('boiler_dm_type_filter') || '';
}
function getDmTypeFilter() {
  return String(document.getElementById('dm-type-search')?.value || '');
}
function dmTypeOptions() {
  const saved = readDmTypeSaved();
  return [...new Set([...DATA_EDIT_TYPES, ...userDB.events.map(e => String(e.type || '').trim()), saved])].filter(Boolean);
}
function syncDmTypeOptions() {
  const select = document.getElementById('dm-type-search');
  if (!select) return;
  const saved = readDmTypeSaved();
  const options = typeof cachedTubeData === 'function' ? cachedTubeData(`dm-types:${saved}`, () => dmTypeOptions()) : dmTypeOptions();
  const signature = options.join('\u0001');
  const current = select.value || readDmTypeSaved();
  if (select.dataset.signature !== signature) {
    select.innerHTML = '<option value="">全部类型</option>' + options.map(type => `<option value="${escapeHTML(type)}">${escapeHTML(type)}</option>`).join('');
    select.dataset.signature = signature;
  }
  select.value = options.includes(current) ? current : '';
  if (select.value !== readDmTypeSaved()) localStorage.setItem('boiler_dm_type_filter', select.value);
}
function setDmTypeFilter(value) {
  const select = document.getElementById('dm-type-search');
  if (select && select.value !== (value || '')) select.value = value || '';
  localStorage.setItem('boiler_dm_type_filter', value || '');
  renderDataManagerTables();
}
function dmTypeInScope(type) {
  const wanted = getDmTypeFilter();
  return !wanted || String(type || '').trim() === wanted;
}
/* 日期筛选：开始/结束日期均为空 = 不限；只填一端 = 单边限制，两端都填 = 闭区间。
   历史数据可能是 YYYY-MM / YYYY/MM/DD / YYYY年M月D日，统一折算到 YYYY-MM-DD 再比较。 */
function dmDateKey(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2}))?/);
  if (!match) return '';
  return `${match[1]}-${match[2].padStart(2, '0')}-${(match[3] || '01').padStart(2, '0')}`;
}
function getDmDateFilter() {
  return {
    from: document.getElementById('dm-date-from')?.value || '',
    to: document.getElementById('dm-date-to')?.value || ''
  };
}
function dmDateFilterActive(range = getDmDateFilter()) {
  return Boolean(range.from || range.to);
}
function dmDateInScope(value, range = getDmDateFilter()) {
  if (!dmDateFilterActive(range)) return true;
  const key = dmDateKey(value);
  if (!key) return false;
  if (range.from && key < range.from) return false;
  if (range.to && key > range.to) return false;
  return true;
}
function onDmDateFilterChange() {
  const fromEl = document.getElementById('dm-date-from');
  const toEl = document.getElementById('dm-date-to');
  if (fromEl && toEl && fromEl.value && toEl.value && fromEl.value > toEl.value) {
    const from = fromEl.value;
    fromEl.value = toEl.value;
    toEl.value = from;
    showToast('开始日期晚于结束日期，已自动对调', 'warn');
  }
  localStorage.setItem('boiler_dm_date_from', fromEl?.value || '');
  localStorage.setItem('boiler_dm_date_to', toEl?.value || '');
  renderDataManagerTables();
}
function clearDmDateFilter() {
  const fromEl = document.getElementById('dm-date-from');
  const toEl = document.getElementById('dm-date-to');
  if (fromEl) fromEl.value = '';
  if (toEl) toEl.value = '';
  localStorage.setItem('boiler_dm_date_from', '');
  localStorage.setItem('boiler_dm_date_to', '');
  renderDataManagerTables();
}
/* 查重口径：日期原文、规范管码（保留 Q/W 部位）、检查类型/内容及结果均相同。
   规格材质和来源 ID 是追溯信息，不作为重复键；测厚/硬度值不同绝不合并。 */
function dmDuplicateKey(record) {
  const date = String(record.date || '').trim();
  const code = normalizedTubeCode(record.code);
  const text = value => String(value ?? '').trim().replace(/\s+/g, ' ');
  const desc = text(record.desc);
  const thickness = text(record.thickness);
  const hardness = text(record.hardness);
  if (!date || !code || (!desc && !thickness && !hardness)) return '';
  const result = text(record.inspectionResult || record.result || (desc.match(/结果[：:]\s*([^；;，,]+)/) || [])[1]);
  return JSON.stringify([date, code, text(record.type), desc, result, thickness, hardness]);
}
function dmDuplicateGroups(records) {
  const groups = new Map();
  records.forEach(record => {
    const key = dmDuplicateKey(record);
    if (!key) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  });
  return [...groups.values()].filter(group => group.length > 1).sort((a, b) => b.length - a.length || String(b[0].date).localeCompare(String(a[0].date)));
}
/* 批量去重口径：每组保留最早录入的一条（ts 最小），其余全部列入待删除。
   只计算不修改；保留对象引用，避免 ts 缺失/撞号时误删保留项。 */
function dmDuplicateRemovals(records) {
  const removals = [];
  dmDuplicateGroups(records).forEach(group => {
    const keeper = group.reduce((oldest, record) => (Number(record.ts) || 0) < (Number(oldest.ts) || 0) ? record : oldest, group[0]);
    group.forEach(record => { if (record !== keeper) removals.push(record); });
  });
  return removals;
}
function dmToggleDuplicateReport() {
  const report = document.getElementById('dm-duplicate-report');
  if (!report) return;
  report.hidden = !report.hidden;
  renderDMTable();
}
/* 批量去重：仅处理当前筛选范围（批量范围/受热面/编码查询/事件类型）内的重复事件。 */
function dmDedupeDuplicates() {
  if (!canManageTubeData()) { showToast('当前权限为只读，不能删除数据。', 'warn'); return; }
  const filter = getBatchBoilerFilter();
  const sys = getDmSysFilter();
  const codeQuery = getDmCodeQuery();
  const dateRange = getDmDateFilter();
  const scoped = userDB.events.filter(r => dmDateInScope(r.date, dateRange) && dmTypeInScope(r.type) && dmRowInScope(eventBoiler(r), [r.code], filter, sys, codeQuery));
  const groups = dmDuplicateGroups(scoped);
  const removals = dmDuplicateRemovals(scoped);
  if (!removals.length) { showToast('当前筛选范围没有可清理的重复记录', 'info'); return; }
  if (!confirm(`确定批量去重？将保留每组最早 1 条，删除 ${removals.length} 条重复记录（共 ${groups.length} 组）。删除后不可恢复，维护记录会留痕。`)) return;
  const removeSet = new Set(removals);
  userDB.events = userDB.events.filter(event => !removeSet.has(event));
  removals.forEach(record => mlog('delete', { record, source: 'dedupe' }));
  dmSelectedTs.clear();
  saveDB();
  showToast(`批量去重完成：已删除 ${removals.length} 条重复记录，保留 ${groups.length} 组原始记录`, 'ok');
}
function renderDmDuplicateReport(records) {
  const report = document.getElementById('dm-duplicate-report');
  if (!report || report.hidden) return;
  const groups = dmDuplicateGroups(records);
  const extra = groups.reduce((sum, group) => sum + group.length - 1, 0);
  const dedupeAction = groups.length && canManageTubeData()
    ? `<div class="dm-duplicate-actions"><button type="button" class="btn" style="border-color:var(--danger); color:var(--danger);" onclick="dmDedupeDuplicates()">批量去重（删除 ${extra} 条，保留每组最早 1 条）</button></div>`
    : '';
  report.innerHTML = `<div class="dm-duplicate-head"><strong>当前筛选范围：${groups.length} 组重复、涉及 ${extra + groups.length} 条记录（超出 ${extra} 条）</strong><span>按相同日期、规范管码、检查类型/内容及结果查重；仅标记，不自动删除，可核对后手动批量去重。</span></div>` + dedupeAction +
    (groups.length ? groups.map(group => {
      const record = group[0];
      const result = record.inspectionResult || record.result || (String(record.desc || '').match(/结果[：:]\s*([^；;，,]+)/) || [])[1] || '未单独记录';
      return `<details class="dm-duplicate-group"><summary>${escapeHTML(record.date)} · ${escapeHTML(normalizedTubeCode(record.code))} · ${escapeHTML(record.type || '检查')} · ${escapeHTML(result)} <strong>× ${group.length}</strong></summary><div class="dm-duplicate-details"><div>${escapeHTML(record.desc || '测厚/硬度记录')} ${record.thickness ? `· 厚度 ${escapeHTML(record.thickness)} mm` : ''}${record.hardness ? `· 硬度 ${escapeHTML(record.hardness)} HB` : ''}</div><ul>${group.map(item => `<li>来源 ID：${escapeHTML(item.sourceId || '无（手工或旧版记录）')} · 批次：${escapeHTML(item.batch || '未记录')} · 原始管码：${escapeHTML(item.code || '')}</li>`).join('')}</ul></div></details>`;
    }).join('') : '<div class="dm-duplicate-empty">当前筛选范围内未发现符合上述条件的重复记录。</div>');
}
/* 历史系统码别名：后屏过热器由 HPGRQ 统一为 PSGRQ。
   旧码读取时归一到新码；录入/编辑/导入保存复用 normalizedTubeCode，因此新写入自动落 PSGRQ。 */
const SYSTEM_CODE_ALIASES = { HPGRQ: 'PSGRQ' };
function canonicalizeSystemAliases(value) {
  return String(value ?? '').replace(/^([12]G)-HPGRQ(?=-)/i, '$1-PSGRQ').replace(/^HPGRQ$/i, 'PSGRQ');
}
/* 方向感知归一（与 AI 助手清洗同一口径）：现场可归近一端计数，落库统一为台账规范方向。
   依赖 assistant-core 的 canonicalTubeCode；组件未加载时原样返回，不阻断保存。 */
function normalizeCodeDirection(code) {
  const core = window.BTAssistantCore;
  if (!core || typeof core.canonicalTubeCode !== 'function' || !Array.isArray(matrix) || !matrix.length) return null;
  return core.canonicalTubeCode(code, matrix);
}
function normalizedTubeCode(value) {
  const code = canonicalizeSystemAliases(String(value || '').trim().toUpperCase());
  const canonical = normalizeCodeDirection(code)?.code || code;
  /* 位置段已唯一确定物理管/弯头；历史流水数字不代表部位，统一归一到字母尾。 */
  return canonical.replace(/-([QW])\d{1,3}$/, '-$1');
}
function tubePositionKey(value) {
  const code = normalizedTubeCode(value);
  const parsed = parseTubeCode(code);
  if(!parsed || parsed.pos?.endsWith('000') && parsed.sys !== 'SLB') return code;
  return code.replace(/-[QW]\d*$/, '');
}
function sameTubeMeasurement(a, b) {
  const pa = parseTubeCode(a), pb = parseTubeCode(b);
  return normalizedTubeCode(a) === normalizedTubeCode(b) || Boolean(pa && pb && pa.partKind === pb.partKind && tubePositionKey(a) === tubePositionKey(b));
}
function isExactInspectionDate(value, precision) {
  const text = String(value || '');
  const declared = String(precision || '').trim().toLowerCase();
  if(declared && !['日', '天', 'day', 'date', '日精度', '完整日期', '年月日', 'yyyy-mm-dd'].includes(declared)) return false;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(text + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text;
}
function inspectionDateYear(value) {
  if(!isExactInspectionDate(value)) return null;
  const observedAt = Date.parse(value + 'T00:00:00.000Z');
  const year = Number(value.slice(0, 4));
  const start = Date.parse(String(year).padStart(4, '0') + '-01-01T00:00:00.000Z');
  const end = Date.parse(String(year + 1).padStart(4, '0') + '-01-01T00:00:00.000Z');
  return year + (observedAt - start) / (end - start);
}
/* 编码即管位永久身份：全部历史都挂在同一编码下；更换边界之后才算当前这根管的证据。 */
function tubeEvidenceEvents(code) {
  const position = tubePositionKey(code);
  if(typeof tubeHistoryIndex === 'function') return (tubeHistoryIndex().eventsByPosition.get(position) || []).slice();
  return userDB.events.filter(e => tubePositionKey(e.code) === position);
}
function inspectionDateWindow(value, precision) {
  const date = String(value || '').trim();
  const declared = String(precision || '').trim().toLowerCase();
  if(isExactInspectionDate(date, declared)) {
    const start = Date.parse(date + 'T00:00:00.000Z');
    return { start, end: start + 86400000, precision: 'day', label: date };
  }
  const monthly = ['月', 'month', '月精度', '年月', 'yyyy-mm'].includes(declared);
  if(!monthly && (declared || !/^\d{4}-\d{2}$/.test(date))) return null;
  if(!/^\d{4}-\d{2}$/.test(date) && !(monthly && isExactInspectionDate(date))) return null;
  const label = date.slice(0, 7);
  const start = Date.parse(label + '-01T00:00:00.000Z');
  if(!Number.isFinite(start)) return null;
  const next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { start, end: next.getTime(), precision: 'month', label };
}
function tubeServiceEvidence(code) {
  const key = tubePositionKey(code);
  const index = typeof tubeHistoryIndex === 'function' ? tubeHistoryIndex() : null;
  const replacements = index?.replacementsByPosition?.get(key) || (index ? [] : userDB.replacements.filter(r => [r.oldCode, r.newCode].some(c => c && tubePositionKey(c) === key)));
  const all = tubeEvidenceEvents(code);
  let boundary = null;
  for(const record of replacements) {
    const window = inspectionDateWindow(record.date, record.datePrecision);
    if(!window) { boundary = { uncertain: true }; break; }
    if(!boundary || window.end > boundary.end || (window.end === boundary.end && window.start < boundary.start)) boundary = window;
  }
  const current = [], pending = [], historical = [];
  for(const event of all) {
    if(!boundary) { current.push(event); continue; }
    const window = inspectionDateWindow(event.date, event.datePrecision);
    if(boundary.uncertain || !window) pending.push(event);
    else if(window.start >= boundary.end) current.push(event);
    else if(window.end <= boundary.start) historical.push(event);
    else pending.push(event);
  }
  return { current, pending, historical, boundary };
}
function currentTubeEvents(code) {
  return tubeServiceEvidence(code).current;
}
function eventBoiler(record) {
  return normalizeBoiler(record?.boiler) || getBoilerFromCode(record?.code);
}
function replacementBoiler(record) {
  return normalizeBoiler(record?.boiler) || getBoilerFromCode(record?.oldCode) || getBoilerFromCode(record?.newCode);
}
function syncDataEntryBoilerFromCode() {
  const boiler = getBoilerFromCode(document.getElementById('dm-code')?.value);
  const select = document.getElementById('dm-boiler');
  if(boiler && select) select.value = boiler;
}
function syncReplacementBoilerFromCode() {
  const boiler = getBoilerFromCode(document.getElementById('dm-oldcode')?.value) || getBoilerFromCode(document.getElementById('dm-newcode')?.value);
  const select = document.getElementById('dm-rep-boiler');
  if(boiler && select) select.value = boiler;
}
/* ts 同时用于编辑、删除和云端去重；同毫秒连续写入及导入后的时钟回拨也不能复用。 */
function nextTubeRecordTimestamp() {
  let next = Date.now();
  for(const records of [userDB.events, userDB.replacements]) {
    for(const record of records) {
      const ts = Number(record.ts);
      if(Number.isFinite(ts)) next = Math.max(next, Math.floor(ts) + 1);
    }
  }
  return next;
}
function addUserEvent() {
  let boiler = document.getElementById('dm-boiler').value;
  let code = normalizedTubeCode(document.getElementById('dm-code').value.trim().toUpperCase());
  const spec = document.getElementById('dm-spec').value.trim();
  const material = document.getElementById('dm-material').value.trim();
  const thickness = document.getElementById('dm-thickness').value.trim();
  const hardness = document.getElementById('dm-hardness').value.trim();
  const type = document.getElementById('dm-type').value;
  const date = document.getElementById('dm-date').value;
  const desc = document.getElementById('dm-desc').value.trim();
  if(!code || !date || !desc) { showToast('请填写管段编码、日期和详细数据/结论', 'warn'); return; }
  /* 炉号可选：未指定时按编码前缀推断；两侧都有值时才做一致性校验 */
  const codeBoiler = getBoilerFromCode(code);
  if(!boiler && codeBoiler) boiler = codeBoiler;
  if(boiler && codeBoiler && codeBoiler !== boiler) { showToast('所选机组与管段编码开头不一致，请核对。', 'warn'); return; }
  const normalized = normalizeCodeDirection(code);
  if(normalized) code = normalized.code;
  const newEvent = {boiler, code, spec, material, thickness, hardness, type, date, desc, ts: nextTubeRecordTimestamp()};
  userDB.events.push(newEvent);
  saveDB();
  mlog('create', { record: newEvent, source: 'manual' });
  showToast(normalized ? `保存成功（编码已按规范方向归一为 ${code}）` : '保存成功，请前往【管段综合分析】验证', 'ok');
  ['dm-code','dm-spec','dm-material','dm-thickness','dm-hardness','dm-desc'].forEach(id => document.getElementById(id).value = '');
}
function addReplacement() {
  let boiler = document.getElementById('dm-rep-boiler').value;
  let oldCode = normalizedTubeCode(document.getElementById('dm-oldcode').value.trim().toUpperCase());
  let newCode = normalizedTubeCode(document.getElementById('dm-newcode').value.trim().toUpperCase());
  const reason = document.getElementById('dm-reason').value.trim();
  const date = document.getElementById('dm-rep-date').value;
  if(!oldCode || !newCode || !date) { showToast('请填写旧管段编码、新管段编码和更换日期', 'warn'); return; }
  /* 炉号可选：未指定时按编码前缀推断；两侧都有值时才做一致性校验 */
  const oldBoiler = getBoilerFromCode(oldCode), newBoiler = getBoilerFromCode(newCode);
  if(!boiler) boiler = oldBoiler || newBoiler;
  if(boiler && ((oldBoiler && oldBoiler !== boiler) || (newBoiler && newBoiler !== boiler))) { showToast('所选机组与旧/新管段编码开头不一致，请核对。', 'warn'); return; }
  const normalizedOld = normalizeCodeDirection(oldCode);
  if(normalizedOld) oldCode = normalizedOld.code;
  const normalizedNew = normalizeCodeDirection(newCode);
  if(normalizedNew) newCode = normalizedNew.code;
  const ts = nextTubeRecordTimestamp();
  const newReplacement = {boiler, oldCode, newCode, reason, date, ts};
  userDB.replacements.push(newReplacement);
  userDB.events.push({boiler, code: oldCode, type: '报废更换', date, desc: `更换为 ${newCode}，原因：${reason}`, ts: ts + 1});
  userDB.events.push({boiler, code: newCode, type: '安装投运', date, desc: `替换 ${oldCode}，继承历史`, ts: ts + 2});
  saveDB();
  mlog('replace', { record: newReplacement, source: 'manual' });
  showToast(normalizedOld || normalizedNew ? '更换登记成功（编码已按规范方向归一）' : '更换登记成功', 'ok');
}
function canManageTubeData() {
  try { return getAssistantRole() !== 'viewer'; } catch (err) { return true; }
}
function renderDataManagerTables() {
  if(deferViewRender('datamgr')) return;
  const boilerHost = document.getElementById('dm-batch-boiler');
  if (boilerHost && boilerHost.classList.contains('unit-switch') && !boilerHost.dataset.init) {
    boilerHost.dataset.init = '1';
    const savedBoiler = localStorage.getItem('boiler_dm_boiler_filter');
    if (savedBoiler) boilerHost.querySelectorAll('button').forEach(btn => btn.classList.toggle('active', btn.dataset.boiler === savedBoiler));
  }
  const sysOptions = document.getElementById('dm-sys-options');
  if (sysOptions && !sysOptions.dataset.init) {
    sysOptions.dataset.init = '1';
    sysOptions.innerHTML = CODE_SYSTEMS.map(item =>
      '<label class="dm-multi-option"><input type="checkbox" value="' + escapeHTML(item.sys) + '" onchange="onDmSysOptionChange()"><span>' + escapeHTML(item.sys) + ' · ' + escapeHTML(item.label) + '</span></label>'
    ).join('');
    const saved = readDmSysSaved();
    sysOptions.querySelectorAll('input[type="checkbox"]').forEach(box => { box.checked = saved.includes(box.value); });
    syncDmSysTrigger();
    document.addEventListener('click', event => { if (!event.target.closest('#dm-sys-filter')) closeDmSysPanel(); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') closeDmSysPanel(); });
  }
  const dateHost = document.getElementById('dm-date-filter');
  if (dateHost && !dateHost.dataset.init) {
    dateHost.dataset.init = '1';
    const fromEl = document.getElementById('dm-date-from');
    const toEl = document.getElementById('dm-date-to');
    if (fromEl) fromEl.value = localStorage.getItem('boiler_dm_date_from') || '';
    if (toEl) toEl.value = localStorage.getItem('boiler_dm_date_to') || '';
  }
  renderDMTable(); renderReplacementTable();
}
/* 数据录入记录表里的管段编码 → 点击打开管段档案（管段分析），与操作列的编辑/删除并存 */
function dmCodeCell(code, tone) {
  if (!code) return '<td>-</td>';
  const value = escapeHTML(code);
  return `<td><button type="button" style="color:${tone || 'var(--accent)'}; font-family:'Consolas',monospace; background:none; border:none; padding:0; cursor:pointer; text-align:left; text-decoration:underline dotted; text-underline-offset:3px;" onclick="openTubeProfile('${value}')" title="打开管段档案 ${value}">${value}</button></td>`;
}
/* 批量选择：勾选行→全选/反选→批量删除（viewer 只读不可见） */
let dmSelectedTs = new Set();
/* 检测记录列表：按检查日期倒序，滚动容器内分页，每页可选 10/50/100/200 条 */
let dmPage = 1;
let dmPageSize = 50;
try { const savedSize = Number(localStorage.getItem('boiler_dm_page_size')); if ([10, 50, 100, 200].includes(savedSize)) dmPageSize = savedSize; } catch (err) {}
let dmFilterSignature = '';
let dmFilteredTs = [];
let dmTotalRows = 0;
let dmResultCache = null;
function dmInspectionTimestamp(value) {
  const match = String(value || '').trim().match(/^(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?/);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2] || 1), day = Number(match[3] || 1);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Date.UTC(year, month - 1, day);
}
function dmCompareByInspectionDateDesc(a, b) {
  // 装饰行在一次排序前计算日期；直接调用比较器的既有 API 仍接受原始事件。
  const left = Object.prototype.hasOwnProperty.call(a, 'inspectionTimestamp') ? a.inspectionTimestamp : dmInspectionTimestamp(a.date);
  const right = Object.prototype.hasOwnProperty.call(b, 'inspectionTimestamp') ? b.inspectionTimestamp : dmInspectionTimestamp(b.date);
  if (left !== null && right !== null && left !== right) return right - left;
  if (left !== null && right === null) return -1;
  if (left === null && right !== null) return 1;
  return Number(b.ts) - Number(a.ts);
}
function setDmPageSize(value) {
  const size = Number(value);
  if (![10, 50, 100, 200].includes(size)) return;
  dmPageSize = size;
  try { localStorage.setItem('boiler_dm_page_size', String(size)); } catch (err) {}
  dmPage = 1;
  renderDMTable();
}
function dmGoPage(delta) {
  const pageCount = Math.max(1, Math.ceil(dmTotalRows / dmPageSize));
  dmPage = Math.min(pageCount, Math.max(1, dmPage + delta));
  renderDMTable();
}
function renderDMTable() {
  if(deferViewRender('datamgr')) return;
  const tbody = document.getElementById('dm-table-body'); if(!tbody) return;
  syncDmTypeOptions();
  const filter = getBatchBoilerFilter();
  const sys = getDmSysFilter();
  const codeQuery = getDmCodeQuery();
  const dateRange = getDmDateFilter();
  const signature = JSON.stringify([filter, [...sys].sort(), codeQuery, getDmTypeFilter(), dateRange.from || '', dateRange.to || '']);
  if (signature !== dmFilterSignature) { dmFilterSignature = signature; dmPage = 1; }
  const revision = getTubeDataCache().revision;
  if (!dmResultCache || dmResultCache.revision !== revision || dmResultCache.signature !== signature) {
    const rows = userDB.events.filter(r => dmDateInScope(r.date, dateRange) && dmTypeInScope(r.type) && dmRowInScope(eventBoiler(r), [r.code], filter, sys, codeQuery))
      .map(row => ({ row, ts: row.ts, inspectionTimestamp: dmInspectionTimestamp(row.date) }))
      .sort(dmCompareByInspectionDateDesc).map(item => item.row);
    const timestamps = rows.map(r => Number(r.ts));
    const counts = new Map();
    timestamps.forEach(ts => counts.set(ts, (counts.get(ts) || 0) + 1));
    dmResultCache = { revision, signature, rows, timestamps, counts, visibleTs: new Set(timestamps) };
  }
  const all = dmResultCache.rows;
  dmFilteredTs = dmResultCache.timestamps;
  dmTotalRows = all.length;
  const pageCount = Math.max(1, Math.ceil(dmTotalRows / dmPageSize));
  if (dmPage > pageCount) dmPage = pageCount;
  if (dmPage < 1) dmPage = 1;
  const pageStart = (dmPage - 1) * dmPageSize;
  const pageRows = all.slice(pageStart, pageStart + dmPageSize);
  const manage = canManageTubeData();
  const visibleTs = dmResultCache.visibleTs;
  [...dmSelectedTs].forEach(ts => { if (!visibleTs.has(ts)) dmSelectedTs.delete(ts); });
  const selectTh = document.getElementById('dm-select-all-th');
  if (selectTh) selectTh.style.display = manage ? '' : 'none';
  const allBox = document.getElementById('dm-select-all');
  if (allBox) {
    const selectedCount = [...dmSelectedTs].reduce((count, ts) => count + (dmResultCache.counts.get(ts) || 0), 0);
    allBox.checked = all.length > 0 && selectedCount === all.length;
    allBox.indeterminate = selectedCount > 0 && selectedCount < all.length;
    allBox.style.display = manage ? '' : 'none';
  }
  const bar = document.getElementById('dm-batch-bar');
  if (bar) {
    const report = document.getElementById('dm-duplicate-report');
    const checkButton = `<button type="button" class="btn btn-outline" style="padding:3px 12px; font-size:11px;" onclick="dmToggleDuplicateReport()">${report && !report.hidden ? '收起查重' : '<svg class="btn-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg> 查重'}</button>`;
    if (!manage) { bar.innerHTML = checkButton; }
    else {
      const n = dmSelectedTs.size;
      bar.innerHTML = checkButton +
        '<button class="btn btn-outline" style="padding:3px 12px; font-size:11px;" onclick="dmToggleAll(true)">全选</button>' +
        '<button class="btn btn-outline" style="padding:3px 12px; font-size:11px;" onclick="dmInvertSelection()">反选</button>' +
        '<button class="btn btn-outline" style="padding:3px 12px; font-size:11px;" onclick="dmClearSelection()">清除选择</button>' +
        (n
          ? `<button class="btn" style="padding:3px 12px; font-size:11px; border-color:var(--danger); color:var(--danger);" onclick="dmDeleteSelected()"><svg class="btn-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg> 删除所选（${n}）</button>`
          : '<span style="font-size:11px; color:var(--text-dim);">勾选行后可全选/反选并批量删除</span>');
    }
  }
  renderDmDuplicateReport(all);
  const pagerSummary = document.getElementById('dm-pager-summary');
  if (pagerSummary) pagerSummary.textContent = dmTotalRows ? `共 ${dmTotalRows} 条 · 当前 ${pageStart + 1}-${Math.min(pageStart + dmPageSize, dmTotalRows)}` : '共 0 条';
  const pageLabel = document.getElementById('dm-page-label');
  if (pageLabel) pageLabel.textContent = `第 ${dmPage}/${pageCount} 页`;
  const prevBtn = document.getElementById('dm-page-prev');
  if (prevBtn) prevBtn.disabled = dmPage <= 1;
  const nextBtn = document.getElementById('dm-page-next');
  if (nextBtn) nextBtn.disabled = dmPage >= pageCount;
  const sizeSelect = document.getElementById('dm-page-size');
  if (sizeSelect && sizeSelect.value !== String(dmPageSize)) sizeSelect.value = String(dmPageSize);
  tbody.innerHTML = pageRows.map(r => {
    const ts = Number(r.ts);
    const checked = dmSelectedTs.has(ts) ? ' checked' : '';
    const action = manage
      ? `<button class="btn btn-outline" style="padding:2px 8px; font-size:11px;" onclick="openEditEvent(${ts})">编辑</button>
         <button class="btn btn-outline" style="padding:2px 8px; font-size:11px; border-color:var(--danger); color:var(--danger);" onclick="deleteEvent(${ts})">删除</button>`
      : '<span style="font-size:11px; color:var(--text-dim);">只读</span>';
    const selectCell = manage ? `<td><input type="checkbox" class="dm-row-check" data-ts="${ts}"${checked} aria-label="选择该行" onchange="dmSetSelected(${ts}, this.checked)"></td>` : '';
    return `<tr${checked ? ' style="background:var(--bg);"' : ''}>${selectCell}<td>${escapeHTML(r.date)}</td><td>${eventBoiler(r) ? escapeHTML(eventBoiler(r)) + '号' : '-'}</td>${dmCodeCell(r.code)}<td>${escapeHTML(r.spec || '-')}</td><td style="font-family:inherit">${escapeHTML(r.material || '-')}</td><td>${escapeHTML(r.thickness || '-')}</td><td>${escapeHTML(r.hardness || '-')}</td><td><span class="badge badge-sh">${escapeHTML(r.type)}</span></td><td style="font-family:inherit; max-width:300px; white-space:normal;">${escapeHTML(r.desc)}</td><td style="white-space:nowrap;">${action}</td></tr>`;
  }).join('') || `<tr><td colspan="${manage ? 11 : 10}" style="text-align:center; padding:20px;">${dmTotalRows ? '本页暂无数据' : '暂无数据'}</td></tr>`;
}
function dmSetSelected(ts, checked) {
  if (checked) dmSelectedTs.add(ts); else dmSelectedTs.delete(ts);
  renderDMTable();
}
function dmToggleAll(checked) {
  dmFilteredTs.forEach(ts => { if (checked) dmSelectedTs.add(ts); else dmSelectedTs.delete(ts); });
  renderDMTable();
}
function dmInvertSelection() {
  dmFilteredTs.forEach(ts => { if (dmSelectedTs.has(ts)) dmSelectedTs.delete(ts); else dmSelectedTs.add(ts); });
  renderDMTable();
}
function dmClearSelection() { dmSelectedTs.clear(); renderDMTable(); }
function dmDeleteSelected() {
  if (!dmSelectedTs.size) return;
  if (!canManageTubeData()) { showToast('当前权限为只读，不能删除数据。', 'warn'); return; }
  if (!confirm(`确定删除所选 ${dmSelectedTs.size} 条检测记录？删除后不可恢复（维护记录留痕）。`)) return;
  const removed = [];
  userDB.events = userDB.events.filter(e => {
    const hit = dmSelectedTs.has(Number(e.ts));
    if (hit) removed.push(e);
    return !hit;
  });
  removed.forEach(e => mlog('delete', { record: e, source: 'manual' }));
  saveDB();
  dmSelectedTs.clear();
  renderDataManagerTables();
  showToast(`已删除所选 ${removed.length} 条记录`, 'ok');
}
function deleteEvent(ts) { if(confirm('确定删除？')) { const removed = userDB.events.find(e => Number(e.ts) === Number(ts)) || null; userDB.events = userDB.events.filter(e => Number(e.ts) !== Number(ts)); saveDB(); mlog('delete', { record: removed, source: 'manual' }); } }

/* ---------------- 单条记录编辑维护（事件 / 更换登记） ----------------
 * 与 AI 助手共用同一权限口径：viewer 只读；所有修改写入维护记录留痕。 */
const DATA_EDIT_TYPES = ['测厚', '硬度', '金相分析', '无损检测', '割管取样', '检修维护', '报废更换', '安装投运'];
const DATA_EDIT_FIELD_LABELS = { boiler: '机组', code: '管段编码', spec: '规格', material: '材质', thickness: '厚度', hardness: '硬度', type: '事件类型', date: '日期', desc: '详细数据/结论', oldCode: '旧管段编码', newCode: '新管段编码', reason: '更换原因' };

/* 图纸查看器状态：与编辑弹窗共用容器，关闭弹窗时统一释放查看器对象 URL。
 * 注意查看器 URL 独立于列表缩略图缓存（ensureDrawingContent），避免关闭查看器后缩略图/再次打开失效。 */
const drawingViewer = { id: '', url: '', ownsUrl: false, scale: 1, fitScale: 1, naturalW: 0, naturalH: 0, isPdf: false };
function releaseDrawingViewer() {
  if (drawingViewer.ownsUrl && drawingViewer.url) URL.revokeObjectURL(drawingViewer.url);
  drawingViewer.id = '';
  drawingViewer.url = '';
  drawingViewer.ownsUrl = false;
  drawingViewer.scale = 1;
  drawingViewer.fitScale = 1;
  drawingViewer.naturalW = 0;
  drawingViewer.naturalH = 0;
  drawingViewer.isPdf = false;
}
function openDataEditModal(html) {
  const host = document.getElementById('dataEditModal');
  if(!host) { alert('编辑弹窗容器缺失，请刷新页面。'); return; }
  host.innerHTML = html;
  host.classList.add('open');
  host.setAttribute('aria-hidden', 'false');
}
function closeDataEditModal() {
  const host = document.getElementById('dataEditModal');
  if(!host) return;
  releaseDrawingViewer();
  host.classList.remove('open');
  host.setAttribute('aria-hidden', 'true');
  host.innerHTML = '';
}
function dataEditBoilerSelect(selectId, current) {
  const value = String(current);
  const unset = value !== '1' && value !== '2';
  return `<select id="${selectId}"><option value="" ${unset ? 'selected' : ''}>未指定（按编码推断）</option><option value="1" ${value === '1' ? 'selected' : ''}>1号机组</option><option value="2" ${value === '2' ? 'selected' : ''}>2号机组</option></select>`;
}
function openEditEvent(ts) {
  const record = userDB.events.find(e => Number(e.ts) === Number(ts));
  if(!record) { showToast('没有找到这条记录，可能已被删除。', 'warn'); return; }
  const typeOptions = [...new Set([...DATA_EDIT_TYPES, record.type].filter(Boolean))]
    .map(t => `<option value="${escapeHTML(t)}"></option>`).join('');
  openDataEditModal(`
    <div class="data-edit-panel" role="dialog" aria-modal="true" aria-labelledby="dataEditTitle">
      <div class="data-edit-head">
        <h3 id="dataEditTitle">编辑事件记录</h3>
        <button type="button" class="data-edit-close" onclick="closeDataEditModal()" aria-label="关闭">×</button>
      </div>
      <p class="data-edit-sub">${escapeHTML(record.code)} · 记录编号 ${Number(record.ts)}</p>
      <div class="form-group"><label>机组/炉号（可选）</label>${dataEditBoilerSelect('de-boiler', eventBoiler(record))}</div>
      <div class="form-group"><label>管段编码</label><input type="text" id="de-code" value="${escapeHTML(record.code)}" oninput="syncEditEventBoiler()" /></div>
      <div class="form-group"><label>规格</label><input type="text" id="de-spec" value="${escapeHTML(record.spec || '')}" /></div>
      <div class="form-group"><label>材质（可选）</label><input type="text" id="de-material" value="${escapeHTML(record.material || '')}" /></div>
      <div class="form-group"><label>厚度(mm)</label><input type="number" id="de-thickness" min="0" step="0.01" value="${escapeHTML(record.thickness || '')}" /></div>
      <div class="form-group"><label>硬度(HB)</label><input type="number" id="de-hardness" min="0" step="1" value="${escapeHTML(record.hardness || '')}" /></div>
      <div class="form-group"><label>事件类型</label><input type="text" id="de-type" list="de-type-options" value="${escapeHTML(record.type || '')}" /><datalist id="de-type-options">${typeOptions}</datalist></div>
      <div class="form-group"><label>日期${/^\d{4}$/.test(record.date || '') ? '（原记录仅有年份，请补全实际日期）' : ''}</label><input type="date" id="de-date" value="${isExactInspectionDate(record.date) ? escapeHTML(record.date) : ''}" /></div>
      <div class="form-group"><label>详细数据/结论</label><textarea id="de-desc" rows="3">${escapeHTML(record.desc || '')}</textarea></div>
      <div style="display:flex; gap:10px; margin-top:6px;">
        <button class="btn" style="flex:1;" onclick="saveEventEdit(${Number(record.ts)})"><svg class="btn-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg> 保存修改</button>
        <button class="btn btn-outline" onclick="closeDataEditModal()">取消</button>
      </div>
    </div>`);
}
function syncEditEventBoiler() {
  const boiler = getBoilerFromCode(document.getElementById('de-code')?.value);
  const select = document.getElementById('de-boiler');
  if(boiler && select) select.value = boiler;
}
function saveEventEdit(ts) {
  const target = userDB.events.find(e => Number(e.ts) === Number(ts));
  if(!target) { showToast('没有找到这条记录，可能已被删除。', 'warn'); closeDataEditModal(); return; }
  let boiler = document.getElementById('de-boiler').value;
  const code = normalizedTubeCode(document.getElementById('de-code').value.trim().toUpperCase());
  const spec = document.getElementById('de-spec').value.trim();
  const material = document.getElementById('de-material').value.trim();
  const thickness = document.getElementById('de-thickness').value.trim();
  const hardness = document.getElementById('de-hardness').value.trim();
  const type = document.getElementById('de-type').value.trim();
  const date = document.getElementById('de-date').value;
  const desc = document.getElementById('de-desc').value.trim();
  if(!code || !date || !desc) { showToast('管段编码、日期和详细数据/结论不能为空', 'warn'); return; }
  const codeBoiler = getBoilerFromCode(code);
  if(!boiler && codeBoiler) boiler = codeBoiler;
  if(boiler && codeBoiler && codeBoiler !== boiler) { showToast('所选机组与管段编码开头不一致，请核对。', 'warn'); return; }
  if(thickness !== '') {
    const num = Number(thickness);
    if(!Number.isFinite(num) || num < 0.1 || num > 100) { showToast('厚度必须是 0.1 ~ 100 之间的数字（mm），或留空', 'warn'); return; }
  }
  if(hardness !== '') {
    const num = Number(hardness);
    if(!Number.isFinite(num) || num < 1 || num > 600) { showToast('硬度必须是 1 ~ 600 之间的数字（HB），或留空', 'warn'); return; }
  }
  const changes = [['boiler', boiler], ['code', code], ['spec', spec], ['material', material], ['thickness', thickness], ['hardness', hardness], ['type', type], ['date', date], ['desc', desc]]
    .filter(([key, next]) => String(target[key] ?? '') !== next);
  if(!changes.length) { closeDataEditModal(); showToast('内容未变化，无需保存', 'info'); return; }
  changes.forEach(([key, next]) => {
    const before = String(target[key] ?? '');
    target[key] = next;
    mlog('update', { record: target, field: key, before, after: next, source: 'manual' });
  });
  saveDB();
  closeDataEditModal();
  showToast(`已保存修改（${changes.map(([key]) => DATA_EDIT_FIELD_LABELS[key] || key).join('、')}），维护记录已留痕`, 'ok');
}
function renderReplacementTable() {
  if(deferViewRender('datamgr')) return;
  const tbody = document.getElementById('dm-rep-table-body'); if(!tbody) return;
  const filter = getBatchBoilerFilter();
  const sys = getDmSysFilter();
  const codeQuery = getDmCodeQuery();
  const typeFilter = getDmTypeFilter();
  const dateRange = getDmDateFilter();
  const all = [...userDB.replacements].filter(r => dmDateInScope(r.date, dateRange) && !typeFilter && dmRowInScope(replacementBoiler(r), [r.oldCode, r.newCode], filter, sys, codeQuery)).sort((a,b) => b.ts - a.ts);
  // renderDataManagerTables 已刷新事件筛选缓存；图与两张记录表共用分页前的完整结果。
  window.BTWorkloadViz?.renderMonthly(dmResultCache?.rows || [], all, { boiler: filter, sys, codeQuery, typeFilter, dateRange });
  const manage = canManageTubeData();
  tbody.innerHTML = all.map(r => {
    const action = manage
      ? `<button class="btn btn-outline" style="padding:2px 8px; font-size:11px;" onclick="openEditReplacement(${Number(r.ts)})">编辑</button>
         <button class="btn btn-outline" style="padding:2px 8px; font-size:11px; border-color:var(--danger); color:var(--danger);" onclick="deleteReplacement(${Number(r.ts)})">删除</button>`
      : '<span style="font-size:11px; color:var(--text-dim);">只读</span>';
    return `<tr><td>${escapeHTML(r.date)}</td><td>${escapeHTML(replacementBoiler(r) || '-')}号</td>${dmCodeCell(r.oldCode)}${dmCodeCell(r.newCode, 'var(--ok)')}<td style="font-family:inherit; max-width:260px; white-space:normal;">${escapeHTML(r.reason || '-')}</td><td style="white-space:nowrap;">${action}</td></tr>`;
  }).join('') || `<tr><td colspan="6" style="text-align:center; padding:20px;">${typeFilter ? '事件类型筛选生效中，更换登记记录不参与事件类型筛选。' : (dmDateFilterActive(dateRange) ? '当前日期范围内没有更换记录。' : '暂无更换记录。可在上方“管段更换登记”表单或批量导入中登记。')}</td></tr>`;
}
function isReplacementAutoEvent(event, replacement) {
  if(!event || !replacement) return false;
  if(String(event.date || '') !== String(replacement.date || '')) return false;
  if(event.type === '报废更换' && event.code === replacement.oldCode) return true;
  if(event.type === '安装投运' && event.code === replacement.newCode) return true;
  return false;
}
function deleteReplacement(ts) {
  const record = userDB.replacements.find(r => Number(r.ts) === Number(ts));
  if(!record) return;
  const linked = userDB.events.filter(e => isReplacementAutoEvent(e, record));
  const tip = linked.length ? `本次登记自动生成的 ${linked.length} 条关联事件（报废更换/安装投运）将一并删除。` : '确定删除这条更换登记？';
  if(!confirm(`确定删除更换登记 ${record.oldCode} → ${record.newCode}？${tip}`)) return;
  userDB.replacements = userDB.replacements.filter(r => Number(r.ts) !== Number(ts));
  if(linked.length) {
    const linkedTs = new Set(linked.map(e => Number(e.ts)));
    userDB.events = userDB.events.filter(e => !linkedTs.has(Number(e.ts)));
    linked.forEach(e => mlog('delete', { record: e, source: 'manual' }));
  }
  saveDB();
  mlog('delete', { record, source: 'manual' });
  showToast(linked.length ? `已删除更换登记及 ${linked.length} 条关联事件` : '已删除更换登记', 'ok');
}
function openEditReplacement(ts) {
  const record = userDB.replacements.find(r => Number(r.ts) === Number(ts));
  if(!record) { showToast('没有找到这条更换记录，可能已被删除。', 'warn'); return; }
  openDataEditModal(`
    <div class="data-edit-panel" role="dialog" aria-modal="true" aria-labelledby="dataEditTitle">
      <div class="data-edit-head">
        <h3 id="dataEditTitle">编辑更换登记</h3>
        <button type="button" class="data-edit-close" onclick="closeDataEditModal()" aria-label="关闭">×</button>
      </div>
      <p class="data-edit-sub">${escapeHTML(record.oldCode)} → ${escapeHTML(record.newCode)}</p>
      <div class="form-group"><label>机组/炉号（可选）</label>${dataEditBoilerSelect('dr-boiler', replacementBoiler(record))}</div>
      <div class="form-group"><label>旧管段编码</label><input type="text" id="dr-oldcode" value="${escapeHTML(record.oldCode)}" oninput="syncEditReplacementBoiler()" /></div>
      <div class="form-group"><label>新管段编码</label><input type="text" id="dr-newcode" value="${escapeHTML(record.newCode)}" oninput="syncEditReplacementBoiler()" /></div>
      <div class="form-group"><label>更换原因</label><input type="text" id="dr-reason" value="${escapeHTML(record.reason || '')}" /></div>
      <div class="form-group"><label>更换日期</label><input type="date" id="dr-rep-date" value="${escapeHTML(record.date || '')}" /></div>
      <div class="alert alert-info" style="margin:6px 0 12px;"><div>ℹ</div><div>仅修改本条登记；如需调整其自动生成的“报废更换/安装投运”事件，请到事件表中单独编辑。</div></div>
      <div style="display:flex; gap:10px;">
        <button class="btn" style="flex:1;" onclick="saveReplacementEdit(${Number(record.ts)})"><svg class="btn-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg> 保存修改</button>
        <button class="btn btn-outline" onclick="closeDataEditModal()">取消</button>
      </div>
    </div>`);
}
function syncEditReplacementBoiler() {
  const boiler = getBoilerFromCode(document.getElementById('dr-oldcode')?.value) || getBoilerFromCode(document.getElementById('dr-newcode')?.value);
  const select = document.getElementById('dr-boiler');
  if(boiler && select) select.value = boiler;
}
function saveReplacementEdit(ts) {
  const target = userDB.replacements.find(r => Number(r.ts) === Number(ts));
  if(!target) { showToast('没有找到这条更换记录，可能已被删除。', 'warn'); closeDataEditModal(); return; }
  let boiler = document.getElementById('dr-boiler').value;
  const oldCode = normalizedTubeCode(document.getElementById('dr-oldcode').value.trim().toUpperCase());
  const newCode = normalizedTubeCode(document.getElementById('dr-newcode').value.trim().toUpperCase());
  const reason = document.getElementById('dr-reason').value.trim();
  const date = document.getElementById('dr-rep-date').value;
  if(!oldCode || !newCode || !date) { showToast('旧管段编码、新管段编码和更换日期不能为空', 'warn'); return; }
  const oldBoiler = getBoilerFromCode(oldCode), newBoiler = getBoilerFromCode(newCode);
  if(!boiler) boiler = oldBoiler || newBoiler;
  if(boiler && ((oldBoiler && oldBoiler !== boiler) || (newBoiler && newBoiler !== boiler))) { showToast('所选机组与旧/新管段编码开头不一致，请核对。', 'warn'); return; }
  const changes = [['boiler', boiler], ['oldCode', oldCode], ['newCode', newCode], ['reason', reason], ['date', date]]
    .filter(([key, next]) => String(target[key] ?? '') !== next);
  if(!changes.length) { closeDataEditModal(); showToast('内容未变化，无需保存', 'info'); return; }
  changes.forEach(([key, next]) => {
    const before = String(target[key] ?? '');
    target[key] = next;
    mlog('update', { record: target, field: key, before, after: next, source: 'manual' });
  });
  saveDB();
  closeDataEditModal();
  showToast(`已保存修改（${changes.map(([key]) => DATA_EDIT_FIELD_LABELS[key] || key).join('、')}）`, 'ok');
}
const EVENT_CSV_COLUMNS = ['数据分类','炉号','日期','管段编码','规格','材质','厚度(mm)','硬度(HB)','事件类型/更换原因','关联新管码','详细描述/结论'];
function downloadCSVTemplate() {
  const rows = [
    EVENT_CSV_COLUMNS.join(','),
    ['事件','1','2022-04-15','1G-SLB-WB-F000-R015-Q','Φ63.5×7.5','SA-210C','7.10','185','测厚','','标高18m处壁厚7.10mm'].map(csvEscape).join(','),
    ['事件','2','2024-05-20','2G-GGRQ-GQ-L012-F005-Q','Φ51×8','SA-213T91','6.90','210','测厚','','高过炉左往右第12排炉前往后第5根测厚6.90mm'].map(csvEscape).join(','),
    ['更换','1','2026-05-22','1G-DZRQ-GQ-4KJ-L065-Q','','','','','爆管更换','1G-DZRQ-GQ-4KJ-L065-Q','运行中发生泄漏，紧急割管更换'].map(csvEscape).join(',')
  ].join('\n');
  downloadBlob('锅炉寿命数据_录入模板.csv', '\uFEFF' + rows, 'text/csv;charset=utf-8;');
}
function exportCSV() {
  const filter = getBatchBoilerFilter();
  const sys = getDmSysFilter();
  const codeQuery = getDmCodeQuery();
  const typeFilter = getDmTypeFilter();
  const dateRange = getDmDateFilter();
  const metadata = ['检修批次', '来源ID', '日期精度', '检测结果', '测点管型'];
  let csvContent = '\uFEFF' + [...EVENT_CSV_COLUMNS, ...metadata].join(',') + '\n';
  userDB.events.filter(e => dmDateInScope(e.date, dateRange) && dmTypeInScope(e.type) && dmRowInScope(eventBoiler(e), [e.code], filter, sys, codeQuery)).forEach(e => {
    csvContent += ['事件', eventBoiler(e), e.date, e.code, e.spec, e.material, e.thickness, e.hardness, e.type, '', e.desc, e.batch, e.sourceId, e.datePrecision, e.inspectionResult, e.pipeType].map(csvEscape).join(',') + '\n';
  });
  if(!typeFilter) userDB.replacements.filter(r => dmDateInScope(r.date, dateRange) && dmRowInScope(replacementBoiler(r), [r.oldCode, r.newCode], filter, sys, codeQuery)).forEach(r => {
    csvContent += ['更换', replacementBoiler(r), r.date, r.oldCode, '', '', '', '', r.reason, r.newCode, r.reason, r.batch, r.sourceId, r.datePrecision, '', ''].map(csvEscape).join(',') + '\n';
  });
  const scope = (filter === 'all' ? '全厂' : `${filter}号机组`) + (typeFilter ? `_${typeFilter.replace(/[\\/:*?"<>|]/g, '')}` : '');
  downloadBlob(`锅炉寿命数据_${scope}_${new Date().toISOString().slice(0,10)}.csv`, csvContent, 'text/csv;charset=utf-8;');
}

// ========== 核心修复：防重复导入逻辑 ==========
function importLifecycleRows(rawRows, options = {}) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  const stats = { importedEvents: 0, importedReplacements: 0, updatedEvents: 0, skippedDuplicates: 0, skippedMismatch: 0, normalizedCount: 0, normalizationSamples: [], addedEventTs: [], addedReplacementTs: [], errors: [] };
  if(rows.length < 2) { stats.errors.push('CSV 文件为空'); return stats; }
  const headers = (rows[0] || []).map(item => String(item ?? '').replace(/^\uFEFF/, '').trim());
  const hasNewColumns = headers.includes('炉号') && headers.includes('厚度(mm)');
  const batchFilter = options.batchFilter || 'all';
  const nextTimestamp = [...userDB.events, ...userDB.replacements].reduce((latest, record) => Math.max(latest, Number(record.ts) || 0), Date.now()) + 1;
  const sourceValue = (cols, name) => headers.includes(name) ? (cols[headers.indexOf(name)] || '').trim() : '';
  let importEvents = 0, importReplacements = 0, skipDuplicates = 0, skipBoilerMismatch = 0;

  // 查重辅助函数
  const isEventExist = (event) => {
      return userDB.events.some(e =>
        e.code === event.code &&
        e.type === event.type &&
        e.date === event.date &&
        e.desc === event.desc &&
        String(e.spec || '') === String(event.spec || '') &&
        String(e.material || '') === String(event.material || '') &&
        String(e.thickness || '') === String(event.thickness || '') &&
        String(e.hardness || '') === String(event.hardness || '')
      );
  };
  const isReplacementExist = (boiler, oldCode, newCode, date, reason) => {
      return userDB.replacements.some(r => (r.boiler || getBoilerFromCode(r.oldCode)) === boiler && r.oldCode === oldCode && r.newCode === newCode && r.date === date && r.reason === reason);
  };

  for(let i = 1; i < rows.length; i++) {
    const cols = (Array.isArray(rows[i]) ? rows[i] : []).map(item => String(item ?? ''));
    if(cols.every(cell => cell.trim() === '')) continue;
    if(cols.length < 5) continue;

    const category = cols[0].trim();
    const boiler = normalizeBoiler(hasNewColumns ? cols[1] : getBoilerFromCode(cols[2] || ''));
    const date = (hasNewColumns ? cols[2] : cols[1] || '').trim();
    let code = (hasNewColumns ? cols[3] : cols[2] || '').trim().toUpperCase();
    const spec = hasNewColumns ? (cols[4] || '').trim() : '';
    const material = hasNewColumns ? (cols[5] || '').trim() : '';
    const thickness = hasNewColumns ? (cols[6] || '').trim() : '';
    const hardness = hasNewColumns ? (cols[7] || '').trim() : '';
    const typeOrReason = (hasNewColumns ? cols[8] : cols[3] || '').trim();
    let relatedCode = (hasNewColumns ? cols[9] : cols[4] || '').trim().toUpperCase();
    /* 位置编码即永久身份：历史流水数字一律归一到字母尾，跨年份记录自动聚合 */
    const canonicalCode = normalizeCodeDirection(code);
    if(canonicalCode) {
      stats.normalizationSamples.push(code + ' ≙ ' + canonicalCode.code);
      code = canonicalCode.code;
    }
    code = code.replace(/-([QW])\d{1,3}$/, '-$1');
    const canonicalRelated = normalizeCodeDirection(relatedCode);
    if(canonicalRelated) {
      stats.normalizationSamples.push(relatedCode + ' ≙ ' + canonicalRelated.code);
      relatedCode = canonicalRelated.code;
    }
    relatedCode = relatedCode.replace(/-([QW])\d{1,3}$/, '-$1');
    const desc = hasNewColumns ? ((cols[10] || '').trim()) : (cols[5] ? cols[5].trim() : '');
    const ts = nextTimestamp + i;
    const rowBoiler = boiler || getBoilerFromCode(code) || getBoilerFromCode(relatedCode);
    const codeMismatch = (getBoilerFromCode(code) && rowBoiler && getBoilerFromCode(code) !== rowBoiler) || (relatedCode && getBoilerFromCode(relatedCode) && rowBoiler && getBoilerFromCode(relatedCode) !== rowBoiler);
    const filterMismatch = batchFilter !== 'all' && rowBoiler !== batchFilter;
    if(!rowBoiler || codeMismatch || filterMismatch) {
      skipBoilerMismatch++;
      continue;
    }

    if (category === '事件' || category === 'event') {
      const eventRecord = { boiler: rowBoiler, code, spec, material, thickness, hardness, type: typeOrReason, date, desc, ts };
      const sourceId = sourceValue(cols, '来源ID');
      Object.assign(eventRecord, { sourceId, batch: sourceValue(cols, '检修批次'), datePrecision: sourceValue(cols, '日期精度'), inspectionResult: sourceValue(cols, '检测结果'), pipeType: sourceValue(cols, '测点管型') });
      /* 同来源ID=同一条源记录：内容一致按幂等跳过，描述等文本有变化就原位更新（换包迁移不产生重复） */
      if (sourceId) {
        const sameSourceIdx = userDB.events.findIndex(e => e.sourceId === sourceId);
        if (sameSourceIdx >= 0) {
          const existing = userDB.events[sameSourceIdx];
          const sameContent = ['boiler', 'code', 'spec', 'material', 'thickness', 'hardness', 'type', 'date', 'desc', 'batch', 'datePrecision', 'inspectionResult']
            .every(key => String(existing[key] || '') === String(eventRecord[key] || ''));
          if (sameContent) { skipDuplicates++; }
          else { userDB.events[sameSourceIdx] = { ...eventRecord, ts: existing.ts }; stats.updatedEvents++; importEvents++; }
          continue;
        }
        /* 带来源ID的记录只按来源ID幂等：不同来源ID即使同码同内容也全部保留——
           悬挂屏双侧拍摄/复检各是一条真实源记录，绝不因编码归一而丢条目（2026-11-01 回路编号切换口径） */
        userDB.events.push(eventRecord);
        stats.addedEventTs.push(eventRecord.ts);
        importEvents++;
        continue;
      }
      if (!isEventExist(eventRecord)) {
          userDB.events.push(eventRecord);
          stats.addedEventTs.push(eventRecord.ts);
          importEvents++;
      } else {
          skipDuplicates++;
      }
    } else if (category === '更换' || category === 'replacement') {
      const replacementBoiler = rowBoiler;
      if (!isReplacementExist(replacementBoiler, code, relatedCode, date, typeOrReason)) {
          userDB.replacements.push({ boiler: replacementBoiler, oldCode: code, newCode: relatedCode, reason: typeOrReason, date, ts, datePrecision: sourceValue(cols, '日期精度'), batch: sourceValue(cols, '检修批次'), sourceId: sourceValue(cols, '来源ID') });
          stats.addedReplacementTs.push(ts);

          const 报废desc = `更换为新管 ${relatedCode}，原因：${typeOrReason}`;
          const 报废event = { boiler: replacementBoiler, code: code, type: '报废更换', date, desc: 报废desc, ts: ts + 0.1 };
          if(!isEventExist(报废event)) {
              userDB.events.push(报废event);
              stats.addedEventTs.push(报废event.ts);
          }
          const 投运desc = `替换旧管 ${code}，继承历史数据`;
          const 投运event = { boiler: replacementBoiler, code: relatedCode, type: '安装投运', date, desc: 投运desc, ts: ts + 0.2 };
          if(!isEventExist(投运event)) {
              userDB.events.push(投运event);
              stats.addedEventTs.push(投运event.ts);
          }
          importReplacements++;
      } else {
          skipDuplicates++;
      }
    }
  }
  saveDB();
  stats.importedEvents = importEvents;
  stats.importedReplacements = importReplacements;
  stats.skippedDuplicates = skipDuplicates;
  stats.skippedMismatch = skipBoilerMismatch;
  stats.normalizedCount = stats.normalizationSamples.length;
  mlog('import', { dataset: 'events', stats: stats, fileName: options.fileName || '' });
  return stats;
}

function importCSV(event) {
  const file = event.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = function(e) {
    try {
      const text = e.target.result;
      const rawRows = parseCSVRows(text);
      if (rawRows.length < 2) { showToast('CSV 文件为空', 'warn'); return; }
      const result = importLifecycleRows(rawRows, { batchFilter: getBatchBoilerFilter(), fileName: file.name });
      showToast(`导入完成：新增事件 ${result.importedEvents} 条、更换 ${result.importedReplacements} 条${result.updatedEvents ? `、更新同源记录 ${result.updatedEvents} 条` : ''}，跳过重复 ${result.skippedDuplicates} 条${result.skippedMismatch ? `、机组不匹配 ${result.skippedMismatch} 条` : ''}${result.normalizedCount ? `、方向归一 ${result.normalizedCount} 条` : ''}`, 'ok', 6000);
    } catch (err) {
      console.error(err);
      showToast('CSV 解析失败，请检查文件格式是否正确。', 'error');
    }
  };
  reader.readAsText(file, 'UTF-8'); event.target.value = '';
}

// Excel 批量导入：转换为与 CSV 相同的网格结构后走同一条 importLifecycleRows 管线。
function normalizeImportDate(value) {
  if(value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad = n => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value ?? '').trim();
}
/* SheetJS 不再随首屏加载：导入/导出首次使用时由 BTLazy 注入。 */
async function ensureXLSXComponent() {
  if (typeof XLSX !== 'undefined') return true;
  try {
    if (window.BTLazy) await window.BTLazy.ensure('xlsx');
  } catch (err) {
    console.warn('[Excel] 组件加载失败：', err);
  }
  if (typeof XLSX !== 'undefined') return true;
  showToast('Excel 组件加载失败，请检查网络后重试。', 'error', 6000);
  return false;
}
async function importXLSX(event) {
  const file = event.target.files[0]; if (!file) return;
  if (typeof XLSX === 'undefined' && !(await ensureXLSXComponent())) { event.target.value = ''; return; }
  const reader = new FileReader();
  reader.onload = function(e) {
    try {
      const workbook = XLSX.read(new Uint8Array(e.target.result), { type: 'array', cellDates: true });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      if(!sheet) { showToast('Excel 文件中没有工作表。', 'warn'); return; }
      const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: '' })
        .map(row => row.map(cell => normalizeImportDate(cell)));
      if(grid.length < 2) { showToast('Excel 文件为空或只有表头。', 'warn'); return; }
      const headers = (grid[0] || []).map(item => String(item ?? '').trim());
      const missing = ['数据分类', '管段编码', '日期'].filter(name => !headers.includes(name));
      if(missing.length) {
        showToast('未识别到表头：缺少“' + missing.join('”“') + '”列，请使用系统提供的 Excel 模板。', 'error', 6000);
        return;
      }
      const result = importLifecycleRows(grid, { batchFilter: getBatchBoilerFilter(), fileName: file.name });
      showToast(`Excel 导入完成：新增事件 ${result.importedEvents} 条、更换 ${result.importedReplacements} 条${result.updatedEvents ? `、更新同源记录 ${result.updatedEvents} 条` : ''}，跳过重复 ${result.skippedDuplicates} 条${result.skippedMismatch ? `、机组不匹配 ${result.skippedMismatch} 条` : ''}${result.normalizedCount ? `、方向归一 ${result.normalizedCount} 条` : ''}`, 'ok', 6000);
    } catch (err) {
      console.error(err);
      showToast('Excel 解析失败，请确认使用的是系统提供的模板文件。', 'error');
    }
  };
  reader.readAsArrayBuffer(file); event.target.value = '';
}
async function downloadXLSXTemplate() {
  if (typeof XLSX === 'undefined' && !(await ensureXLSXComponent())) return;
  const headers = EVENT_CSV_COLUMNS;
  const rows = [
    { '数据分类': '事件', '炉号': '1', '日期': '2022-04-15', '管段编码': '1G-SLB-WB-F000-R015-Q', '规格': 'Φ63.5×7.5', '材质': 'SA-210C', '厚度(mm)': '7.10', '硬度(HB)': '185', '事件类型/更换原因': '测厚', '关联新管码': '', '详细描述/结论': '标高18m处壁厚7.10mm' },
    { '数据分类': '事件', '炉号': '2', '日期': '2024-05-20', '管段编码': '2G-GGRQ-GQ-L012-F005-Q', '规格': 'Φ51×8', '材质': 'SA-213T91', '厚度(mm)': '6.90', '硬度(HB)': '210', '事件类型/更换原因': '测厚', '关联新管码': '', '详细描述/结论': '高过炉左往右第12排炉前往后第5根测厚6.90mm' },
    { '数据分类': '更换', '炉号': '1', '日期': '2026-05-22', '管段编码': '1G-DZRQ-GQ-4KJ-L065-Q', '规格': '', '材质': '', '厚度(mm)': '', '硬度(HB)': '', '事件类型/更换原因': '爆管更换', '关联新管码': '1G-DZRQ-GQ-4KJ-L065-Q', '详细描述/结论': '运行中发生泄漏，紧急割管更换' }
  ];
  const sheet = XLSX.utils.json_to_sheet(rows, { header: headers });
  sheet['!cols'] = headers.map(name => ({ wch: name.length > 8 ? 22 : 14 }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, '录入模板');
  XLSX.writeFile(workbook, `锅炉寿命数据_录入模板_${new Date().toISOString().slice(0, 10)}.xlsx`);
}
function backupLocalData() { const backup = JSON.stringify({ version: 'v6.7-local-backup', exportedAt: new Date().toISOString(), data: userDB }, null, 2); downloadBlob(`锅炉本地数据备份_${new Date().toISOString().slice(0,10)}.json`, backup, 'application/json;charset=utf-8;'); }
/* 只清理本机缓存，绝不把空库推到共享云端。
   已登录云端时刷新即可重新载入；未登录时必须显式告知无法恢复。 */
function clearLocalData() {
  const total = userDB.events.length + userDB.replacements.length;
  if(total === 0) { showToast('当前没有可清理的本机缓存', 'info'); return; }
  const canRestoreFromCloud = cloudStorageEnabled() && !!currentAuthSession;
  const warn = canRestoreFromCloud
    ? `即将清理本机缓存 ${total} 条。清理前会自动导出备份；云端共享数据不受影响，刷新后可重新载入。是否继续？`
    : `即将清理本机缓存 ${total} 条。当前未连接云端，清理后无法恢复。清理前会自动导出备份，是否继续？`;
  if(!confirm(warn)) return;
  if(!confirm('请再次确认：仅清理本机缓存，云端共享数据保持不变。')) return;
  backupLocalData();
  // 清缓存不能让此前排队的保存读到空库，并把它当作用户删除同步出去。
  const key = 'boiler_user_db';
  cloudWriteEpochs.set(key, (cloudWriteEpochs.get(key) || 0) + 1);
  clearTimeout(cloudSaveTimers.get(key));
  cloudSaveTimers.delete(key);
  cloudPendingValues.delete(key);
  cloudBaselines.delete(key);
  cloudRevisions.delete(key);
  try {
    localStorage.removeItem('boiler_user_db');
    localStorage.removeItem('boiler_cloud_baseline:' + key);
    localStorage.removeItem(LOCAL_DB_AT_KEY);
    localStorage.removeItem(DB_BACKUP_KEY);
  } catch (err) { /* 存储不可用时继续清内存 */ }
  userDB = { events: [], replacements: [] };
  invalidateTubeViews();
  mlog('clear', { total, scope: 'local-cache', cloud: canRestoreFromCloud });
  if(canRestoreFromCloud) {
    showToast(`已清理本机缓存 ${total} 条，正在从云端重新载入…`, 'ok');
    setTimeout(() => location.reload(), 600);
  } else {
    showToast(`已清理本机缓存 ${total} 条（未连接云端，无法恢复）`, 'warn', 9000);
  }
}

// ========== DATA (基础数据库) ==========
const COMPONENTS = { ww: { name: '炉膛水冷壁', sys: 'SLB', badge: 'badge-ww', spec: 'Φ63.5×7.5 SA-210C、Φ159×18 20G', mat: '按材料库分项', count: 722, detail: {'前墙':'192根','后墙':'192根','侧墙':'169*2根','循环回路':'24个'} }, rsh: { name: '顶棚过热器', sys: 'RSH', badge: 'badge-sh', spec: 'Φ159×18 20G、Φ48.5×6 15CrMoG', mat: '按材料库分项', count: 128, detail: {'区域':'顶棚 CE','屏/排':'1排','管数':'128根'} }, wsh: { name: '包墙过热器', sys: 'WSH', badge: 'badge-sh', spec: 'Φ51×6 12Cr1MoVG、Φ51×7 12Cr1MoVG、Φ63.5×12 12Cr1MoVG', mat: '按材料库分项', count: 260, detail: {'区域':'前/后/侧包墙','屏/排':'1排','管数':'260根'} }, lsh: { name: '低温过热器', sys: 'DGRQ', badge: 'badge-sh', spec: 'Φ57×6 15CrMoG、Φ60×8.5 15CrMoG、Φ57×6 12Cr1MoVG、Φ57×8 12Cr1MoVG', mat: '按材料库分项', count: 112, detail: {'排数':'112排','管圈':'5根','布置':'顺列逆流'} }, psh: { name: '全大屏过热器', sys: 'DPGRQ', badge: 'badge-sh', spec: 'Φ51×7 12Cr1MoVG、Φ51×7 SA-213T91', mat: '按材料库分项', count: '6片', detail: {'小屏':'4小屏/片','管数':'14根/小屏'} }, 'hsh-p': { name: '屏式过热器', sys: 'PSGRQ', badge: 'badge-sh', spec: 'Φ60×8 12Cr1MoVG、Φ60×8 SA-213T91、Φ60×9 12Cr1MoVG、Φ60×9 SA-213TP347H、Φ54×8.5 12Cr1MoVG、Φ54×8.5 SA-213T91、Φ54×8.5 SA-213TP347H、Φ54×9 SA-213TP347H', mat: '按材料库分项', count: 21, detail: {'屏数':'21屏','管数':'13根/屏'} }, hsh: { name: '高温过热器', sys: 'GGRQ', badge: 'badge-sh', spec: 'Φ51×9 12Cr1MoVG、Φ51×8 SA-213T91、Φ51×8 SA-213TP304H、Φ51×11 SA-213T22、Φ54×7.5 SA-213TP347H、Φ54×9 SA-213T91、Φ54×11 SA-213T22、Φ54×9 12Cr1MoVG', mat: '按材料库分项', count: 32, detail: {'片数':'32片','管圈':'12管圈'} }, lrh: { name: '低温再热器', sys: 'DZRQ', badge: 'badge-rh', spec: 'Φ63.5×4 SA-210C、Φ63.5×4 15CrMoG、Φ63.5×4 12Cr1MoVG、Φ63.5×6 SA-210C、Φ63.5×6 15CrMoG', mat: '按材料库分项', count: 112, detail: {'水平':'112片','垂直':'56片'} }, hrh: { name: '高温再热器', sys: 'GZRQ', badge: 'badge-rh', spec: 'Φ60×4 12Cr1MoVG、Φ51×4 12Cr1MoVG、Φ60×4 SA-213T91、Φ60×4 SA-213TP304H、Φ60×6 SA-213T91、Φ60×5 SA-213T22、Φ51×5 SA-213T22、Φ60×5 12Cr1MoVG', mat: '按材料库分项', count: 64, detail: {'片数':'64片','管圈':'7管圈'} }, eco: { name: '省煤器', sys: 'SMQ', badge: 'badge-eco', spec: 'Φ51×6 SA-210C、Φ60×9 SA-210C、Φ159×18 20G', mat: '按材料库分项', count: 124, detail: {'排数':'124排 × 3管圈（U上组/D下组）','吊挂管':'112根（F001前/F002后）'} } };
const MATERIAL_LIBRARY_KEY = 'boiler_material_library';
const MATERIAL_COMPONENT_BY_TAB = { ww:'炉膛水冷壁', rsh:'顶棚过热器', wsh:'包墙过热器', lsh:'低温过热器', psh:'全大屏过热器', 'hsh-p':'屏式过热器', hsh:'高温过热器', lrh:'低温再热器', hrh:'高温再热器', eco:'省煤器' };
const MATERIAL_COLUMNS = ['部件名称','系统代码','分段/位置','结构形式','规格型号','管径','壁厚','材质','库存根数','库存总长度(m)','预留位置','备注'];
const MATERIAL_LIBRARY = [
  ...['51', '54'].map(diameter => ({ component: '高温过热器', sys: 'GGRQ', position: `出口集箱侧蛇形管 T91 · Φ${diameter}×11`, shape: '蛇形管', spec: `Φ${diameter}×11`, diameter, wallThickness: '11', material: 'SA-213T91', stockQty: '', totalLengthM: '', reserveLocation: '', remark: '148M211-0 分段基准与 2026 年 1 号机 C 修记录；规格材质已登记，限值待提供批准依据。' })),
  { component:'省煤器', sys:'SMQ', position:'1 省煤器蛇形管', shape:'蛇形管', spec:'Φ51×6', diameter:'51', wallThickness:'6', material:'SA-210C', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号1；直管附加壁厚0.6mm，弯管附加壁厚1.7475mm' },
  { component:'省煤器', sys:'SMQ', position:'2 省煤器吊挂管', shape:'直管', spec:'Φ60×9', diameter:'60', wallThickness:'9', material:'SA-210C', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号2；直管附加壁厚0.9mm，弯管附加壁厚1.872mm' },
  { component:'省煤器', sys:'SMQ', position:'3 省煤器至锅筒连接管', shape:'连接管', spec:'Φ159×18', diameter:'159', wallThickness:'18', material:'20G', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号3；直管附加壁厚1.4mm，弯管附加壁厚3.11mm' },
  { component:'炉膛水冷壁', sys:'SLB', position:'4 水冷壁管', shape:'直管', spec:'Φ63.5×7.5', diameter:'63.5', wallThickness:'7.5', material:'SA-210C', inUseQty:'722根', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号4；直管附加壁厚0.75mm，弯管附加壁厚1.29mm' },
  { component:'顶棚过热器', sys:'RSH', position:'5 汽包至顶棚连接管', shape:'连接管', spec:'Φ159×18', diameter:'159', wallThickness:'18', material:'20G', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号5；直管附加壁厚1.4mm，弯管附加壁厚3.11mm' },
  { component:'炉膛水冷壁', sys:'SLB', position:'6 下水连接管', shape:'连接管', spec:'Φ159×18', diameter:'159', wallThickness:'18', material:'20G', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号6；直管附加壁厚1.4mm，弯管附加壁厚3.11mm' },
  { component:'顶棚过热器', sys:'RSH', position:'7 顶棚管', shape:'直管', spec:'Φ48.5×6', diameter:'48.5', wallThickness:'6', material:'15CrMoG', inUseQty:'128根', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号7；直管附加壁厚1.1mm，弯管附加壁厚1.91mm' },
  { component:'包墙过热器', sys:'WSH', position:'8 包墙管（一；顶部）', shape:'直管', spec:'Φ51×6', diameter:'51', wallThickness:'6', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号8；直管附加壁厚1.1mm，弯管附加壁厚1.64mm' },
  { component:'包墙过热器', sys:'WSH', position:'9 包墙管（二）', shape:'直管', spec:'Φ51×7', diameter:'51', wallThickness:'7', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号9；直管附加壁厚1.2mm，弯管附加壁厚2.145mm' },
  { component:'包墙过热器', sys:'WSH', position:'10 包墙管（三）', shape:'直管', spec:'Φ63.5×12', diameter:'63.5', wallThickness:'12', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号10；直管附加壁厚1.7mm，弯管附加壁厚3.32mm' },
  { component:'低温过热器', sys:'DGRQ', position:'11 低过管子（一）', shape:'蛇形管', spec:'Φ57×6', diameter:'57', wallThickness:'6', material:'15CrMoG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号11；直管附加壁厚1.1mm，弯管附加壁厚1.748mm' },
  { component:'低温过热器', sys:'DGRQ', position:'12 低过管子（二）', shape:'蛇形管', spec:'Φ60×8.5', diameter:'60', wallThickness:'8.5', material:'15CrMoG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号12；直管附加壁厚1.35mm，弯管附加壁厚/' },
  { component:'低温过热器', sys:'DGRQ', position:'13 低过管子（三）', shape:'蛇形管', spec:'Φ57×6', diameter:'57', wallThickness:'6', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号13；直管附加壁厚1.1mm，弯管附加壁厚1.748mm' },
  { component:'低温过热器', sys:'DGRQ', position:'14 低过管子（四）', shape:'蛇形管', spec:'Φ57×8', diameter:'57', wallThickness:'8', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号14；直管附加壁厚1.3mm，弯管附加壁厚2.164mm' },
  { component:'全大屏过热器', sys:'DPGRQ', position:'15 全大屏管子（一）', shape:'管子', spec:'Φ51×7', diameter:'51', wallThickness:'7', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号15；直管附加壁厚1.2mm，弯管附加壁厚1.956mm' },
  { component:'全大屏过热器', sys:'DPGRQ', position:'16 全大屏管子（二）', shape:'管子', spec:'Φ51×7', diameter:'51', wallThickness:'7', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第47页序号16；直管附加壁厚0.7mm，弯管附加壁厚1.456mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'17 屏式过热器管（一）', shape:'管子', spec:'Φ54×9', diameter:'54', wallThickness:'9', material:'SA-213TP347H', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号17；直管附加壁厚0.9mm，弯管附加壁厚2.7853mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'18 屏式过热器管（二）', shape:'管子', spec:'Φ54×8.5', diameter:'54', wallThickness:'8.5', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号18；直管附加壁厚0.85mm，弯管附加壁厚1.9975mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'19 屏式过热器管（三）', shape:'管子', spec:'Φ54×8.5', diameter:'54', wallThickness:'8.5', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号19；直管附加壁厚1.35mm，弯管附加壁厚2.88mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'20 屏式过热器管（四）', shape:'管子', spec:'Φ54×8.5', diameter:'54', wallThickness:'8.5', material:'SA-213TP347H', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号20；直管附加壁厚0.85mm，弯管附加壁厚1.9975mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'21 屏式过热器管（五）', shape:'管子', spec:'Φ60×8', diameter:'60', wallThickness:'8', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号21；直管附加壁厚0.8mm，弯管附加壁厚1.88mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'22 屏式过热器管（六）', shape:'管子', spec:'Φ60×9', diameter:'60', wallThickness:'9', material:'SA-213TP347H', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号22；直管附加壁厚0.9mm，弯管附加壁厚2.115mm' },
  { component:'屏式过热器', sys:'PSGRQ', position:'23 屏式过热器管（七）', shape:'管子', spec:'Φ60×8', diameter:'60', wallThickness:'8', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号23；直管附加壁厚1.3mm，弯管附加壁厚2.74mm' },
  { component:'高温过热器', sys:'GGRQ', position:'24 高过管子（一）', shape:'管子', spec:'Φ51×9', diameter:'51', wallThickness:'9', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号24；直管附加壁厚1.4mm，弯管附加壁厚2.615mm' },
  { component:'高温过热器', sys:'GGRQ', position:'25 高过管子（二）', shape:'管子', spec:'Φ51×8', diameter:'51', wallThickness:'8', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号25；直管附加壁厚0.8mm，弯管附加壁厚1.88mm' },
  { component:'高温过热器', sys:'GGRQ', position:'26 高过管子（三）', shape:'管子', spec:'Φ51×8', diameter:'51', wallThickness:'8', material:'SA-213TP304H', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号26；直管附加壁厚0.8mm，弯管附加壁厚1.88mm' },
  { component:'高温过热器', sys:'GGRQ', position:'27 高过管子（四）', shape:'管子', spec:'Φ51×11', diameter:'51', wallThickness:'11', material:'SA-213T22', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号27；直管附加壁厚1.1mm，弯管附加壁厚2.585mm' },
  { component:'高温过热器', sys:'GGRQ', position:'28 高过管子（五）', shape:'管子', spec:'Φ54×7.5', diameter:'54', wallThickness:'7.5', material:'SA-213TP347H', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号28；直管附加壁厚0.75mm，弯管附加壁厚1.7625mm' },
  { component:'高温过热器', sys:'GGRQ', position:'29 高过管子（六）', shape:'管子', spec:'Φ54×9', diameter:'54', wallThickness:'9', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号29；直管附加壁厚0.9mm，弯管附加壁厚/' },
  { component:'高温过热器', sys:'GGRQ', position:'30 高过管子（七）', shape:'管子', spec:'Φ54×11', diameter:'54', wallThickness:'11', material:'SA-213T22', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号30；直管附加壁厚1.1mm，弯管附加壁厚2.585mm' },
  { component:'高温过热器', sys:'GGRQ', position:'31 高过管子（八）', shape:'管子', spec:'Φ54×9', diameter:'54', wallThickness:'9', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号31；直管附加壁厚1.4mm，弯管附加壁厚2.615mm' },
  { component:'高温再热器', sys:'GZRQ', position:'32 高温再热器管（一）', shape:'管子', spec:'Φ60×4', diameter:'60', wallThickness:'4', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号32；直管附加壁厚0.9mm，弯管附加壁厚1.332mm' },
  { component:'高温再热器', sys:'GZRQ', position:'33 高温再热器管（二）', shape:'管子', spec:'Φ51×4', diameter:'51', wallThickness:'4', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第48页序号33；直管附加壁厚0.9mm，弯管附加壁厚1.26mm' },
  { component:'高温再热器', sys:'GZRQ', position:'34 高温再热器管（三）', shape:'管子', spec:'Φ60×4', diameter:'60', wallThickness:'4', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号34；直管附加壁厚0.4mm，弯管附加壁厚0.832mm' },
  { component:'高温再热器', sys:'GZRQ', position:'35 高温再热器管（四）', shape:'管子', spec:'Φ60×4', diameter:'60', wallThickness:'4', material:'SA-213TP304H', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号35；直管附加壁厚0.9mm，弯管附加壁厚1.332mm' },
  { component:'高温再热器', sys:'GZRQ', position:'36 高温再热器管（五）', shape:'管子', spec:'Φ60×6', diameter:'60', wallThickness:'6', material:'SA-213T91', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号36；直管附加壁厚0.6mm，弯管附加壁厚1.248mm' },
  { component:'高温再热器', sys:'GZRQ', position:'37 高温再热器管（六）', shape:'管子', spec:'Φ60×5', diameter:'60', wallThickness:'5', material:'SA-213T22', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号37；直管附加壁厚0.5mm，弯管附加壁厚1.04mm' },
  { component:'高温再热器', sys:'GZRQ', position:'38 高温再热器管（七）', shape:'管子', spec:'Φ51×5', diameter:'51', wallThickness:'5', material:'SA-213T22', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号38；直管附加壁厚0.5mm，弯管附加壁厚1.175mm' },
  { component:'高温再热器', sys:'GZRQ', position:'39 高温再热器管（八）', shape:'管子', spec:'Φ60×5', diameter:'60', wallThickness:'5', material:'12Cr1MoVG', inUseQty:'', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号39；直管附加壁厚1mm，弯管附加壁厚1.54mm' },
  { component:'低温再热器', sys:'DZRQ', position:'40 低再管（一）', shape:'水平段管圈', spec:'Φ63.5×4', diameter:'63.5', wallThickness:'4', material:'SA-210C', inUseQty:'98片×6管圈', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号40；直管附加壁厚0.4mm，弯管附加壁厚0.832mm；低再水平段下三组材料为SA-210C' },
  { component:'低温再热器', sys:'DZRQ', position:'41 低再管（二）', shape:'水平段管圈', spec:'Φ63.5×4', diameter:'63.5', wallThickness:'4', material:'15CrMoG', inUseQty:'98片×6管圈', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号41；直管附加壁厚0.9mm，弯管附加壁厚1.332mm；第五级水平管组材料为15CrMoG' },
  { component:'低温再热器', sys:'DZRQ', position:'42 低再管（三）', shape:'出口垂直段管屏', spec:'Φ63.5×4', diameter:'63.5', wallThickness:'4', material:'12Cr1MoVG', inUseQty:'49屏×12管圈', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号42；直管附加壁厚0.9mm，弯管附加壁厚1.332mm；出口垂直段材料为12Cr1MoVG' },
  { component:'低温再热器', sys:'DZRQ', position:'43 低再管（四）', shape:'支撑耳板外圈管', spec:'Φ63.5×6', diameter:'63.5', wallThickness:'6', material:'SA-210C', inUseQty:'按支撑耳板位置', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号43；直管附加壁厚1.1mm，弯管附加壁厚1.8144mm；支撑耳板外圈管' },
  { component:'低温再热器', sys:'DZRQ', position:'44 低再管（五）', shape:'支撑耳板外圈管', spec:'Φ63.5×6', diameter:'63.5', wallThickness:'6', material:'15CrMoG', inUseQty:'按支撑耳板位置', stockQty:'', totalLengthM:'', reserveLocation:'', remark:'第49页序号44；直管附加壁厚1.1mm，弯管附加壁厚1.748mm；支撑耳板外圈管' }
];
const SH_HEADERS = [{n:1,name:'顶棚进口集箱',spec:'φ273×45',mat:'20G'},{n:2,name:'高过出口集箱',spec:'φ609.6×110',mat:'12Cr1MoVG'}];
const RH_HEADERS = [{n:1,name:'低再进口集箱',spec:'φ559×30',mat:'20G'},{n:2,name:'高再出口集箱',spec:'φ711×40',mat:'12Cr1MoVG'}];
// 省煤器集箱（图纸148M3-0 + 用户确认2026-11-08）：进口/中间Ⅰ Φ406.4×52 SA-106C，中间Ⅱ（2只）Φ273×45 SA-106C，出口 Φ273×40 20G。
const ECO_HEADERS = [{n:1,name:'省煤器进口集箱',spec:'Φ406.4×52',mat:'SA-106C'},{n:2,name:'省煤器中间集箱Ⅰ',spec:'Φ406.4×52',mat:'SA-106C'},{n:3,name:'省煤器中间集箱Ⅱ（2只）',spec:'Φ273×45',mat:'SA-106C'},{n:4,name:'省煤器出口集箱',spec:'Φ273×40',mat:'20G'}];
/* 演示数据三态开关（默认自动）：无真实数据显示演示，检测到真实录入即自动隐藏；
   可强制开（对照演示）/ 强制关。关闭或自动隐藏后，示范管段从预警/档案/搜索/AI 分析中完全消失。 */
const DEMO_DATA_KEY = 'blcms-demo-data';
function demoDataPref() {
  try { const pref = localStorage.getItem(DEMO_DATA_KEY); return pref === 'on' || pref === 'off' ? pref : 'auto'; } catch (err) { return 'auto'; }
}
function hasRealTubeData() { return (typeof userDB !== 'undefined' && Array.isArray(userDB.events) && userDB.events.length > 0); }
function demoDataEnabled() {
  const pref = demoDataPref();
  if(pref === 'on') return true;
  if(pref === 'off') return false;
  return !hasRealTubeData(); /* 自动：真实数据到位即隐藏演示 */
}
function systemLifecycleData() { return demoDataEnabled() ? LIFECYCLE_DATA : {}; }
/* 样例数据键是历史写法（-Q001）；按物理身份匹配，新旧编码都能查到同一条。 */
function findLifecycleEntry(code) {
  const target = normalizedTubeCode(code);
  if(!target) return null;
  const data = systemLifecycleData();
  if(data[target]) return data[target];
  for(const [key, value] of Object.entries(data)) {
    if(normalizedTubeCode(key) === target) return value;
  }
  return null;
}
function applyDemoDataToggle() {
  const btn = document.getElementById('demo-data-toggle');
  if(!btn) return;
  const pref = demoDataPref();
  btn.textContent = pref === 'auto' ? '演示·自动' : (pref === 'on' ? '演示·开' : '演示·关');
  btn.classList.toggle('is-hidden', !demoDataEnabled());
  btn.title = pref === 'auto'
    ? '演示数据：自动（' + (demoDataEnabled() ? '当前显示，录入真实数据后自动隐藏' : '已因真实数据自动隐藏') + '），点击强制打开'
    : pref === 'on' ? '演示数据：强制显示（与真实数据并存），点击强制隐藏' : '演示数据：已强制隐藏，点击恢复自动';
}
function refreshAfterDemoToggle() {
  invalidateTubeViews();
}
function toggleDemoData() {
  const order = ['auto', 'on', 'off'];
  const next = order[(order.indexOf(demoDataPref()) + 1) % order.length];
  try { localStorage.setItem(DEMO_DATA_KEY, next); } catch (err) { /* 忽略 */ }
  applyDemoDataToggle();
  refreshAfterDemoToggle();
  const message = next === 'auto'
    ? '演示数据回到自动：' + (demoDataEnabled() ? '暂无真实数据，显示演示。' : '检测到真实数据，演示已隐藏。')
    : next === 'on'
      ? '已强制显示演示数据（与真实数据并存，适合对照讲解）。'
      : '已强制隐藏演示数据：预警、档案、分析与待处置任务只使用真实录入。';
  showToast(message, 'info', 6000);
}
/* 自动模式下首次出现真实数据时提示一次（演示已被自动隐藏） */
function nudgeDemoToggleOnce() {
  if(demoDataPref() !== 'auto' || !hasRealTubeData()) return;
  try {
    if(sessionStorage.getItem('blcms-demo-auto')) return;
    sessionStorage.setItem('blcms-demo-auto', '1');
  } catch (err) { return; }
  showToast('检测到真实数据，演示管段已自动隐藏；如需对照可在左下角强制打开。', 'info', 8000);
}

const LIFECYCLE_DATA = {
  '2G-SLB-WB-F000-R025-Q001': { name: '2号炉水冷壁前墙炉右往左第25根', spec: 'Φ63.5×7.5 · SA-210C', install: '2016-03-10', hours: 72540, status: 'ok', risk: '状态良好', timeline: [{date:'2016-03-10',t:'安装',d:'壁厚7.5'},{date:'2025-11-11',t:'测厚',d:'壁厚6.8'}] },
  '1G-GGRQ-GQ-L012-F005-Q001': { name: '1号炉高温过热器炉左往右第12排炉前往后第5根', spec: 'Φ51×8 · SA-213T91', install: '2018-06-15', hours: 58720, status: 'warn', risk: '蠕变损伤68%', timeline: [{date:'2018-06-15',t:'安装',d:'合格'},{date:'2025-12-15',t:'评估',d:'剩余寿命8.2万h'}] },
  '2G-GZRQ-GQ-L032-F004-Q001': { name: '2号炉高温再热器炉左往右第32排炉前往后第4根', spec: 'Φ60×4 · SA-213TP304H', install: '2017-11-05', hours: 65830, status: 'danger', risk: '壁厚减薄至3.3mm', timeline: [{date:'2017-11-05',t:'安装',d:'壁厚4.0'},{date:'2025-09-15',t:'测厚',d:'壁厚3.3'}] },
  '1G-DPGRQ-GQ-L001-F002-F007-Q001': { name: '1号炉全大屏过热器第1片第2小屏炉前往后第7根', spec: 'Φ51×7 · 12Cr1MoVG', install: '2017-05-20', hours: 68900, status: 'warn', risk: '屏底结渣区需关注', timeline: [{date:'2017-05-20',t:'安装',d:'合格'},{date:'2026-01-10',t:'测厚',d:'壁厚6.2'}] },
  '2G-PSGRQ-GQ-L015-F009-Q001': { name: '2号炉后屏过热器炉左往右第15屏炉前往后第9根', spec: 'Φ54×9 · SA-213TP347H', install: '2018-03-18', hours: 60110, status: 'warn', risk: '高温腐蚀区金相复查', timeline: [{date:'2018-03-18',t:'安装',d:'合格'},{date:'2025-10-20',t:'金相',d:'组织轻度球化'}] },
  '1G-DGRQ-GQ-2KJ-L045-D003-Q001': { name: '1号炉低温过热器第2检修空间第45排自下而上第3根', spec: 'Φ57×6 · 15CrMoG', install: '2016-08-02', hours: 71230, status: 'ok', risk: '状态良好', timeline: [{date:'2016-08-02',t:'安装',d:'壁厚6.0'},{date:'2025-06-18',t:'测厚',d:'壁厚5.4'}] },
  '1G-DZRQ-GQ-4KJ-L065-Q001': { name: '1号炉低温再热器第4检修空间炉左往右第65排', spec: 'Φ63.5×4 · SA-210C', install: '2015-12-11', hours: 76850, status: 'ok', risk: '状态良好', timeline: [{date:'2015-12-11',t:'安装',d:'壁厚4.0'},{date:'2025-04-05',t:'测厚',d:'壁厚3.7'}] },
  '2G-SLB-LHD-F000-L016-Q001': { name: '2号炉冷灰斗前坡炉左往右第16根', spec: 'Φ63.5×7.5 · SA-210C', install: '2016-03-10', hours: 72540, status: 'warn', risk: '灰斗冲刷区磨损', timeline: [{date:'2016-03-10',t:'安装',d:'壁厚7.5'},{date:'2025-08-22',t:'测厚',d:'壁厚5.9'}] },
  '2G-SLB-RSQ-J1-A03-Q001': { name: '2号炉燃烧器区域1号角A层第3喷口', spec: 'Φ63.5×7.5 · SA-210C', install: '2016-03-10', hours: 72540, status: 'ok', risk: '状态良好', timeline: [{date:'2016-03-10',t:'安装',d:'合格'},{date:'2025-05-30',t:'测厚',d:'壁厚7.0'}] }
};
const matrix = [
  { name:'水冷壁-前墙', sys:'SLB', comp:'WB', pos:'F000', dirs:['R','L'], tMax:192, spec:'Φ63.5×7.5 SA-210C、Φ159×18 20G', mat:'按材料库分项', badge:'badge-ww' },
  { name:'水冷壁-后墙', sys:'SLB', comp:'WB', pos:'B000', dirs:['R','L'], tMax:192, spec:'Φ63.5×7.5 SA-210C、Φ159×18 20G', mat:'按材料库分项', badge:'badge-ww' },
  { name:'水冷壁-左墙（B侧）', sys:'SLB', comp:'WB', pos:'L000', dirs:['F','B'], tMax:169, spec:'Φ63.5×7.5 SA-210C、Φ159×18 20G', mat:'按材料库分项', badge:'badge-ww' },
  { name:'水冷壁-右墙（A侧）', sys:'SLB', comp:'WB', pos:'R000', dirs:['F','B'], tMax:169, spec:'Φ63.5×7.5 SA-210C、Φ159×18 20G', mat:'按材料库分项', badge:'badge-ww' },
  { name:'冷灰斗-前坡', sys:'SLB', comp:'LHD', pos:'F000', dirs:['L','R'], tMax:96, spec:'Φ63.5×7.5 SA-210C', mat:'按材料库分项', badge:'badge-ww' },
  { name:'冷灰斗-后坡', sys:'SLB', comp:'LHD', pos:'B000', dirs:['L','R'], tMax:96, spec:'Φ63.5×7.5 SA-210C', mat:'按材料库分项', badge:'badge-ww' },
  { name:'燃烧器区域', sys:'SLB', comp:'RSQ', special:'rsq', corners:[1,4], layers:['A','B','C','D','E','F'], nozzles:[1,8], spec:'Φ63.5×7.5 SA-210C', mat:'按材料库分项', badge:'badge-ww' },
  /* 大屏：编号数回路（148M216-0，2026-11-01确认）——每片4小屏×14回路，小屏号台账固定炉前起算 F001~F004，
     现场炉后起算的 B001~B004 由归一闪镜为 F004~F001；入口段F00k/出口段B00k/底弯W记入口段位 */
  { name:'全大屏过热器', sys:'DPGRQ', comp:'GQ', posLetters:['L','R'], pMax:6, pos2Letters:['F','B'], p2Max:4, dirs:['F','B'], tMax:14, loopPairing: true, spec:'Φ51×7 12Cr1MoVG、Φ51×7 SA-213T91', mat:'按材料库分项', badge:'badge-sh' },
  /* 后屏：编号数腿，回路k=F00k+F(27−k)，13回路/26管位（图纸148M215-0，2026-11-01确认） */
  /* 后屏：编号数回路（148M215-0，2026-11-01确认），入口段F00k/出口段B00k/底弯W记入口段位，13回路 */
  { name:'后屏过热器', sys:'PSGRQ', comp:'GQ', posLetters:['L','R'], pMax:21, dirs:['F','B'], tMax:13, loopPairing: true, spec:'Φ60×8 12Cr1MoVG、Φ60×8 SA-213T91、Φ60×9 12Cr1MoVG、Φ60×9 SA-213TP347H、Φ54×8.5 12Cr1MoVG、Φ54×8.5 SA-213T91、Φ54×8.5 SA-213TP347H、Φ54×9 SA-213TP347H', mat:'按材料库分项', badge:'badge-sh' },
  /* 高过：统一回路编号（2026-11-01）——入口段F00k、出口段B00k、底弯W记入口段位，12回路；历史腿号F013–F024由归一自动迁移 */
  { name:'高温过热器', sys:'GGRQ', comp:'GQ', posLetters:['L','R'], pMax:32, dirs:['F','B'], tMax:12, loopPairing: true, spec:'Φ51×9 12Cr1MoVG、Φ51×8 SA-213T91、Φ51×8 SA-213TP304H、Φ51×11 SA-213T22、Φ54×7.5 SA-213TP347H、Φ54×9 SA-213T91、Φ54×11 SA-213T22、Φ54×9 12Cr1MoVG', mat:'按材料库分项', badge:'badge-sh' },
  /* 集箱进出口侧蛇形管段（2026-11-15 炉顶大包检测口径）：L{片}-{B出口腿|F进口腿}{根001~024}-SQ-{U上部|D下部}，
     双向进台账（dualDir，U/D 互不镜像）；出口侧 EXOUT 固定 B 腿、进口侧 EXIN 固定 F 腿，与 32片×12管圈 管屏行同范围 */
  { name:'高温过热器出口集箱侧蛇形管', sys:'GGRQ', comp:'EXOUT', posLetters:['L','R'], pMax:32, pos2Letters:['B'], p2Max:24, dirs:['U','D'], tubeOptional:true, dualDir:true, segSuffix:'SQ', dirLabels:{U:'蛇形管上部', D:'蛇形管下部'}, spec:'按材料库分项', mat:'按材料库分项', badge:'badge-sh' },
  { name:'高温过热器进口集箱侧蛇形管', sys:'GGRQ', comp:'EXIN', posLetters:['L','R'], pMax:32, pos2Letters:['F'], p2Max:24, dirs:['U','D'], tubeOptional:true, dualDir:true, segSuffix:'SQ', dirLabels:{U:'蛇形管上部', D:'蛇形管下部'}, spec:'按材料库分项', mat:'按材料库分项', badge:'badge-sh' },
  /* 高再：7回路，F001~F007 入口腿、B001~B007 出口腿；底弯W统一记F位，历史超范围管位待核 */
  { name:'高温再热器', sys:'GZRQ', comp:'GQ', posLetters:['L','R'], pMax:64, dirs:['F','B'], tMax:7, loopPairing:true, spec:'Φ60×4 12Cr1MoVG、Φ51×4 12Cr1MoVG、Φ60×4 SA-213T91、Φ60×4 SA-213TP304H、Φ60×6 SA-213T91、Φ60×5 SA-213T22、Φ51×5 SA-213T22、Φ60×5 12Cr1MoVG', mat:'按材料库分项', badge:'badge-rh' },
  /* 低过：5根蛇形管自下而上 D001~D005，排号沿烟道宽度 L001~L112；
     水平段 5 个检修空间 1KJ~5KJ（省略默认第1空间），现场上往下计数 U 自动镜像 */
  { name:'低温过热器', sys:'DGRQ', comp:'GQ', spaces:[1,5], posLetters:['L','R'], pMax:112, dirs:['D','U'], tMax:5, spec:'Φ57×6 15CrMoG、Φ60×8.5 15CrMoG、Φ57×6 12Cr1MoVG、Φ57×8 12Cr1MoVG', mat:'按材料库分项', badge:'badge-sh' },
  /* 低再：6根管圈自下而上 D001~D006，排号沿炉宽 L001~L112；水平段 6 个检修空间 1KJ~6KJ，
     出口垂直段每两排合并为一排（56片），仍按水平段排号标识；管号可省略到排 */
  { name:'低温再热器', sys:'DZRQ', comp:'GQ', spaces:[1,6], posLetters:['L','R'], pMax:112, dirs:['D','U'], tMax:6, tubeOptional:true, spec:'Φ63.5×4 SA-210C、Φ63.5×4 15CrMoG、Φ63.5×4 12Cr1MoVG、Φ63.5×6 SA-210C、Φ63.5×6 15CrMoG', mat:'按材料库分项', badge:'badge-rh' },
  /* 省煤器（148M3-0 + 用户确认2026-11-08）：蛇形管方向字母=组别——U=上组、D=下组（两级各自独立物理管段，
     双向都进台账、组别互不镜像，dualDir），数字位001~003=圈号（每排三管圈，回路1~3）；
     排号 L001~L124 沿炉左往右、R124~R001 镜像。吊挂管同部件 SG 但为直管（label 显示省煤器直管）：
     F001=前排、F002=后排（B不用），L001~L056 沿炉左往右、R056~R001 镜像。
     集箱不属回路管段，不进编码矩阵。旧 U/D 编码废弃不迁移（2026-11-08 用户确认）。 */
  { name:'省煤器蛇形管', sys:'SMQ', comp:'SG', posLetters:['L','R'], pMax:124, dirs:['U','D'], tMax:3, dualDir:true, dirLabels:{U:'上组（圈号1~3）', D:'下组（圈号1~3）'}, spec:'Φ51×6 SA-210C、Φ60×9 SA-210C、Φ159×18 20G', mat:'按材料库分项', badge:'badge-eco' },
  { name:'省煤器吊挂管', sys:'SMQ', comp:'SG', label:'省煤器直管', posLetters:['L','R'], pMax:56, dirs:['F'], tMax:2, dirLabels:{F:'前/后排（001前 002后）'}, spec:'Φ60×9 SA-210C', mat:'按材料库分项', badge:'badge-eco' }
];
const CODE_SYSTEMS = [
  { sys:'SLB', label:'水冷壁', comps:['WB','LHD','RSQ'] },
  { sys:'GZRQ', label:'高温再热器', comps:['GQ'] },
  { sys:'GGRQ', label:'高温过热器', comps:['GQ','EXOUT','EXIN'] },
  { sys:'PSGRQ', label:'后屏过热器', comps:['GQ'] },
  { sys:'DPGRQ', label:'全大屏过热器', comps:['GQ'] },
  { sys:'DGRQ', label:'低温过热器', comps:['GQ'] },
  { sys:'DZRQ', label:'低温再热器', comps:['GQ'] },
  { sys:'SMQ', label:'省煤器', comps:['SG'] }
];
/* 顶棚过热器/包墙过热器仅存在于材料库，不参与新编码规则 */
const ALL_CODE_SYSTEMS = [...CODE_SYSTEMS, { sys:'RSH', label:'顶棚过热器' }, { sys:'WSH', label:'包墙过热器' }];
const COMPONENT_LABELS = { GQ:'管屏', WB:'水冷壁管', SG:'省煤器蛇形管', LHD:'冷灰斗', RSQ:'燃烧器区域', EXOUT:'出口集箱侧蛇形管', EXIN:'进口集箱侧蛇形管' };
/* 方位/方向字母含义（规则第4条） */
const CODE_DIR_LABELS = { A:'A侧', B:'炉后往前/B侧', F:'炉前往后', L:'炉左往右', R:'炉右往左/A侧', U:'上往下', D:'下往上' };
const WALL_THICKNESS_WARNING_RULES = [
  { no:1, sys:'SMQ', name:'省煤器蛇形管', diameter:'51', wall:'6', material:'SA-210C', pressure:20.2, temperature:348, allowableStress:135.2, straight:3.80, bendRadius:60, bend:3.23 },
  { no:2, sys:'SMQ', name:'省煤器吊挂管', diameter:'60', wall:'9', material:'SA-210C', pressure:20.2, temperature:358, allowableStress:131.1, straight:4.59, bendRadius:200, bend:4.29 },
  { no:3, sys:'SMQ', name:'省煤器至锅筒连接管', diameter:'159', wall:'18', material:'20G', pressure:20.2, temperature:328, allowableStress:106, straight:13.83, bendRadius:650, bend:13.08 },
  { no:4, sys:'SLB', name:'水冷壁管', diameter:'63.5', wall:'7.5', material:'SA-210C', pressure:20.1, temperature:411, allowableStress:93.4, straight:6.49, bendRadius:150, bend:5.92 },
  { no:5, sys:'RSH', name:'汽包至顶棚连接管', diameter:'159', wall:'18', material:'20G', pressure:19.78, temperature:361, allowableStress:97, straight:14.71, bendRadius:650, bend:13.91 },
  { no:6, sys:'SLB', name:'下水连接管', diameter:'159', wall:'18', material:'20G', pressure:20.1, temperature:361, allowableStress:97, straight:14.93, bendRadius:650, bend:14.11 },
  { no:7, sys:'RSH', name:'顶棚管', diameter:'48.5', wall:'6', material:'15CrMoG', pressure:19.78, temperature:475, allowableStress:119, straight:3.72, bendRadius:90, bend:3.33 },
  { no:8, sys:'WSH', name:'包墙管（一；顶部）', diameter:'51', wall:'6', material:'12Cr1MoVG', pressure:19.68, temperature:415, allowableStress:132.9, straight:3.52, bendRadius:120, bend:3.21 },
  { no:9, sys:'WSH', name:'包墙管（二）', diameter:'51', wall:'7', material:'12Cr1MoVG', pressure:19.68, temperature:415, allowableStress:132.9, straight:3.52, bendRadius:120, bend:3.21 },
  { no:10, sys:'WSH', name:'包墙管（三）', diameter:'63.5', wall:'12', material:'12Cr1MoVG', pressure:19.68, temperature:415, allowableStress:132.9, straight:4.38, bendRadius:120, bend:3.92 },
  { no:11, sys:'DGRQ', zone:'E', name:'低过管子（一）', diameter:'57', wall:'6', material:'15CrMoG', pressure:19.36, temperature:460, allowableStress:121.6, straight:4.49, bendRadius:150, bend:4.13 },
  { no:12, sys:'DGRQ', name:'低过管子（二）', diameter:'60', wall:'8.5', material:'15CrMoG', pressure:19.36, temperature:384, allowableStress:130, straight:4.16, bendRadius:'/', bend:'/' },
  { no:13, sys:'DGRQ', zone:'O', name:'低过管子（三）', diameter:'57', wall:'6', material:'12Cr1MoVG', pressure:19.36, temperature:507, allowableStress:110, straight:4.61, bendRadius:150, bend:4.24 },
  { no:14, sys:'DGRQ', name:'低过管子（四）', diameter:'57', wall:'8', material:'12Cr1MoVG', pressure:19.36, temperature:540, allowableStress:79, straight:6.22, bendRadius:150, bend:5.73 },
  { no:15, sys:'DPGRQ', name:'全大屏管子（一）', diameter:'51', wall:'7', material:'12Cr1MoVG', pressure:19.12, temperature:486, allowableStress:122, straight:3.71, bendRadius:160, bend:3.45 },
  { no:16, sys:'DPGRQ', name:'全大屏管子（二）', diameter:'51', wall:'7', material:'SA-213T91', pressure:19.12, temperature:514, allowableStress:120, straight:4.02, bendRadius:160, bend:3.74 },
  { no:17, sys:'PSGRQ', name:'屏式过热器管（一）', diameter:'54', wall:'9', material:'SA-213TP347H', pressure:18.86, temperature:596, allowableStress:95, straight:5.15, bendRadius:58, bend:4.33 },
  { no:18, sys:'PSGRQ', name:'屏式过热器管（二）', diameter:'54', wall:'8.5', material:'SA-213T91', pressure:18.86, temperature:545, allowableStress:109, straight:4.57, bendRadius:120, bend:4.15 },
  { no:19, sys:'PSGRQ', name:'屏式过热器管（三）', diameter:'54', wall:'8.5', material:'12Cr1MoVG', pressure:18.86, temperature:527, allowableStress:90, straight:5.12, bendRadius:96, bend:4.56 },
  { no:20, sys:'PSGRQ', name:'屏式过热器管（四）', diameter:'54', wall:'8.5', material:'SA-213TP347H', pressure:18.86, temperature:565, allowableStress:110, straight:4.53, bendRadius:120, bend:4.12 },
  { no:21, sys:'PSGRQ', name:'屏式过热器管（五）', diameter:'60', wall:'8', material:'SA-213T91', pressure:18.86, temperature:529, allowableStress:115, straight:4.85, bendRadius:120, bend:4.36 },
  { no:22, sys:'PSGRQ', name:'屏式过热器管（六）', diameter:'60', wall:'9', material:'SA-213TP347H', pressure:18.86, temperature:597, allowableStress:94, straight:5.77, bendRadius:120, bend:5.19 },
  { no:23, sys:'PSGRQ', name:'屏式过热器管（七）', diameter:'60', wall:'8', material:'12Cr1MoVG', pressure:18.86, temperature:442, allowableStress:129, straight:4.09, bendRadius:120, bend:3.68 },
  { no:24, sys:'GGRQ', name:'高过管子（一）', diameter:'51', wall:'9', material:'12Cr1MoVG', pressure:18.49, temperature:553, allowableStress:69, straight:6.03, bendRadius:120, bend:5.50 },
  { no:25, sys:'GGRQ', name:'高过管子（二）', diameter:'51', wall:'8', material:'SA-213T91', pressure:18.49, temperature:578, allowableStress:78, straight:5.66, bendRadius:120, bend:5.16 },
  { no:26, sys:'GGRQ', name:'高过管子（三）', diameter:'51', wall:'8', material:'SA-213TP304H', pressure:18.49, temperature:579, allowableStress:77, straight:5.72, bendRadius:120, bend:5.22 },
  { no:27, sys:'GGRQ', name:'高过管子（四）', diameter:'51', wall:'11', material:'SA-213T22', pressure:18.49, temperature:547, allowableStress:49, straight:8.35, bendRadius:120, bend:7.62 },
  { no:28, sys:'GGRQ', name:'高过管子（五）', diameter:'54', wall:'7.5', material:'SA-213TP347H', pressure:18.49, temperature:574, allowableStress:109, straight:4.49, bendRadius:120, bend:4.08 },
  { no:29, sys:'GGRQ', name:'高过管子（六）', diameter:'54', wall:'9', material:'SA-213T91', pressure:18.49, temperature:547, allowableStress:108, straight:4.53, bendRadius:'/', bend:'/' },
  { no:30, sys:'GGRQ', name:'高过管子（七）', diameter:'54', wall:'11', material:'SA-213T22', pressure:18.49, temperature:542, allowableStress:52, straight:8.42, bendRadius:120, bend:7.65 },
  { no:31, sys:'GGRQ', name:'高过管子（八）', diameter:'54', wall:'9', material:'12Cr1MoVG', pressure:18.49, temperature:496, allowableStress:119, straight:3.89, bendRadius:120, bend:3.54 },
  { no:32, sys:'GZRQ', name:'高温再热器管（一）', diameter:'60', wall:'4', material:'12Cr1MoVG', pressure:4.81, temperature:558, allowableStress:66, straight:2.11, bendRadius:200, bend:1.97 },
  { no:33, sys:'GZRQ', name:'高温再热器管（二）', diameter:'51', wall:'4', material:'12Cr1MoVG', pressure:4.81, temperature:454, allowableStress:127, straight:0.95, bendRadius:200, bend:0.89 },
  { no:34, sys:'GZRQ', name:'高温再热器管（三）', diameter:'60', wall:'4', material:'SA-213T91', pressure:4.81, temperature:598, allowableStress:66, straight:2.41, bendRadius:200, bend:2.25 },
  { no:35, sys:'GZRQ', name:'高温再热器管（四）', diameter:'60', wall:'4', material:'SA-213TP304H', pressure:4.81, temperature:601, allowableStress:64, straight:2.47, bendRadius:200, bend:2.31 },
  { no:36, sys:'GZRQ', name:'高温再热器管（五）', diameter:'60', wall:'6', material:'SA-213T91', pressure:4.81, temperature:601, allowableStress:102, straight:1.68, bendRadius:200, bend:1.57 },
  { no:37, sys:'GZRQ', name:'高温再热器管（六）', diameter:'60', wall:'5', material:'SA-213T22', pressure:4.81, temperature:551, allowableStress:47, straight:3.22, bendRadius:200, bend:3.01 },
  { no:38, sys:'GZRQ', name:'高温再热器管（七）', diameter:'51', wall:'5', material:'SA-213T22', pressure:4.81, temperature:539, allowableStress:54, straight:2.43, bendRadius:120, bend:2.22 },
  { no:39, sys:'GZRQ', name:'高温再热器管（八）', diameter:'60', wall:'5', material:'12Cr1MoVG', pressure:4.81, temperature:454, allowableStress:127, straight:1.12, bendRadius:200, bend:1.04 },
  { no:40, sys:'DZRQ', name:'低再管（一）', diameter:'63.5', wall:'4', material:'SA-210C', pressure:4.81, temperature:428, allowableStress:81, straight:2.15, bendRadius:160, bend:1.97 },
  { no:41, sys:'DZRQ', name:'低再管（二）', diameter:'63.5', wall:'4', material:'15CrMoG', pressure:4.81, temperature:452, allowableStress:122, straight:1.23, bendRadius:160, bend:1.13 },
  { no:42, sys:'DZRQ', name:'低再管（三）', diameter:'63.5', wall:'4', material:'12Cr1MoVG', pressure:4.81, temperature:552, allowableStress:69, straight:2.14, bendRadius:160, bend:1.96 },
  { no:43, sys:'DZRQ', name:'低再管（四）', diameter:'63.5', wall:'6', material:'SA-210C', pressure:4.81, temperature:444, allowableStress:71, straight:2.40, bendRadius:120, bend:2.15 },
  { no:44, sys:'DZRQ', name:'低再管（五）', diameter:'63.5', wall:'6', material:'15CrMoG', pressure:4.81, temperature:474, allowableStress:119, straight:1.26, bendRadius:150, bend:1.15 }
];

function getSysLabel(sys) { const rule = CODE_SYSTEMS.find(item => item.sys === sys); if(rule) return `${sys} · ${rule.label}`; const m = matrix.find(item => item.sys === sys); return m ? `${sys} · ${m.name.replace(/[-－].*$/, '')}` : sys; }
function getZoneLabel(zone) { return CODE_DIR_LABELS[zone] || zone; }
function normalizeMaterial(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/SA[-\s]?213TP/g, 'TP')
    .replace(/SA[-\s]?213T/g, 'T')
    .replace(/SA[-\s]?210C/g, 'SA210C')
    .replace(/[-\s]/g, '');
}
function materialAliases(value) {
  return String(value || '')
    .split(/[、,，/;；\s]+/)
    .map(normalizeMaterial)
    .filter(Boolean);
}
function numericTokens(value) {
  return String(value || '').match(/\d+(?:\.\d+)?/g) || [];
}
function specPairs(value) {
  const pairs = [];
  String(value || '').replace(/[Φφ]/g, '').replace(/(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)/g, (_, d, w) => {
    pairs.push({ diameter: d, wall: w });
    return _;
  });
  return pairs;
}
function wallWarningValue(rule) {
  return Math.max(Number(rule.straight) || 0, Number(rule.bend) || 0);
}
function collectWallWarningMatches(meta) {
  const sys = String(meta.sys || '').toUpperCase();
  const zone = String(meta.zone || '').toUpperCase();
  const pairs = [...specPairs(meta.spec), ...specPairs(meta.name), ...specPairs(meta.position)];
  const diameters = new Set([...numericTokens(meta.diameter), ...pairs.map(pair => pair.diameter)].filter(Boolean));
  const walls = new Set([...numericTokens(meta.wallThickness), ...pairs.map(pair => pair.wall)].filter(Boolean));
  const materials = new Set(materialAliases(meta.material || meta.mat || meta.spec));
  return WALL_THICKNESS_WARNING_RULES
    .map(rule => {
      if(sys && rule.sys !== sys) return null;
      if(rule.zone && zone && rule.zone !== zone) return null;
      let score = sys ? 5 : 0;
      if(rule.zone && zone === rule.zone) score += 2;
      const diameterHit = diameters.size === 0 || diameters.has(rule.diameter);
      const wallHit = walls.size === 0 || walls.has(rule.wall);
      const ruleMaterials = materialAliases(rule.material);
      const materialHit = materials.size === 0 || ruleMaterials.some(value => materials.has(value));
      if(!diameterHit || !wallHit) return null;
      if(diameters.size) score += 2;
      if(walls.size) score += 2;
      if(materialHit && materials.size) score += 2;
      return { ...rule, warning: wallWarningValue(rule), score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || b.warning - a.warning);
}
function resolveWallThicknessWarning(target) {
  const code = typeof target === 'string' ? target : '';
  const inventory = code ? validateCodeAgainstMatrix(code) : null;
  const component = code ? matchComponentFromCode(code) : null;
  const lifecycle = code ? findLifecycleEntry(code) : null;
  const meta = typeof target === 'string'
    ? { sys: getCodeSystem(code), zone: '', spec: [lifecycle?.spec, inventory?.row?.spec, component?.spec].filter(Boolean).join(' '), material: [lifecycle?.spec, inventory?.row?.mat, component?.mat].filter(Boolean).join(' ') }
    : target;
  const matches = collectWallWarningMatches(meta || {});
  if(matches.length === 0) return null;
  const topScore = matches[0].score;
  const candidates = matches.filter(item => item.score === topScore);
  const selected = candidates.reduce((best, item) => item.warning > best.warning ? item : best, candidates[0]);
  return {
    value: selected.warning,
    straight: selected.straight,
    bend: selected.bend,
    rule: selected,
    matches,
    thresholdSource: `理论计算厚度预警值：${selected.name}（直管 ${selected.straight}mm${Number(selected.bend) ? `，弯管外侧 ${selected.bend}mm` : ''}）`
  };
}
function formatWallThicknessWarning(meta) {
  const matches = collectWallWarningMatches(meta);
  if(matches.length === 0) return '-';
  const values = [...new Set(matches.map(item => wallWarningValue(item).toFixed(2)))].sort((a, b) => Number(a) - Number(b));
  return values.length === 1 ? values[0] : `${values[0]}~${values[values.length - 1]}`;
}
function materialRuleForRow(item) {
  return Object.hasOwn(item, 'theoryMatched') ? item : materialTheoryForItem(item);
}
function extractAdditionalThickness(remark, kind) {
  const match = String(remark || '').match(new RegExp(`${kind}附加壁厚\\s*(/|\\d+(?:\\.\\d+)?)\\s*mm?`, 'i'));
  return match ? match[1] : '';
}
function materialCell(value) {
  return value === null || value === undefined || value === '' ? '-' : String(value);
}
const GENERATOR_WALL_OPTIONS = {
  WB: [['F000','F000 · 前墙'],['B000','B000 · 后墙'],['L000','L000 · 左墙（B侧）'],['R000','R000 · 右墙（A侧）']],
  LHD: [['F000','F000 · 前坡'],['B000','B000 · 后坡'],['L000','L000 · 左坡'],['R000','R000 · 右坡']]
};
function generatorMatrixRows(sys, comp) { return matrix.filter(m => m.sys === sys && m.comp === comp); }
function generatorMatrixRow(sys, comp, name) {
  const rows = generatorMatrixRows(sys, comp);
  return rows.find(m => m.name === name) || rows[0] || null;
}
function renderGeneratorFields() {
  const box = document.getElementById('generatorFields');
  if(!box) return;
  const sys = document.getElementById('f-system').value;
  const rule = CODE_SYSTEMS.find(item => item.sys === sys) || CODE_SYSTEMS[0];
  const compSelect = document.getElementById('f-comp');
  const comp = rule.comps.includes(compSelect?.value) ? compSelect.value : rule.comps[0];
  const rows = generatorMatrixRows(rule.sys, comp);
  const row = generatorMatrixRow(rule.sys, comp, document.getElementById('f-subrow')?.value);
  const dirOptions = (letters, labels) => letters.map(l => `<option value="${l}">${l} · ${escapeHTML((labels && labels[l]) || CODE_DIR_LABELS[l] || l)}</option>`).join('');
  let html = `${rows.length > 1 ? `<div class="form-group"><label>管组</label><select id="f-subrow">${rows.map(r => `<option value="${escapeHTML(r.name)}"${r === row ? ' selected' : ''}>${escapeHTML(r.name)}</option>`).join('')}</select></div>` : ''}`;
  if(row && row.special === 'rsq') {
    const corners = []; for(let c = row.corners[0]; c <= row.corners[1]; c += 1) corners.push(`<option value="${c}">J${c} · ${c}号角</option>`);
    html = `<div class="form-group"><label>角号</label><select id="f-corner">${corners.join('')}</select></div>
      <div class="form-group"><label>喷口层</label><select id="f-layer">${row.layers.map(l => `<option value="${l}">${l} 层</option>`).join('')}</select></div>
      <div class="form-group"><label>喷口序号</label><input type="number" id="f-nozzle" min="${row.nozzles[0]}" max="${row.nozzles[1]}" value="1" /></div>`;
  } else if(row && row.segSuffix) {
    /* 集箱进出口侧蛇形管：片号方位/片号 + 固定腿根号 + 蛇形管部位（U/D），无管号与检测部位 */
    const posNums = max => Array.from({length: max}, (_, i) => `<option value="${i + 1}">${m0pad(i + 1, 3)}</option>`).join('');
    html = `<div class="form-group"><label>片号方位</label><select id="f-pos-letter">${dirOptions(row.posLetters)}</select></div>
      <div class="form-group"><label>片号 (3位, 1~${row.pMax})</label><select id="f-pos-num">${posNums(row.pMax)}</select></div>
      <div class="form-group"><label>${comp === 'EXOUT' ? '出口腿' : '进口腿'}根号 (3位, 1~${row.p2Max})</label><select id="f-pos2-num">${posNums(row.p2Max)}</select></div>
      <div class="form-group"><label>蛇形管部位</label><select id="f-dir">${dirOptions(row.dirs, row.dirLabels)}</select></div>`;
  } else if(row && row.pos) {
    html = `<div class="form-group"><label>方位（墙/坡）</label><select id="f-pos">${(GENERATOR_WALL_OPTIONS[comp] || []).map(([v, label]) => `<option value="${v}">${label}</option>`).join('')}</select></div>
      <div class="form-group"><label>管号方向</label><select id="f-dir">${dirOptions(row.fieldDirs ? [...new Set([...row.fieldDirs, ...row.dirs])] : row.dirs, row.dirLabels)}</select></div>
      <div class="form-group"><label>管号 (3位, ${row.fieldDirs ? (row.fieldTMax ? '现场F/B 1~' + row.fieldTMax : '台账F 1~' + row.tMax + ' · B/超出待核') : '1~'}${row.fieldDirs && row.fieldTMax ? '；U/D管圈参考1~' + row.tMax : ''})</label><input type="number" id="f-tube" min="1" max="${row.fieldDirs ? (row.fieldTMax || 999) : row.tMax}" value="1" /></div>`;
  } else if(row) {
    const posNums = max => Array.from({length: max}, (_, i) => `<option value="${i + 1}">${m0pad(i + 1, 3)}</option>`).join('');
    html = `${row.spaces ? `<div class="form-group"><label>检修空间（低过/低再）</label><select id="f-space"><option value="">省略 · 默认第1空间</option>${Array.from({length: row.spaces[1] - row.spaces[0] + 1}, (_, i) => { const n = row.spaces[0] + i; return n === 1 ? '' : `<option value="${n}KJ">${n}KJ · 第${n}检修空间</option>`; }).join('')}</select></div>` : ''}
      <div class="form-group"><label>${row.pos2Letters ? '片号方位' : '排/屏号方位'}</label><select id="f-pos-letter">${dirOptions(row.posLetters)}</select></div>
      <div class="form-group"><label>${row.pos2Letters ? '片号 (3位, 1~' + row.pMax + ')' : '排/屏号 (3位, 1~' + row.pMax + ')'}</label><select id="f-pos-num">${posNums(row.pMax)}</select></div>
      ${row.pos2Letters ? `<div class="form-group"><label>小屏号方位（规范 F）</label><select id="f-pos2-letter">${dirOptions(row.pos2Letters)}</select></div>
      <div class="form-group"><label>小屏号 (3位, 1~${row.p2Max})</label><select id="f-pos2-num">${posNums(row.p2Max)}</select></div>` : ''}
      <div class="form-group"><label>管号方向</label><select id="f-dir">${dirOptions(row.fieldDirs ? [...new Set([...row.fieldDirs, ...row.dirs])] : row.dirs, row.dirLabels)}</select></div>
      <div class="form-group"><label>管号 (3位, ${row.fieldDirs ? (row.fieldTMax ? '现场F/B 1~' + row.fieldTMax : '台账F 1~' + row.tMax + ' · B/超出待核') : '1~'}${row.fieldDirs && row.fieldTMax ? '；U/D管圈参考1~' + row.tMax : ''})</label><input type="number" id="f-tube" min="1" max="${row.fieldDirs ? (row.fieldTMax || 999) : row.tMax}" value="1" /></div>`;
  }
  if(!row || !row.segSuffix) html += `<div class="form-group"><label for="f-part-kind">检测部位</label><select id="f-part-kind"><option value="Q">Q · 管子</option><option value="W">W · 弯头</option></select></div>`;
  box.innerHTML = html;
  box.querySelectorAll('select, input').forEach(el => el.addEventListener('input', genCode));
  const subrowSelect = document.getElementById('f-subrow');
  if(subrowSelect) subrowSelect.addEventListener('change', renderGeneratorFields);
  if(compSelect) compSelect.value = comp;
  genCode();
}
function m0pad(n, len) { return String(n).padStart(len, '0'); }
function populateCodeGeneratorOptions() {
  const sysSelect = document.getElementById('f-system');
  const compSelect = document.getElementById('f-comp');
  if(!sysSelect) return;
  sysSelect.innerHTML = CODE_SYSTEMS.map(item => `<option value="${escapeHTML(item.sys)}">${escapeHTML(item.sys)} · ${escapeHTML(item.label)}</option>`).join('');
  function updateCompOptions() {
    const rule = CODE_SYSTEMS.find(item => item.sys === sysSelect.value) || CODE_SYSTEMS[0];
    if(compSelect) {
      compSelect.innerHTML = rule.comps.map(comp => `<option value="${escapeHTML(comp)}">${escapeHTML(comp)} · ${escapeHTML(COMPONENT_LABELS[comp] || comp)}</option>`).join('');
      compSelect.style.display = rule.comps.length > 1 ? '' : 'none';
    }
    renderGeneratorFields();
  }
  sysSelect.addEventListener('change', updateCompOptions);
  if(compSelect) compSelect.addEventListener('change', renderGeneratorFields);
  updateCompOptions();
}
function genCode() {
  const out = document.getElementById('codeOut');
  if(!out) return;
  const b = document.getElementById('f-boiler').value;
  const sys = document.getElementById('f-system').value;
  const compSelect = document.getElementById('f-comp');
  const comp = compSelect ? compSelect.value : 'GQ';
  const val = id => document.getElementById(id)?.value || '';
  const num = id => Math.max(1, Number(val(id) || 1));
  const partKind = val('f-part-kind') === 'W' ? 'W' : 'Q';
  let body = '';
  let tailSeg = partKind;
  if(comp === 'EXOUT' || comp === 'EXIN') {
    /* 集箱进出口侧蛇形管：L{片}-{B|F}{根}-SQ-{U|D}，腿字母由部件固定，无 Q/W 尾段 */
    body = `${val('f-pos-letter')}${m0pad(num('f-pos-num'), 3)}-${comp === 'EXOUT' ? 'B' : 'F'}${m0pad(num('f-pos2-num'), 3)}-SQ-${val('f-dir') || 'U'}`;
    tailSeg = '';
  } else if(sys === 'SLB' && comp === 'RSQ') {
    body = `J${val('f-corner')}-${val('f-layer')}${m0pad(num('f-nozzle'), 2)}`;
  } else if(sys === 'SLB') {
    body = `${val('f-pos')}-${val('f-dir')}${m0pad(num('f-tube'), 3)}`;
  } else if(sys === 'DPGRQ') {
    body = `${val('f-pos-letter')}${m0pad(num('f-pos-num'), 3)}-${val('f-pos2-letter')}${m0pad(num('f-pos2-num'), 3)}-${val('f-dir')}${m0pad(num('f-tube'), 3)}`;
  } else if(sys === 'DGRQ' || sys === 'DZRQ') {
    const space = val('f-space');
    body = `${space ? space + '-' : ''}${val('f-pos-letter')}${m0pad(num('f-pos-num'), 3)}-${val('f-dir')}${m0pad(num('f-tube'), 3)}`;
  } else {
    body = `${val('f-pos-letter')}${m0pad(num('f-pos-num'), 3)}-${val('f-dir')}${m0pad(num('f-tube'), 3)}`;
  }
  const code = [`${b}-${sys}-${comp}-${body}`, tailSeg].filter(Boolean).join('-');
  out.innerHTML = code.split('-').map(seg => `<span class="code-segment">${escapeHTML(seg)}</span>`).join('-');
  const matched = validateCodeAgainstMatrix(code);
  const desc = document.getElementById('codeDesc');
  const fieldPosition = window.BTAssistantCore?.validateTubeCode(code, matrix)?.fieldPosition;
  if(desc) desc.textContent = matched ? `${matched.row.name} · ${matched.row.spec}` : fieldPosition ? '现场管位编码有效（每屏管数待核），保持现场计数方向。' : '当前编号超出台账矩阵范围，请核对排/屏与管号编号。';
  window._curCode = code;
}
/* ========== 新编码规则 ==========
 * 模板：{机组}G-SYS-COMP-{方位}{三位排/片号}-{方位}{三位排/屏号}-{方向}{三位管号}-Q{序号}
 * 机组：1G/2G；系统：SLB/GZRQ/GGRQ/PSGRQ/DPGRQ/DGRQ/DZRQ/SMQ；部件：GQ/WB/SG/LHD/RSQ/EXIN/EXOUT
 * 方位/方向：A侧→R、B侧→L、炉左往右→L、炉右往左→R、炉前往后→F、炉后往前→B；受热面管序用 F/B（高再管数待核），
 * 省煤器 U=上组/D=下组（数字位=圈号001~003）、吊挂管 F=前后排（F001前/F002后）；
 * 高过集箱进出口侧蛇形管（EXOUT出口/EXIN进口）：L{片001~032}-{B|F}{根001~024}-SQ-{U上部|D下部}，无Q/W尾段；
 * 无明确排/屏号用 000 占位；方向不明不得臆造字母，保持原样进「待确认」人工核实；低过/低再默认第 1 检修空间可省略 */
function parseTubeCode(code) {
  const raw = canonicalizeSystemAliases(String(code || '').trim().toUpperCase());
  const head = raw.match(/^([12])G-(SLB|GZRQ|GGRQ|PSGRQ|DPGRQ|DGRQ|DZRQ|SMQ)-(GQ|WB|SG|LHD|RSQ|EXIN|EXOUT)(?:-(.*))?$/);
  if(!head) return null;
  const parsed = { raw, unit: head[1] + 'G', boiler: head[1], sys: head[2], comp: head[3], pos: null, posNum: null, pos2: null, pos2Num: null, space: null, corner: null, layer: '', nozzle: null, dir: null, tube: null, seq: null };
  const parts = head[4] ? head[4].split('-') : [];
  /* 集箱进出口侧蛇形管段（EXOUT/EXIN，2026-11-15 炉顶大包口径）：
     L{片}-{B|F}{根}-SQ-{U|D}，出口侧固定 B 腿、进口侧固定 F 腿，SQ=蛇形管段、U/D=上部/下部，无 Q/W 尾段 */
  if(parsed.comp === 'EXOUT' || parsed.comp === 'EXIN') {
    if(parts.length !== 4) return null;
    const segPos = parts[0].match(/^([FBLR])(\d{3})$/);
    const segLeg = parts[1].match(/^([BF])(\d{3})$/);
    if(!segPos || !segLeg || parts[2] !== 'SQ' || !/^[UD]$/.test(parts[3])) return null;
    if((parsed.comp === 'EXOUT' && segLeg[1] !== 'B') || (parsed.comp === 'EXIN' && segLeg[1] !== 'F')) return null;
    parsed.pos = parts[0]; parsed.posNum = Number(segPos[2]);
    parsed.pos2 = parts[1]; parsed.pos2Num = Number(segLeg[2]);
    parsed.dir = parts[3]; parsed.tube = null;
    parsed.partKind = 'SQ';
    return parsed;
  }
  /* 尾段 Q=直管部位、W=弯头部位，字母即身份；历史流水数字可选（兼容旧数据），解析后忽略 */
  const tail = parts.length && /^[QW]\d{0,3}$/.test(parts[parts.length - 1]) ? parts.pop() : null;
  if(!tail) return null;
  parsed.seq = tail.length > 1 ? Number(tail.slice(1)) : null;
  parsed.partKind = tail[0];
  const POS_RE = /^([FBLR])(\d{3})$/;
  /* 管序 F/B：高过/高再/大屏/后屏/低过/低再（[UD] 继续放行解析，历史 U/D 码由矩阵行判合法性后进待确认）；
     省煤器 U=上组/D=下组/F=吊挂管前后排（2026-11-08 新口径，数字位=圈号/排向序号） */
  const TUBE_RE = /^(?:GGRQ|GZRQ|DPGRQ|PSGRQ|DGRQ|DZRQ)$/.test(parsed.sys) ? /^([FBUD])(\d{3})$/ : /^([UDF])(\d{3})$/;
  const WALL_RE = /^([FBLR])000$/;
  if(parsed.sys === 'SLB' && (parsed.comp === 'WB' || parsed.comp === 'LHD')) {
    if(parts.length !== 2) return null;
    const pm = parts[0].match(WALL_RE), tm = parts[1].match(/^([FBLR])(\d{3})$/);
    if(!pm || !tm) return null;
    parsed.pos = parts[0]; parsed.posNum = 0;
    parsed.dir = tm[1]; parsed.tube = Number(tm[2]);
    return parsed;
  }
  if(parsed.sys === 'SLB' && parsed.comp === 'RSQ') {
    if(parts.length !== 2) return null;
    const cm = parts[0].match(/^J([1-9]\d?)$/), lm = parts[1].match(/^([A-Z])(\d{1,2})$/);
    if(!cm || !lm) return null;
    parsed.corner = Number(cm[1]); parsed.layer = lm[1]; parsed.nozzle = Number(lm[2]);
    return parsed;
  }
  if(parsed.sys === 'DPGRQ') {
    if(parts.length !== 3) return null;
    const p1 = parts[0].match(POS_RE), p2 = parts[1].match(POS_RE), tb = parts[2].match(TUBE_RE);
    if(!p1 || !p2 || !tb) return null;
    parsed.pos = parts[0]; parsed.posNum = Number(p1[2]);
    parsed.pos2 = parts[1]; parsed.pos2Num = Number(p2[2]);
    parsed.dir = tb[1]; parsed.tube = Number(tb[2]);
    return parsed;
  }
  if(['GGRQ','GZRQ','PSGRQ','SMQ'].includes(parsed.sys)) {
    if(parts.length !== 2) return null;
    const p1 = parts[0].match(POS_RE), tb = parts[1].match(TUBE_RE);
    if(!p1 || !tb) return null;
    parsed.pos = parts[0]; parsed.posNum = Number(p1[2]);
    parsed.dir = tb[1]; parsed.tube = Number(tb[2]);
    return parsed;
  }
  if(['DGRQ','DZRQ'].includes(parsed.sys)) {
    const rest = parts.slice();
    const sm = rest.length && /^([1-9]\d?)KJ$/.test(rest[0]) ? rest.shift().match(/^([1-9]\d?)KJ$/) : null;
    if(sm) parsed.space = Number(sm[1]);
    if(rest.length < 1 || rest.length > 2) return null;
    const p1 = rest[0].match(POS_RE);
    if(!p1) return null;
    parsed.pos = rest[0]; parsed.posNum = Number(p1[2]);
    if(rest.length === 2) {
      const tb = rest[1].match(TUBE_RE);
      if(!tb) return null;
      parsed.dir = tb[1]; parsed.tube = Number(tb[2]);
    } else if(parsed.sys !== 'DZRQ') return null;
    return parsed;
  }
  return null;
}
function isValidTubeCodeStructure(code) { return parseTubeCode(code) !== null; }
const inRange = (num, pair) => num >= pair[0] && num <= pair[1];
function matrixRowMatches(row, parsed) {
  if(row.sys !== parsed.sys || row.comp !== parsed.comp) return false;
  if(row.special === 'rsq') {
    return parsed.corner !== null && inRange(parsed.corner, row.corners) &&
      row.layers.includes(parsed.layer) && parsed.nozzle !== null && inRange(parsed.nozzle, row.nozzles);
  }
  if(row.pos) {
    if(parsed.pos !== row.pos) return false;
  } else {
    if(!parsed.pos || !row.posLetters.includes(parsed.pos[0]) || !inRange(parsed.posNum, [1, row.pMax])) return false;
    if(row.pos2Letters && (!parsed.pos2 || !row.pos2Letters.includes(parsed.pos2[0]) || !inRange(parsed.pos2Num, [1, row.p2Max]))) return false;
  }
  if(row.spaces) {
    if(parsed.space !== null && !inRange(parsed.space, row.spaces)) return false;
  } else if(parsed.space !== null) return false;
  if(parsed.dir !== null && parsed.tube !== null) {
    if(!row.dirs.includes(parsed.dir) || !inRange(parsed.tube, [1, row.tMax])) return false;
  } else if(!row.tubeOptional) return false;
  return true;
}
function matchComponentFromCode(code) {
  const parsed = parseTubeCode(code);
  if(!parsed) return null;
  return matrix.find(m => matrixRowMatches(m, parsed)) || matrix.find(m => m.sys === parsed.sys && m.comp === parsed.comp) || matrix.find(m => m.sys === parsed.sys) || null;
}
function validateCodeAgainstMatrix(code) {
  const parsed = parseTubeCode(code);
  if(!parsed) return null;
  const row = matrix.find(m => matrixRowMatches(m, parsed));
  return row ? { ...parsed, row } : null;
}
function validateCodeAgainstRules(code) {
  const parsed = parseTubeCode(code);
  if(!parsed) return null;
  const rule = CODE_SYSTEMS.find(item => item.sys === parsed.sys);
  if(!rule || !rule.comps.includes(parsed.comp)) return null;
  return { ...parsed, rule };
}
function classifyWarningLevel(text, status = '', parsedFindings) {
  if(status === 'danger') return 'HIGH';
  const findings = Array.isArray(parsedFindings) ? parsedFindings : classifyInspectionFindings({ desc: String(text || '') });
  if(findings.some(finding => finding.assertion === 'confirmed' && ['爆管', '泄漏', '报废', '更换'].includes(finding.keyword))) return 'HIGH';
  if(status === 'warn' || findings.some(finding => finding.assertion !== 'negated')) return 'MEDIUM';
  return 'INFO';
}
function warningClass(level) {
  return level === 'HIGH' ? 'alert-danger' : level === 'MEDIUM' ? 'alert-warn' : 'alert-info';
}
function collectRetiredTubeCodes() {
  const cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
  if(cache?.derived.has('retired')) return new Set(cache.derived.get('retired'));
  const retiredCodes = new Set();
  userDB.replacements.forEach(r => { if(r.oldCode) retiredCodes.add(r.oldCode); });
  userDB.events.forEach(event => {
    if(/报废更换|更换为/.test(`${event.type || ''} ${event.desc || ''}`)) retiredCodes.add(event.code);
  });
  if(cache) cache.derived.set('retired', retiredCodes);
  return new Set(retiredCodes);
}
function isRetiredTubeCode(code, retiredCodes = collectRetiredTubeCodes()) {
  return retiredCodes.has(code) || retiredCodes.has(normalizedTubeCode(code));
}
let dashboardUnit = localStorage.getItem('boiler_dashboard_unit') || 'all';
function codeMatchesDashboardUnit(code, unit = dashboardUnit) {
  if(unit === 'all') return true;
  /* 编码前缀为 1G-/2G-（机组G-系统-…），必须剥掉 G 再比，否则单机组视图永远匹配不到 */
  const prefix = String(code || '').trim().split('-')[0];
  return prefix === unit || prefix === `${unit}G`;
}
function getDashboardUnitLabel(unit = dashboardUnit) {
  return unit === 'all' ? '全厂' : `${unit}#机组`;
}
function getDashboardScopedWarnings(limit = 6) {
  const rows = window.getWallSurfaceRisk?.(dashboardUnit)?.warnings ?? [];
  return rows.filter(item => codeMatchesDashboardUnit(item.code)).slice(0, limit);
}
function setDashboardUnit(unit) {
  dashboardUnit = ['1', '2'].includes(String(unit)) ? String(unit) : 'all';
  localStorage.setItem('boiler_dashboard_unit', dashboardUnit);
  document.querySelectorAll('#dashboard-unit-switch button').forEach(btn => btn.classList.toggle('active', btn.dataset.unit === dashboardUnit));
  syncDashboardSnapshot();
  renderDashboardWarnings();
  runLLMVisualAnalysis();
}
/* 待处置任务/风险信号的短结果：部位（弯头/管子）+ 关键结论（如 弯头氧化皮），完整明细悬停可见 */
function shortEventResult(event, parsedFindings) {
  const tail = /-([QW])(?:\d{1,3})?$/.exec(String(event.code || '').trim().toUpperCase());
  const partLabel = tail ? (tail[1] === 'W' ? '弯头' : '管子') : '';
  const text = `${event.type || ''} ${event.desc || ''} ${event.result || ''}`;
  const findings = Array.isArray(parsedFindings) ? parsedFindings : classifyInspectionFindings(event);
  const confirmed = findings.filter(finding => finding.assertion === 'confirmed');
  const pending = findings.filter(finding => finding.assertion === 'uncertain');
  const keywords = [['氧化皮', '氧化皮'], ['裂纹', '裂纹'], ['泄漏', '泄漏'], ['不合格', '不合格'], ['异物', '异物'], ['腐蚀', '腐蚀'], ['减薄', '减薄']];
  for (const [needle, label] of keywords) {
    if (confirmed.some(finding => finding.keyword.includes(needle))) return partLabel + label + (pending.length ? '（另有待核实项）' : '');
  }
  if(confirmed.length) return partLabel + confirmed[0].keyword;
  if(pending.length) return partLabel + '待核实：' + [...new Set(pending.map(finding => finding.keyword))].join('、');
  if (/测厚/.test(text)) {
    const thickness = event.thickness !== undefined && event.thickness !== null && event.thickness !== '' ? ` ${event.thickness}mm` : '';
    return partLabel + '测厚' + thickness;
  }
  const negated = findings.filter(finding => finding.assertion === 'negated');
  if(negated.length) return partLabel + '未见' + [...new Set(negated.map(finding => finding.keyword))].join('、');
  return partLabel + (String(event.type || '').trim() || '检查记录');
}
function collectDashboardWarnings(options = {}) {
  const limit = Number(options.limit) || 6;
  const cache = getTubeDataCache();
  if(cache.derived.has('dashboard-warnings')) return cache.derived.get('dashboard-warnings').slice(0, limit);
  const retiredCodes = collectRetiredTubeCodes();
  const systemWarnings = Object.entries(systemLifecycleData())
    .filter(([code]) => !isRetiredTubeCode(code, retiredCodes))
    .map(([code, item]) => {
      const level = classifyWarningLevel(item.risk, item.status);
      return { code, level, source: '系统寿命数据', text: `${item.name} · ${item.risk}`, short: item.risk, sort: level === 'HIGH' ? 0 : level === 'MEDIUM' ? 1 : 2 };
    });
  const localWarnings = userDB.events
    .filter(event => !isRetiredTubeCode(event.code, retiredCodes))
    .map(event => {
      const findings = classifyInspectionFindings(event);
      const level = classifyWarningLevel('', '', findings);
      const reviewRequired = findings.some(finding => finding.assertion === 'uncertain');
      const detail = [event.desc, event.inspectionResult, event.result].filter(Boolean).join('；');
      return { code: event.code, level, reviewRequired, source: '本地录入', text: `${event.date} ${event.type} · ${detail}`, short: shortEventResult(event, findings), sort: level === 'HIGH' ? 0 : level === 'MEDIUM' ? 1 : 2, ts: event.ts || 0 };
    })
    .filter(item => item.reviewRequired || item.level !== 'INFO' || /测厚|检验|评估|金相|蠕变|腐蚀|减薄/.test(item.text));
  const measuredWarnings = [...new Set(userDB.events.map(event => event.code))]
    .filter(code => !isRetiredTubeCode(code, retiredCodes))
    .map(code => {
      const history = extractThicknessData(code, { includeSystem: false });
      const current = history[history.length - 1];
      if(!current) return null;
      const info = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
      const warning = assessReplacementWarning(current.val, info);
      if(warning.level === 'normal') return null;
      const level = warning.level === 'replace' ? 'HIGH' : 'MEDIUM';
      return { code, level, source: '材料库理论厚度判定', sort: warning.level === 'replace' ? -2 : -1,
        short: `${warning.label} · 实测 ${current.val}mm`,
        text: `${warning.label} · 实测 ${current.val}mm · ${info.threshold === null ? info.reason : `采用${info.pipeType === 'bend' ? '弯管外侧' : '直管'} ${info.threshold}mm；裕量 ${warning.margin.toFixed(2)}mm`}` };
    }).filter(Boolean);
  const measuredCodes = new Set(measuredWarnings.map(item => item.code));
  const warnings = [...measuredWarnings, ...systemWarnings.filter(item => !measuredCodes.has(item.code)), ...localWarnings.filter(item => !measuredCodes.has(item.code))]
    .sort((a, b) => a.sort - b.sort || (b.ts || 0) - (a.ts || 0));
  cache.derived.set('dashboard-warnings', warnings);
  return warnings.slice(0, limit);
}
/* 待处置任务（左栏）与风险信号（右栏）分家：
   风险信号 = 系统发现的异常状态（预警流）；待处置任务 = 接下来要做的动作——
   1) 材料库判定已到/接近更换阈值的管段 → 换管评估；2) 超期未检（复用检修模块 P1-P4 分层，P4 不进任务卡）→ 复测。
   返回 tasks（按 换管P1 → 复测P1 → 换管P2 → 复测P2/P3 排序，截取 limit 条）与两类全量计数（供指标卡）。 */
function collectDashboardTasks(limit = 4) {
  const year = Number(document.getElementById('maintenanceCycleStart')?.value) || new Date().getFullYear();
  const cache = getTubeDataCache();
  const cacheKey = JSON.stringify(['dashboard-tasks', dashboardUnit, year, limit, new Date().toDateString()]);
  if(cache.derived.has(cacheKey)) return cache.derived.get(cacheKey);
  const retiredCodes = collectRetiredTubeCodes();
  const tasks = [];
  const seenCodes = new Set();
  let replaceCount = 0;
  [...new Set(userDB.events.map(event => event.code))].forEach(code => {
    if(seenCodes.has(code) || isRetiredTubeCode(code, retiredCodes) || !codeMatchesDashboardUnit(code)) return;
    const history = extractThicknessData(code, { includeSystem: false });
    const current = history[history.length - 1];
    if(!current) return;
    const info = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
    const warning = assessReplacementWarning(current.val, info);
    if(warning.level !== 'replace' && warning.level !== 'replace-soon') return;
    seenCodes.add(code);
    replaceCount += 1;
    tasks.push({
      code,
      boiler: getCodeBoiler(code) || '1',
      priority: warning.level === 'replace' ? 'P1' : 'P2',
      tone: warning.level === 'replace' ? 'danger' : 'warn',
      kind: '换管评估',
      rank: warning.level === 'replace' ? 0 : 2,
      detail: `${warning.label} · 实测 ${current.val}mm${Number.isFinite(warning.margin) ? ` · 裕量 ${warning.margin.toFixed(2)}mm` : ''}`
    });
  });
  // 换管先占名额，再从完整检查口径中取剩余名额。全量计数不受卡片上限影响。
  const slots = Math.max(0, limit - tasks.length);
  const inspections = maintenanceInspectionIndex(year, dashboardUnit);
  const overdue = [];
  let overdueCount = 0;
  const missing = classifyInspectionAging(999, false);
  for(const row of getGeneratedTubeLedgerRows(dashboardUnit)) {
    if(seenCodes.has(row.code)) continue;
    const latest = inspections.get(row.positionKey ?? tubePositionKey(row.code));
    const yearsSince = latest ? yearsSinceDate(latest.date, year) : null;
    const { priority } = latest ? classifyInspectionAging(yearsSince ?? 999, true) : missing;
    if(priority !== 'P1' && priority !== 'P2' && priority !== 'P3') continue;
    overdueCount++;
    if(!slots) continue;
    const candidate = { code: row.code, sys: row.sys, priority, hasRecord: Boolean(latest), yearsSince, yearsSort: latest ? yearsSince : 999 };
    let index = overdue.length;
    while(index && compareMaintenanceOrder(candidate, overdue[index - 1]) < 0) index--;
    if(index >= slots) continue;
    overdue.splice(index, 0, candidate);
    if(overdue.length > slots) overdue.pop();
  }
  overdue.forEach(row => {
    tasks.push({
      code: row.code,
      boiler: getCodeBoiler(row.code) || '1',
      priority: row.priority,
      tone: row.priority === 'P1' ? 'danger' : row.priority === 'P2' ? 'warn' : '',
      kind: '复测',
      rank: row.priority === 'P1' ? 1 : row.priority === 'P2' ? 3 : 4,
      detail: row.hasRecord
        ? `${row.yearsSince !== null ? `${row.yearsSince.toFixed(1)}年未检` : '检查记录无日期'} · ${row.priority === 'P1' ? '列入最近停炉窗口复测' : row.priority === 'P2' ? '优先安排最近C修复查' : '下次C修纳入抽查'}`
        : '未见检查记录 · 补测厚/硬度建立基准'
    });
  });
  tasks.sort((a, b) => a.rank - b.rank);
  const result = { tasks: tasks.slice(0, limit), replaceCount, overdueCount };
  cache.derived.set(cacheKey, result);
  return result;
}
function syncDashboardSnapshot() {
  if(deferViewRender('dashboard')) return;
  const updateTime = document.getElementById('dashboard-update-time');
  if(updateTime) updateTime.textContent = new Date().toLocaleString('zh-CN', { hour12: false });
  const unitLabel = getDashboardUnitLabel();
  const currentUnit = document.getElementById('dashboard-current-unit');
  if(currentUnit) currentUnit.textContent = unitLabel;
  const sourceSum = document.getElementById('dashboard-source-sum');
  if(sourceSum) sourceSum.textContent = dashboardUnit === 'all' ? '台账+检测+检修' : `${unitLabel} · 台账+检测+检修`;
  document.querySelectorAll('#dashboard-unit-switch button').forEach(btn => btn.classList.toggle('active', btn.dataset.unit === dashboardUnit));
  const { scopedEvents, scopedReplacements } = cachedTubeData(`dashboard-scope:${dashboardUnit}`, () => ({
    scopedEvents: userDB.events.filter(event => codeMatchesDashboardUnit(event.code)),
    scopedReplacements: userDB.replacements.filter(item => codeMatchesDashboardUnit(item.oldCode) || codeMatchesDashboardUnit(item.newCode))
  }));
  const eventCount = document.getElementById('dq-event-count');
  if(eventCount) eventCount.textContent = `${scopedEvents.length} 条`;
  const replacementCount = document.getElementById('dq-replacement-count');
  if(replacementCount) replacementCount.textContent = `${scopedReplacements.length} 条`;
  const coverage = getDashboardInspectionCoverage(dashboardUnit);
  const ledgerCount = coverage.total;
  const leftUnit = document.getElementById('dashboard-left-unit');
  if(leftUnit) leftUnit.textContent = unitLabel;
  window.BTOperationalCharts?.renderDashboard(coverage, window.getWallSurfaceRisk?.(dashboardUnit), dashboardUnit);
  const ledgerEl = document.getElementById('dashboard-ledger-count');
  if(ledgerEl) ledgerEl.textContent = ledgerCount.toLocaleString();
  const overhaulEl = document.getElementById('dashboard-next-overhaul');
  if(overhaulEl) {
    // 两台炉 A 级检修交替进行：2#机组 2027年4月，1#机组 2028年4月；全厂取最近节点
    const nextOverhaul = { '2': `${MAINTENANCE_UNIT_BASELINES['2'].nextA} A修`, '1': `${MAINTENANCE_UNIT_BASELINES['1'].nextA} A修`, 'all': `${MAINTENANCE_UNIT_BASELINES['2'].nextA} A修 · 2#` };
    overhaulEl.textContent = nextOverhaul[dashboardUnit] || `${MAINTENANCE_UNIT_BASELINES['2'].nextA} A修`;
  }
  const ledgerNote = document.getElementById('dashboard-ledger-note');
  if(ledgerNote) ledgerNote.textContent = dashboardUnit === 'all' ? '全厂两台炉，按新编码规则（机组G-SYS-COMP-位置-Q/W）覆盖全受热面' : `${unitLabel}，按新编码规则覆盖全受热面`;
  document.querySelectorAll('[data-dashboard-boiler]').forEach(item => {
    item.style.display = dashboardUnit === 'all' || item.dataset.dashboardBoiler === dashboardUnit ? '' : 'none';
  });
}
function renderDashboardWarnings() {
  if(deferViewRender('dashboard')) return;
  const box = document.getElementById('dashboard-warning-list');
  if(!box) return;
  const warnings = getDashboardScopedWarnings(8);
  if(warnings.length === 0) {
    box.innerHTML = `<div class="command-warning alert-info"><strong>当前无预警</strong><span>${escapeHTML(getDashboardUnitLabel())}暂无需要优先关注的管段</span></div>`;
  } else {
    box.innerHTML = warnings.map(item => `<button type="button" class="command-warning ${warningClass(item.level)}" onclick="openTubeProfile('${escapeHTML(item.code)}')"><strong>${escapeHTML(item.code)}</strong><span>${escapeHTML(item.short || item.text)}</span></button>`).join('');
  }
  renderHeroTasks();
}
/* 待处置任务：行动队列 = 换管评估 + 超期未检复测（collectDashboardTasks），与右栏风险信号（状态流）分家。
   指标卡（换管评估/超期未检复测计数）随任务数据一次算好；无任务且演示开启时保留 HTML 内置示例卡 */
function renderHeroTasks() {
  const host = document.querySelector('.hero-task-list');
  if(!host) return;
  const { tasks, replaceCount, overdueCount } = collectDashboardTasks(4);
  const replaceEl = document.getElementById('dashboard-task-replace-count');
  if(replaceEl) replaceEl.textContent = replaceCount.toLocaleString();
  const overdueEl = document.getElementById('dashboard-task-overdue-count');
  if(overdueEl) overdueEl.textContent = overdueCount.toLocaleString();
  if(tasks.length === 0) {
    if(!demoDataEnabled()) {
      host.innerHTML = `<div class="hero-task-item" style="cursor:default;"><div class="prio">✓</div><div><div class="title">暂无待处置任务</div><div class="meta">导入检测数据后将按换管评估与超期未检自动生成</div></div></div>`;
    }
    return;
  }
  host.innerHTML = tasks.map(task => `<button type="button" class="hero-task-item${task.tone ? ` ${task.tone}` : ''}" data-dashboard-boiler="${escapeHTML(task.boiler)}" onclick="openTubeProfile('${escapeHTML(task.code)}')" title="打开管段档案 ${escapeHTML(task.code)} · ${escapeHTML(task.kind)}：${escapeHTML(task.detail)}"><div class="prio">${escapeHTML(task.priority)}</div><div><div class="title">${escapeHTML(task.code)}</div><div class="meta">${escapeHTML(task.kind)} · ${escapeHTML(task.detail)}</div></div></button>`).join('');
  host.querySelectorAll('[data-dashboard-boiler]').forEach(item => {
    item.style.display = dashboardUnit === 'all' || item.dataset.dashboardBoiler === dashboardUnit ? '' : 'none';
  });
}
function formatDashboardWarningsForPrompt() {
  const warnings = getDashboardScopedWarnings();
  return warnings.length
    ? `${getDashboardUnitLabel()}视角：\n` + warnings.map(item => `[${item.level}] ${item.code} ${item.text} (${item.source})`).join('\n')
    : `${getDashboardUnitLabel()}当前未发现需要展示的预警。`;
}
function isTubeInspectionEvidence(event) {
  return !/报废|安装|投运|换管|更换|计划/.test(String(event.type || '')) && !/^计划项[：:]/.test(String(event.desc || '').trim());
}
function latestTubeThickness(code) {
  return cachedTubeData(JSON.stringify(['thickness-snapshot', normalizedTubeCode(code)]), () => {
    const { current, pending } = tubeServiceEvidence(code);
    const read = events => events.filter(e => sameTubeMeasurement(e.code, code) && isTubeInspectionEvidence(e)).flatMap(e => {
      const val = positiveThickness(e.thickness) ?? positiveThickness(String(e.desc || '').match(/(?:壁厚|减薄至|厚度)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*mm/i)?.[1]);
      if(val === null) return [];
      const window = inspectionDateWindow(e.date, e.datePrecision);
      return [{ val, window, dateStr: window?.label || e.date || '', datePrecision: window?.precision === 'month' ? '月' : window ? '日' : '',
        batch: e.batch || '', sourceId: e.sourceId || '', ts: e.ts ?? null, source: '检修实测', event: e }];
    });
    const observations = read(current);
    const ordered = observations.filter(p => p.window);
    const review = read(pending).concat(observations.filter(p => !p.window));
    if(!ordered.length) return { point: null, review };
    const start = ordered.reduce((latest, p) => Math.max(latest, p.window.start), -Infinity);
    const candidates = ordered.filter(p => p.window.end > start);
    const point = candidates.reduce((a,b) => b.val < a.val ? b : a);
    const overlapping = new Set(candidates.map(p => p.dateStr)).size > 1;
    return { point: { ...point, observations: candidates, overlapping,
      source: candidates.length === 1 ? point.source : overlapping ? '检修实测（日期范围重叠，取最小值）' : '检修实测（同一日期口径取最小值）' }, review };
  });
}
function extractThicknessData(code, options = {}) {
  const includeSystem = options.includeSystem !== false;
  const cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
  const cacheKey = JSON.stringify(['thickness', code, includeSystem]);
  const clonePoint = point => ({ ...point, observations: point.observations.map(item => ({ ...item })) });
  if(cache?.derived.has(cacheKey)) return cache.derived.get(cacheKey).map(clonePoint);
  const timelineEvents = includeSystem ? (findLifecycleEntry(code)?.timeline || []).map(item => ({ code, type: item.t || '', date: item.date, desc: item.d || '', source: '系统寿命样例' })) : [];
  const localEvents = currentTubeEvents(code).filter(e => sameTubeMeasurement(e.code, code)).map(e => ({ ...e, source: '本地录入' }));
  const data = [];
  [...timelineEvents, ...localEvents]
    .filter(e => sameTubeMeasurement(e.code, code) && isExactInspectionDate(e.date, e.datePrecision) && (positiveThickness(e.thickness) !== null || String(e.type).includes('测厚') || String(e.desc).includes('壁厚') || String(e.desc).includes('减薄')))
    .forEach(e => {
      const typedThickness = parseFloat(e.thickness);
      const match = String(e.desc).match(/(?:壁厚|减薄至|厚度)\s*[:：]?\s*(\d+\.?\d*)/i);
      const value = Number.isFinite(typedThickness) ? typedThickness : (match ? parseFloat(match[1]) : NaN);
      if (Number.isFinite(value) && value > 0) {
        data.push({ year: inspectionDateYear(e.date), observedAt: Date.parse(e.date + 'T00:00:00.000Z'),
          val: value, dateStr: e.date, source: e.source, sourceId: e.sourceId || '', ts: e.ts ?? null });
      }
    });
  const byTime = new Map();
  data.forEach(point => {
    const group = byTime.get(point.dateStr) || [];
    group.push(point);
    byTime.set(point.dateStr, group);
  });
  // 日精度记录无法确定同日先后：趋势采用同日最小实测值，不删除原始事件。
  const points = [...byTime.values()].map(observations => {
    const minimum = observations.reduce((left, right) => right.val < left.val ? right : left);
    return { ...minimum, observationCount: observations.length, aggregation: 'daily-minimum', observations,
      source: observations.length > 1 ? `${minimum.source}（同日${observations.length}条取最小值，原始记录保留）` : minimum.source };
  }).sort((a,b) => a.observedAt - b.observedAt);
  if(cache) cache.derived.set(cacheKey, points);
  return points.map(clonePoint);
}

/* 页面首次进入才挂载；数据变化只刷新当前页，其余页面下次进入时刷新。 */
const viewLifecycle = {
  dashboard: { init() { animateCounters(); }, refresh() { renderDashboardWarnings(); syncDashboardSnapshot(); runLLMVisualAnalysis(); } },
  generator: { init() { populateCodeGeneratorOptions(); genCode(); } },
  components: { refresh() { renderComponent(document.querySelector('.comp-tab.active')?.dataset.comp || 'ww'); } },
  headers: { init: renderHeaders },
  inventory: { init: renderMatrix, refresh() { window.BTSpatialMap?.refreshInventorySpatial(); } },
  diagram: { refresh() { window.BTSpatialMap?.refreshDiagramOverlay(); } },
  datamgr: { refresh: renderDataManagerTables },
  drawings: { refresh: renderDesignDrawings },
  'maintenance-plan': { refresh: renderMaintenancePlan },
  'tube-analysis': { refresh: refreshTubeAnalysisView }
};
function refreshTubeAnalysisView() {
  updateLifecycleDropdown();
  populateAIThicknessTargets();
  window.BTTubeViz?.refresh();
  for(const id of ['searchResult', 'lcContent']) {
    const host = document.getElementById(id);
    const code = host?.querySelector('.tube-detail h3')?.textContent.trim().split(/\s/)[0];
    if(code) host.innerHTML = buildTubeProfileHTML(code, { context: id === 'lcContent' ? 'lifecycle' : 'search' });
    else if(host) host.innerHTML = '';
  }
  if(window.__activeTubeAnalysis) {
    const previous = window.__activeTubeAnalysis;
    const data = predictThicknessTrendFromHistory(previous.target, extractThicknessData(previous.target, { includeSystem: false }), selectedTubePipeType(previous.target));
    window.__activeTubeAnalysis = data;
    renderAIResults(data);
    const report = document.getElementById('ai-llm-report');
    if(report) report.textContent = '数据已更新，本地预测已重新计算；需要最新大模型解读时请主动运行分析。';
  }
}
function activeViewId() {
  return document.querySelector('.view.active')?.id.replace(/^view-/, '') || '';
}
function deferViewRender(viewId) {
  if(activeViewId() === viewId) return false;
  if(viewLifecycle[viewId]) viewLifecycle[viewId].dirty = true;
  return true;
}
function refreshView(viewId) {
  const state = viewLifecycle[viewId];
  if(!state || state.rendering || activeViewId() !== viewId) return;
  state.rendering = true;
  try {
    if(!state.initialized) {
      if(state.init) state.init();
      state.initialized = true;
      state.dirty = true;
    }
    if(state.dirty) {
      state.dirty = false;
      if(state.refresh) state.refresh();
    }
  } catch(err) {
    state.dirty = true;
    throw err;
  } finally {
    state.rendering = false;
  }
}
function invalidateViews(viewIds) {
  if(typeof invalidateTubeDataCache === 'function') invalidateTubeDataCache();
  viewIds.forEach(viewId => { if(viewLifecycle[viewId]) viewLifecycle[viewId].dirty = true; });
  refreshView(activeViewId());
}
function invalidateTubeViews() {
  invalidateViews(['dashboard', 'tube-analysis', 'maintenance-plan', 'datamgr', 'components', 'inventory', 'diagram']);
  window.refreshWallMode?.();
}

function switchView(viewId, { updateHash = true } = {}) {
  const target = document.getElementById('view-' + viewId);
  if(!target) return;
  const btn = document.querySelector(`.nav-btn[data-view="${viewId}"]`);
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b === btn));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v === target));
  const titleEl = document.getElementById('topbar-title');
  const VIEW_TITLES = { dashboard: '炉管风险驾驶舱', 'tube-analysis': '管段综合分析', overtemperature: '超温分析', 'maintenance-plan': '检修计划指挥', datamgr: '数据录入与管理', generator: '编码生成器', inventory: '全量管段台账', maintainlog: '维护记录', components: '受热面材料库', headers: '集箱库', diagram: '炉管分布图', drawings: '受热面设计图纸' };
  if(titleEl) titleEl.textContent = VIEW_TITLES[viewId] || (btn ? btn.querySelector('span')?.textContent : '') || titleEl.textContent;
  if(window.scrollY > 8) window.scrollTo({ top: 0, behavior: 'smooth' });
  document.body.classList.remove('rail-open');
  if(btn) btn.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  refreshView(viewId);
  if(viewId === 'maintainlog' && window.BTMaintenanceLog && typeof window.BTMaintenanceLog.render === 'function') window.BTMaintenanceLog.render();
  if(viewId === 'overtemperature') activateOvertemperatureView();
  if(viewId === 'tube-analysis') activateTemperatureEvidence();
  if(updateHash && location.hash !== '#view-' + viewId) history.replaceState(null, '', '#view-' + viewId);
}

/* ---------- 超温分析模块按需加载（首屏不再预载，视图打开时确保就绪） ---------- */
function loadOvertemperatureBundle(onReady) {
  if(!window.BTLazy) {
    const host = document.getElementById('ot-app');
    if(host) host.innerHTML = '<div class="llm-note">超温分析模块未加载，请刷新页面。</div>';
    return;
  }
  window.BTLazy.ensure('overtemperature').then(onReady).catch((err) => {
    console.warn('[超温分析] 模块加载失败：', err);
    const host = document.getElementById('ot-app');
    if(host) host.innerHTML = '<div class="llm-note">超温分析模块加载失败，请检查网络后刷新页面。</div>';
  });
}
function activateOvertemperatureView() {
  if(window.BTOvertemperature?.refresh) { window.BTOvertemperature.refresh(); return; }
  const host = document.getElementById('ot-app');
  if(host) host.innerHTML = '<div class="llm-note">超温分析模块加载中…</div>';
  loadOvertemperatureBundle(() => { if(activeViewId() === 'overtemperature') window.BTOvertemperature?.refresh(); });
}
function activateTemperatureEvidence() {
  if(window.BTTemperatureEvidence?.hydrate) { window.BTTemperatureEvidence.hydrate(); return; }
  loadOvertemperatureBundle(() => { if(activeViewId() === 'tube-analysis') window.BTTemperatureEvidence?.hydrate(); });
}
function initNav() {
  const btns = [...document.querySelectorAll('.nav-btn')];
  btns.forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
    btn.addEventListener('keydown', (e) => {
      if(e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const i = btns.indexOf(btn);
      const next = btns[(i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length];
      next.focus();
      switchView(next.dataset.view);
    });
  });
  const fromHash = (location.hash || '').replace('#view-', '');
  if(fromHash && document.getElementById('view-' + fromHash)) switchView(fromHash, { updateHash: false });
  else refreshView(activeViewId());
}
function toggleRail() {
  if (window.matchMedia('(min-width: 961px)').matches && document.body.classList.contains('rail-collapsed') && typeof window.toggleRailCollapse === 'function') {
    window.toggleRailCollapse();
    return;
  }
  document.body.classList.toggle('rail-open');
}

// 数字键 1-9 快速切换模块（焦点不在输入控件时生效）
document.addEventListener('keydown', (e) => {
  if(!/^[1-9]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if(tag === 'input' || tag === 'select' || tag === 'textarea' || e.target.isContentEditable) return;
  // 新增模块不改变原有数字快捷键对应关系。
  const btns = [...document.querySelectorAll('.nav-btn')].filter(btn => btn.dataset.view !== 'overtemperature');
  const idx = Number(e.key) - 1;
  if(idx < btns.length && !btns[idx].classList.contains('active')) switchView(btns[idx].dataset.view);
});
function updateClock() { document.getElementById('clock').textContent = new Date().toLocaleTimeString('zh-CN', {hour12: false}); }
let clockTimer = setInterval(updateClock, 1000);
document.addEventListener('visibilitychange', () => {
  if(document.hidden) { clearInterval(clockTimer); clockTimer = null; }
  else if(!clockTimer) { updateClock(); clockTimer = setInterval(updateClock, 1000); }
});
updateClock();
function animateCounters() { document.querySelectorAll('[data-count]').forEach(el => { const target = parseInt(el.dataset.count); let cur = 0; const step = Math.max(1, Math.floor(target / 40)); const int = setInterval(() => { cur += step; if (cur >= target) { cur = target; clearInterval(int); } el.textContent = cur.toLocaleString(); }, 30); }); }
function copyCode() { if(window._curCode) { navigator.clipboard?.writeText(window._curCode); showToast(`已复制编码：${window._curCode}`, 'ok'); } }

function getTubeProfileData(rawCode) {
  const code = normalizedTubeCode(rawCode);
  if(!code) return null;
  const localEvents = tubeEvidenceEvents(code)
    .sort((a,b) => String(a.date).localeCompare(String(b.date)));
  let d = findLifecycleEntry(code);
  let source = d ? 'system' : '';
  let badge = d ? 'badge-sh' : 'badge-ww';
  if(!d && localEvents.length > 0) {
    const compInfo = matchComponentFromCode(code);
    const latestEvent = localEvents[localEvents.length - 1];
    const specSummary = tubeSpecMaterialSummary(code, localEvents);
    d = {
      name: compInfo ? compInfo.name : '动态录入管段',
      spec: specSummary || (compInfo ? compInfo.spec + ' · ' + compInfo.mat : '规格材质待完善'),
      install: localEvents[0].date,
      hours: '--',
      status: 'ok',
      risk: `共 ${localEvents.length} 条记录，最新: ${latestEvent.date} ${latestEvent.type}`,
      timeline: []
    };
    source = 'local';
    badge = 'badge-ww';
  }
  if(!d) {
    const inventoryMatch = validateCodeAgainstMatrix(code);
    if(inventoryMatch) {
      const m = inventoryMatch.row;
      d = {
        name: m.name,
        spec: `${m.spec} · ${m.mat}`,
        install: '暂无记录',
        hours: '--',
        status: 'ok',
        risk: '管段存在，但暂无检测或寿命事件记录',
        timeline: []
      };
      source = 'inventory';
      badge = m.badge;
    }
  }
  if(!d) {
    const ruleMatch = validateCodeAgainstRules(code);
    if(ruleMatch) {
      d = {
        name: getSysLabel(ruleMatch.rule.sys),
        spec: `${ruleMatch.rule.sys} · ${COMPONENT_LABELS[ruleMatch.comp] || ruleMatch.comp}`,
        install: '暂无记录',
        hours: '--',
        status: 'ok',
        risk: '编码规则有效，但暂无台账矩阵映射或检测记录',
        timeline: []
      };
      source = 'rule';
      badge = 'badge-sh';
    }
  }
  if(!d) return null;
  const adverse = localEvents.some(e => /发现异物|氧化皮|裂纹|不合格|泄漏/.test(`${e.type || ''} ${e.desc || ''}`));
  if(adverse) d = { ...d, status: d.status === 'danger' ? 'danger' : 'warn', risk: '同管检测记录存在异常观察，请核实处置及复检闭环' };
  /* 相同检查在时间线只占一个节点，但不删记录；每条来源可展开追溯。 */
  const localGroups = new Map();
  localEvents.forEach((event, index) => {
    const key = dmDuplicateKey(event) || `__unique_${index}`;
    if (!localGroups.has(key)) localGroups.set(key, []);
    localGroups.get(key).push(event);
  });
  const localEvts = [...localGroups.values()].map(group => {
    const e = group[0];
    const badge = e.sourceId ? '导入记录' : '本地记录';
    const sources = group.length > 1
      ? `<details class="tl-sources"><summary>关联 ${group.length} 条来源（展开核对）</summary><ul>${group.map(item => `<li>来源 ID：${escapeHTML(item.sourceId || '无')} · 批次：${escapeHTML(item.batch || '未记录')} · 记录编码：${escapeHTML(item.code || '')}</li>`).join('')}</ul></details>`
      : '';
    return {date: e.date, t: e.type, d: `${escapeHTML(e.code)} · ${escapeHTML(e.desc)} <span style="color:var(--accent);font-size:10px;border:1px solid var(--accent);padding:1px 4px;border-radius:3px;">${badge}</span>${sources}`};
  });
  const timeline = [...(d.timeline || []), ...localEvts].sort((a,b) => new Date(a.date) - new Date(b.date));
  const thicknessData = extractThicknessData(code, { includeSystem: false });
  return { code, data: d, source, badge, timeline, thicknessData, localEvents };
}
function buildTubeProfileHTML(rawCode, options = {}) {
  const profile = getTubeProfileData(rawCode);
  if(!profile) return `<div class="alert alert-warn">未找到 ${escapeHTML(rawCode)} 的任何数据。</div>`;
  const { code, data: d, source, badge, timeline, thicknessData } = profile;
  const pipeType = options.pipeType ?? selectedTubePipeType(code);
  const thresholdInfo = resolveTubeTheoryThreshold(code, pipeType);
  const latestThickness = thicknessData[thicknessData.length - 1]?.val ?? null;
  const replacementWarning = assessReplacementWarning(latestThickness, thresholdInfo);
  const statusColor = replacementWarning.level === 'replace' ? 'var(--danger)' : replacementWarning.level === 'replace-soon' ? 'var(--warn)' : d.status==='ok'?'var(--ok)':d.status==='warn'?'var(--warn)':'var(--danger)';
  const sourceLabel = source === 'local' ? '本地录入' : source === 'inventory' ? '台账规则' : source === 'rule' ? '编码规则' : '系统演示';
  let miniChartSVG = '';
  let aiTrendEntry = `<div class="alert alert-info" style="margin-top:15px;"><div><strong>AI趋势分析待补充测厚数据</strong><br><span style="font-size:12px;color:var(--text-dim);">本地测厚记录不足 2 条，当前仅展示基础档案与寿命事件。</span></div></div>`;
  if (thicknessData.length >= 2) {
      const w = 400, h = 100, p = 20;
      const minY = Math.min(...thicknessData.map(d=>d.val)) * 0.95; const maxY = Math.max(...thicknessData.map(d=>d.val)) * 1.05;
      const minX = thicknessData[0].year; const maxX = thicknessData[thicknessData.length-1].year;
      const xS = x => p + ((x-minX)/(maxX-minX || 1)) * (w-2*p); const yS = y => h - p - ((y-minY)/(maxY-minY || 1)) * (h-2*p);
      let path = thicknessData.map((d,i) => `${i===0?'M':'L'} ${xS(d.year)} ${yS(d.val)}`).join(' ');
      miniChartSVG = `<svg class="mini-chart" viewBox="0 0 ${w} ${h}"><path d="${path}" fill="none" stroke="var(--chart-accent)" stroke-width="2"/><path d="${path} L ${xS(maxX)} ${h-p} L ${xS(minX)} ${h-p} Z" fill="var(--chart-accent-soft)"/>${thicknessData.map(d=>`<circle cx="${xS(d.year)}" cy="${yS(d.val)}" r="3" fill="var(--chart-accent)"/>`).join('')}</svg>`;
      const latestThickness = thicknessData[thicknessData.length - 1];
      aiTrendEntry = `<div class="alert alert-info" style="margin-top:15px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;"><div><strong>已具备AI趋势分析条件</strong><br><span style="font-size:12px;color:var(--text-dim);">本地测厚记录 ${thicknessData.length} 条，最新 ${escapeHTML(latestThickness.dateStr)} / ${latestThickness.val.toFixed(2)}mm</span></div><button class="btn btn-ai" onclick="analyzeTubeDetails('${escapeHTML(code)}')">查看预测曲线与模型判定</button></div>`;
  }
  const theoryHTML = `<div class="info-grid" style="margin-top:12px"><div class="info-item"><div class="k">名义壁厚</div><div class="v">${thresholdInfo.nominalWall ?? '--'} mm</div></div><div class="info-item"><div class="k">直管理论厚度</div><div class="v">${thresholdInfo.straight ?? '--'} mm</div></div><div class="info-item"><div class="k">弯管外侧理论厚度</div><div class="v">${thresholdInfo.bend ?? '--'} mm</div></div><div class="info-item"><div class="k">最终采用阈值</div><div class="v" style="color:${replacementWarning.level === 'normal' ? 'var(--ok)' : 'var(--danger)'}">${thresholdInfo.matched ? (thresholdInfo.pipeType === 'bend' ? '弯管外侧' : '直管') + ' ' + thresholdInfo.threshold + ' mm' : '未匹配材料库'}</div></div></div><div class="alert ${replacementWarning.level === 'normal' ? 'alert-info' : 'alert-warn'}" style="margin-top:12px"><strong>${replacementWarning.label}</strong>${replacementWarning.margin !== null ? `：当前 ${latestThickness}mm，距理论阈值 ${replacementWarning.margin.toFixed(2)}mm` : '：禁止输出寿命数字或误导性曲线'}</div>`;
  /* 高过回路绑定：入口段/底弯/出口段三段互跳，当前管高亮「本管」 */
  const loopBind = platenLoopBinding(code);
  const loopBindHTML = loopBind ? `<div class="alert alert-info" style="margin-top:12px;"><strong>回路${loopBind.loop} 绑定</strong> <span style="color:var(--text-dim); font-size:12px;">入口段↓ + 底弯 + 出口段↑ 为同一检查回路</span><div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px;">${[
    { label: '入口段 ' + loopBind.frontCode.split('-').slice(-2).join('-'), part: loopBind.frontCode, on: loopBind.current.front },
    { label: '底弯 ' + loopBind.bendCode.split('-').slice(-2).join('-'), part: loopBind.bendCode, on: loopBind.current.bend },
    { label: '出口段 ' + loopBind.rearCode.split('-').slice(-2).join('-'), part: loopBind.rearCode, on: loopBind.current.rear }
  ].map(item => item.on
    ? `<span style="display:inline-block; background:var(--accent, #2563eb); color:#fff; border-radius:4px; padding:3px 10px; font-size:11px; font-weight:700;">${escapeHTML(item.label)} · 本管</span>`
    : `<button type="button" class="btn btn-outline" style="padding:3px 10px; font-size:11px;" onclick="openTubeProfile('${escapeHTML(item.part)}')" title="打开 ${escapeHTML(item.part)} 档案">${escapeHTML(item.label)}</button>`).join('')}</div></div>` : '';
  const profileAction = options.context === 'search' ? '' : `<button class="btn btn-outline" onclick="openTubeProfile('${escapeHTML(code)}')">打开一体化档案</button>`;
  const lifecycleAction = options.context === 'lifecycle' ? '' : `<button class="btn btn-outline" onclick="jumpLifecycle('${escapeHTML(code)}')">在寿命跟踪页打开</button>`;
  const actions = profileAction || lifecycleAction ? `<div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:15px;">${profileAction}${lifecycleAction}</div>` : '';
  const timelineHTML = timeline.length
    ? timeline.map(t => `<div class="tl-item"><div class="tl-date">${escapeHTML(t.date)}</div><div class="tl-title">${escapeHTML(t.t)}</div><div class="tl-desc">${t.d}</div></div>`).join('')
    : '<div class="alert alert-info">暂无寿命事件记录。可在“数据录入”补充测厚、检修或更换信息后形成完整趋势。</div>';
  const quadHTML = window.BTQuadTimeline ? window.BTQuadTimeline.renderHTML(code) : '';
  if (window.BTQuadTimeline) setTimeout(() => window.BTQuadTimeline.hydrateThermal(), 40);
  return `<div class="tube-detail"><h3>${escapeHTML(code)} <span class="badge ${badge}" style="margin-left:10px;">${sourceLabel}</span></h3><div class="info-grid"><div class="info-item"><div class="k">名称/部件</div><div class="v">${escapeHTML(d.name)}</div></div><div class="info-item"><div class="k">规格材质</div><div class="v">${escapeHTML(d.spec)}</div></div><div class="info-item"><div class="k">首次记录/投运</div><div class="v">${escapeHTML(d.install)}</div></div><div class="info-item"><div class="k">状态/风险</div><div class="v" style="color:${statusColor}; font-size:12px;">${escapeHTML(d.risk)}</div></div></div>${loopBindHTML}${theoryHTML}${quadHTML}${miniChartSVG}${aiTrendEntry}${actions}${window.BTTemperatureEvidence?.profileHTML(code) || ''}</div><div class="card"><div class="card-title">全寿命事件时间线 (共 ${timeline.length} 条)</div><div class="timeline">${timelineHTML}</div></div>`;
}
function openTubeProfile(code, { profileOnly = false } = {}) {
  document.querySelector('[data-view="tube-analysis"]').click();
  document.getElementById('lcCustomCode').value = code;
  const host = document.getElementById('searchResult');
  host.innerHTML = buildTubeProfileHTML(code, { context: 'search' });
  if (profileOnly) {
    window.__activeTubeAnalysis = null;
    document.getElementById('ai-custom-target').value = code;
    document.getElementById('ai-pipe-type').value = selectedTubePipeType(code) || '';
    document.getElementById('ai-loading').style.display = 'none';
    document.getElementById('ai-results').style.display = 'none';
    host.scrollIntoView({ block: 'start' });
    return;
  }
  analyzeTubeDetails(code);
}
function doSearch() {
  const q = document.getElementById('lcCustomCode').value.trim().toUpperCase();
  const res = document.getElementById('searchResult');
  if(!q) { res.innerHTML = '<div class="alert alert-info">请输入管码关键词进行查询</div>'; return; }
  let matches = []; let matchedCodes = new Set();
  Object.keys(systemLifecycleData()).forEach(k => { if(k.includes(q)) { matches.push({code:k, data:systemLifecycleData()[k], source: 'system'}); matchedCodes.add(k); } });
  userDB.events.forEach(e => {
    if(e.code.includes(q) && !matchedCodes.has(e.code)) {
        const profile = getTubeProfileData(e.code);
        matches.push({ code: e.code, data: profile.data, source: profile.source });
        matchedCodes.add(e.code);
    }
  });
  if(matches.length === 1 && matches[0].code === q) {
      res.innerHTML = buildTubeProfileHTML(q, { context: 'search' });
      analyzeTubeDetails(q);
      return;
  }
  if(matches.length === 0) {
      const profile = getTubeProfileData(q);
      if(profile) {
        res.innerHTML = buildTubeProfileHTML(q, { context: 'search' });
        analyzeTubeDetails(q);
        return;
      }
      let compInfo = matchComponentFromCode(q);
      if(compInfo) { res.innerHTML = `<div class="alert alert-info">找到部件 <strong>${escapeHTML(compInfo.name)} (${escapeHTML(compInfo.sys)})</strong>，但该管码暂无检测/录入记录。</div>`; return; }
      res.innerHTML = `<div class="alert alert-warn">未找到与 "${escapeHTML(q)}" 匹配的管码或部件记录</div>`; return; 
  }
  res.innerHTML = matches.map(m => {
    const d = m.data; const statusColor = d.status==='ok'?'var(--ok)':d.status==='warn'?'var(--warn)':'var(--danger)';
    const sourceBadge = m.source === 'local' ? '<span class="badge badge-ww" style="margin-left:10px;">本地录入</span>' : '<span class="badge badge-sh" style="margin-left:10px;">系统演示</span>';
    return `<div class="tube-detail"><h3>${escapeHTML(m.code)} ${sourceBadge}</h3><div class="info-grid"><div class="info-item"><div class="k">名称/部件</div><div class="v">${escapeHTML(d.name)}</div></div><div class="info-item"><div class="k">规格/材质</div><div class="v">${escapeHTML(d.spec)}</div></div><div class="info-item"><div class="k">首次记录/投运</div><div class="v">${escapeHTML(d.install)}</div></div><div class="info-item"><div class="k">状态/风险</div><div class="v" style="color:${statusColor}; font-size:12px;">${escapeHTML(d.risk)}</div></div></div><div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:15px;"><button class="btn" onclick="openTubeProfile('${escapeHTML(m.code)}')">打开一体化档案</button><button class="btn btn-outline" onclick="jumpLifecycle('${escapeHTML(m.code)}')">查看寿命页</button></div></div>`;
  }).join('');
}
function jumpLifecycle(code) { document.querySelector('[data-view="tube-analysis"]').click(); document.getElementById('lcCustomCode').value = code; loadLifecycle(code); }
function openAITrendFromLifecycle(code) {
  document.querySelector('[data-view="tube-analysis"]').click();
  populateAIThicknessTargets();
  const input = document.getElementById('ai-custom-target');
  if(input) input.value = code;
  runAIAnalysis(code);
}
function getCodeSystem(code) {
  const parts = String(code || '').toUpperCase().split('-');
  return parts.length >= 2 ? parts[1] : '';
}
function getCodeBoiler(code) {
  const match = String(code || '').trim().toUpperCase().match(/^([12])G-/);
  return match ? match[1] : '';
}
/* 检修记录表「记录/结论」列：只显示 方法+结果 简明结论（如 方法：射线；结果：合格）；
   提取不到结构信息时（更换登记/系统样例）保留原文，完整溯源文本经悬停提示查看 */
function recordConclusionLabel(record) {
  const desc = String(record.desc || '');
  const methodMatch = desc.match(/方法[：:]\s*([^；;,，]+)/);
  const resultMatch = desc.match(/结果[：:]\s*([^；;]+)/);
  const method = methodMatch ? methodMatch[1] : '';
  const result = String(record.result || (resultMatch ? resultMatch[1] : '')).trim();
  if (!method && !result) return desc;
  const parts = [];
  if (method) parts.push('方法：' + method.trim());
  if (result) parts.push('结果：' + result);
  return parts.join('；');
}
function openComponentLifecycle(sys, label) {
  document.querySelector('[data-view="tube-analysis"]').click();
  document.getElementById('searchResult').innerHTML = `<div class="alert alert-info"><div>ℹ</div><div>当前显示 ${escapeHTML(label || getSysLabel(sys))} 汇总；本模块的寿命档案输入框和下方全受热面管段查询仍支持全部受热面，不限于当前部件。</div></div>`;
  document.getElementById('lcCustomCode').value = '';
  loadComponentLifecycle(sys, label, 'all');
}
function loadComponentLifecycle(sys, label, boilerFilter = 'all', surfaceFilter = null) {
  const normalizedSys = String(sys || '').toUpperCase();
  const selectedSys = surfaceFilter === 'all' ? 'all' : String(surfaceFilter || normalizedSys).toUpperCase();
  const title = selectedSys === 'all' ? '全部受热面' : (CODE_SYSTEMS.find(item => item.sys === selectedSys)?.label || label || getSysLabel(selectedSys));
  const systemExamples = Object.entries(systemLifecycleData())
    .filter(([code]) => selectedSys === 'all' || getCodeSystem(code) === selectedSys)
    .map(([code, item]) => ({ code, boiler: getCodeBoiler(code), date: item.install, type: '系统样例', desc: item.risk, source: item.name }));
  const localEvents = userDB.events
    .filter(e => selectedSys === 'all' || getCodeSystem(e.code) === selectedSys)
    .map(e => ({ code: e.code, boiler: getCodeBoiler(e.code), date: e.date, type: e.type, desc: e.desc, result: e.inspectionResult || '', source: '本地录入' }));
  const replacementEvents = userDB.replacements
    .filter(r => selectedSys === 'all' || getCodeSystem(r.oldCode) === selectedSys || getCodeSystem(r.newCode) === selectedSys)
    .map(r => ({ code: r.oldCode, boiler: getCodeBoiler(r.oldCode) || getCodeBoiler(r.newCode), date: r.date, type: '管段更换', desc: `${r.oldCode} → ${r.newCode}；${r.reason}`, source: '更换登记' }));
  const records = [...systemExamples, ...localEvents, ...replacementEvents].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  const filteredRecords = records.filter(r => boilerFilter === 'all' || r.boiler === boilerFilter);
  const materialRows = getMaterialLibrary().filter(item => selectedSys === 'all' || item.sys === selectedSys);
  const filterOptions = [{value:'all', label:'全部'}, {value:'1', label:'1号炉'}, {value:'2', label:'2号炉'}];
  const boilerFilterTabs = filterOptions.map(option => `<button class="llm-view-tab ${boilerFilter === option.value ? 'active' : ''}" onclick="loadComponentLifecycle('${escapeHTML(normalizedSys)}','${escapeHTML(label || getSysLabel(normalizedSys))}','${escapeHTML(option.value)}','${escapeHTML(selectedSys)}')">${escapeHTML(option.label)}</button>`).join('');
  const surfaceOptions = [{ value: 'all', label: '全部受热面' }, ...CODE_SYSTEMS.map(item => ({ value: item.sys, label: item.label }))];
  const surfaceFilterTabs = surfaceOptions.map(option => `<button class="llm-view-tab ${selectedSys === option.value ? 'active' : ''}" onclick="loadComponentLifecycle('${escapeHTML(normalizedSys)}','${escapeHTML(label || getSysLabel(normalizedSys))}','${escapeHTML(boilerFilter)}','${escapeHTML(option.value)}')">${escapeHTML(option.label)}</button>`).join('');
  const recordRows = filteredRecords.map(r => `
    <tr>
      <td>${escapeHTML(r.date || '-')}</td>
      <td>${escapeHTML(r.boiler ? r.boiler + '号炉' : '-')}</td>
      <td style="color:var(--accent); font-family:'Consolas',monospace;">${escapeHTML(r.code || '-')}</td>
      <td><span class="badge badge-sh">${escapeHTML(r.type || '-')}</span></td>
      <td style="font-family:inherit; white-space:normal; min-width:260px;" title="${escapeHTML(r.desc || '')}">${escapeHTML(recordConclusionLabel(r))}</td>
      <td>${escapeHTML(r.source || '')}</td>
      <td>${r.code ? `<button class="btn btn-outline" style="padding:2px 8px; font-size:11px;" onclick="jumpLifecycle('${escapeHTML(r.code)}')">时间线</button>` : ''}</td>
    </tr>`).join('');
  const materialSummary = materialRows.map(item => {
    const rule = materialRuleForRow(item);
    return `
    <tr>
      <td style="font-family:inherit">${escapeHTML(materialCell(item.component || getSysLabel(item.sys)))}</td>
      <td>${escapeHTML(materialCell(item.categoryNo))}</td>
      <td style="font-family:inherit">${escapeHTML(item.sampleName || item.position)}</td>
      <td>${escapeHTML(materialCell(item.diameter))}</td>
      <td>${escapeHTML(materialCell(item.wallThickness))}</td>
      <td style="font-family:inherit">${escapeHTML(materialCell(item.material))}</td>
      <td>${escapeHTML(materialCell(rule.straight))}</td>
      <td>${escapeHTML(materialCell(rule.bend))}</td>
      <td>${escapeHTML(materialCell(item.spec))}</td>
      <td>${escapeHTML(materialCell(item.totalLengthM))}</td>
      <td style="font-family:inherit; min-width:220px; white-space:normal;">${escapeHTML(materialCell(item.remark))}</td>
    </tr>`;
  }).join('');
  document.getElementById('lcContent').innerHTML = `
    <div class="card">
      <div class="card-title">${escapeHTML(title)} 检修/检测记录汇总</div>
      <div class="info-grid">
        <div class="info-item"><div class="k">系统代码</div><div class="v">${escapeHTML(selectedSys === 'all' ? 'ALL' : selectedSys)}</div></div>
        <div class="info-item"><div class="k">关联记录</div><div class="v">${filteredRecords.length}/${records.length} 条</div></div>
        <div class="info-item"><div class="k">材料条目</div><div class="v">${materialRows.length} 条</div></div>
        <div class="info-item"><div class="k">数据来源</div><div class="v">样例 + 本地录入</div></div>
      </div>
      <div class="alert alert-info" style="margin-top:15px;"><div>ℹ</div><div>当前卡片是 ${escapeHTML(title)} 汇总视角，不会限制查询范围；可在这里继续查询全部受热面任意管段。</div></div>
      <div class="search-box" style="margin-top:15px;">
        <input type="text" id="componentGlobalSearchInput" placeholder="全受热面管段查询：输入任意系统管码，例如 2G-SLB-WB-F000-R025-Q" onkeypress="if(event.key==='Enter')openTubeProfile(this.value.trim().toUpperCase())" />
        <button class="btn" onclick="openTubeProfile(document.getElementById('componentGlobalSearchInput').value.trim().toUpperCase())">全受热面查询</button>
      </div>
    </div>
    <div class="card">
      <div class="card-title">检修/检测记录</div>
      <div style="font-size:11px;color:var(--text-dim);letter-spacing:1px;margin-bottom:6px;">炉号筛选</div>
      <div class="llm-view-tabs" id="componentBoilerFilter">${boilerFilterTabs}</div>
      <div style="font-size:11px;color:var(--text-dim);letter-spacing:1px;margin:12px 0 6px;">受热面筛选</div>
      <div class="llm-view-tabs" id="componentSurfaceFilter">${surfaceFilterTabs}</div>
      <div class="table-wrap"><table><thead><tr><th>日期</th><th>炉号</th><th>管段编码</th><th>类型</th><th>记录/结论</th><th>来源</th><th>操作</th></tr></thead><tbody>${recordRows || '<tr><td colspan="7" style="text-align:center; padding:20px;">当前炉号下暂无检修/检测记录。可在“数据录入”中按管段编码补录。</td></tr>'}</tbody></table></div>
    </div>
    <div class="card">
      <div class="card-title">对应受热面管材</div>
      <div class="table-wrap"><table><thead><tr><th>受热面</th><th>序号</th><th>名称</th><th>外径(mm)</th><th>取用壁厚(mm)</th><th>材料</th><th>直管理论计算厚度(mm)</th><th>弯管外侧理论计算厚度(mm)</th><th>规格型号</th><th>库存总长度(m)</th><th>备注</th></tr></thead><tbody>${materialSummary || '<tr><td colspan="11" style="text-align:center; padding:20px;">暂无材料库记录。</td></tr>'}</tbody></table></div>
    </div>`;
}

document.querySelectorAll('.comp-tab').forEach(tab => { tab.addEventListener('click', () => { document.querySelectorAll('.comp-tab').forEach(t => t.classList.remove('active')); tab.classList.add('active'); renderComponent(tab.dataset.comp); }); });
function materialKey(item) { return [item.component, item.position, item.spec, item.material].map(v => String(v || '').trim()).join('|'); }
const MATERIAL_CLASSIFICATION_RULES = [
  { sys:'SMQ', start:1, end:3 },
  { sys:'SLB', nums:[4, 6] },
  { sys:'RSH', nums:[5, 7] },
  { sys:'WSH', start:8, end:10 },
  { sys:'DGRQ', start:11, end:14 },
  { sys:'DPGRQ', start:15, end:16 },
  { sys:'PSGRQ', start:17, end:23 },
  { sys:'GGRQ', start:24, end:31 },
  { sys:'GZRQ', start:32, end:39 },
  { sys:'DZRQ', start:40, end:44 }
];
function materialSampleNo(item) {
  const remarkNo = String(item.remark || '').match(/序号\s*(\d+)/);
  if(remarkNo) return Number(remarkNo[1]);
  const positionNo = String(item.position || '').match(/^\s*(\d+)/);
  return positionNo ? Number(positionNo[1]) : null;
}
function materialLocalNo(item) {
  const no = materialSampleNo(item);
  if(!no) return null;
  const sys = String(item.sys || '').toUpperCase();
  const rule = MATERIAL_CLASSIFICATION_RULES.find(rule => rule.sys === sys && (
    rule.nums ? rule.nums.includes(no) : no >= rule.start && no <= rule.end
  ));
  if(!rule) {
    const localRule = MATERIAL_CLASSIFICATION_RULES.find(rule => rule.sys === sys);
    const maxLocalNo = localRule?.nums ? localRule.nums.length : (localRule?.end - localRule?.start + 1);
    return maxLocalNo && no >= 1 && no <= maxLocalNo ? no : null;
  }
  return rule.nums ? rule.nums.indexOf(no) + 1 : no - rule.start + 1;
}
function stripMaterialPositionNumber(position) {
  return String(position || '').replace(/^\s*\d+\s*/, '').trim();
}
function classifyMaterialRow(item) {
  const categoryNo = materialLocalNo(item);
  const sampleNo = materialSampleNo(item);
  const sampleName = stripMaterialPositionNumber(item.position);
  return {
    ...item,
    sampleNo,
    categoryNo,
    sampleName,
    position: categoryNo ? `${categoryNo} ${sampleName}` : sampleName
  };
}
function parseSpecSize(spec) {
  const text = String(spec || '').trim();
  const match = text.match(/[Φφ]?\s*(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)/);
  if(match) return { diameter: match[1], wallThickness: match[2] };
  const diameterOnly = text.match(/[Φφ]\s*(\d+(?:\.\d+)?)/);
  return diameterOnly ? { diameter: diameterOnly[1], wallThickness: '' } : {};
}
function splitSpecPart(part) {
  const text = String(part || '').trim();
  if(!text) return [];
  const wallVariant = text.match(/^([Φφ]?\s*\d+(?:\.\d+)?\s*[×xX*]\s*)(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)+)$/);
  if(wallVariant) {
    return wallVariant[2].split(/\s*\/\s*/).map(wall => `${wallVariant[1].trim()}${wall}`.trim());
  }
  if(text.includes('/')) {
    const parts = text.split(/\s*\/\s*/).map(value => value.trim()).filter(Boolean);
    if(parts.length > 1 && parts.every(value => /[Φφ]?\s*\d/.test(value))) return parts;
  }
  return [text];
}
function splitMaterialSpecRows(items) {
  const splitRows = [];
  items.forEach(item => {
    const parts = String(item.spec || '').split(/[、，,；;\n]+/).flatMap(splitSpecPart).filter(Boolean);
    const specs = parts.length ? [...new Set(parts)] : [item.spec || ''];
    specs.forEach(spec => {
      const size = parseSpecSize(spec);
      splitRows.push(classifyMaterialRow({
        ...item,
        spec,
        diameter: size.diameter || item.diameter || '',
        wallThickness: size.wallThickness || item.wallThickness || ''
      }));
    });
  });
  const uniqueRows = new Map();
  splitRows.forEach(item => uniqueRows.set(materialKey(item), item));
  return [...uniqueRows.values()];
}
function isLegacyMaterialRow(item) {
  const key = [item.component, item.position, item.shape].map(v => String(v || '').trim()).join('|');
  return [
    '包墙过热器|包墙过热器|直管',
    '低温过热器|水平段|蛇形管',
    '低温过热器|垂直段|蛇形管',
    '全大屏过热器|备件库存|U形管',
    '屏式过热器|屏式管屏|U形管',
    '高温过热器|高过管屏|U形管/包扎管',
    '低温再热器|水平段|蛇形管',
    '低温再热器|垂直段|蛇形管',
    '高温再热器|高再管屏|U形管',
    '省煤器|省煤器管束|蛇形管'
  ].includes(key);
}
function positiveThickness(value) {
  if(value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}
const MATERIAL_LIMIT_FIELDS = { straightLimit: '直管限值(mm)', bendLimit: '弯管外侧限值(mm)', hardnessMin: '硬度下限(HB)', hardnessMax: '硬度上限(HB)', limitBasis: '限值依据' };
function materialLimitError(item) {
  const filled = key => String(item[key] ?? '').trim() !== '';
  const keys = ['straightLimit', 'bendLimit', 'hardnessMin', 'hardnessMax'];
  if(!keys.some(filled)) return '';
  if(!String(item.limitBasis || '').trim()) return '填写限值时必须注明依据（文件编号、版本或页码）';
  if(specPairs(item.spec).length !== 1 || materialAliases(item.material).length !== 1 || !ALL_CODE_SYSTEMS.some(row => row.sys === item.sys)) return '限值必须对应单一系统、规格及材质';
  const nominal = Number(specPairs(item.spec)[0].wall);
  if(keys.some(key => filled(key) && (positiveThickness(item[key]) === null || Number(item[key]) > (key.startsWith('hardness') ? 600 : nominal)))) return '壁厚限值须大于零且不超过名义壁厚；硬度限值须大于零且不超过 600 HB';
  if(filled('hardnessMin') !== filled('hardnessMax') || (filled('hardnessMin') && Number(item.hardnessMin) >= Number(item.hardnessMax))) return '硬度须同时提供有效上、下限，且下限小于上限';
  return '';
}
function materialTheoryForItem(item) {
  const size = parseSpecSize(item.spec);
  const diameter = positiveThickness(item.diameter || size.diameter);
  const nominalWall = positiveThickness(item.wallThickness || size.wallThickness);
  const materials = materialAliases(item.material);
  const matches = WALL_THICKNESS_WARNING_RULES.filter(rule =>
    rule.sys === item.sys && Number(rule.diameter) === diameter && Number(rule.wall) === nominalWall &&
    materials.length === 1 && materialAliases(rule.material).includes(materials[0]));
  const rule = matches.length === 1 ? matches[0] : null;
  const valid = !materialLimitError(item);
  const manualStraight = valid ? positiveThickness(item.straightLimit) : null;
  const manualBend = valid ? positiveThickness(item.bendLimit) : null;
  const designBasis = rule ? `材料库设计理论厚度表 · 序号 ${rule.no}` : '';
  return { ...item, nominalWall, straight: manualStraight ?? positiveThickness(rule?.straight), bend: manualBend ?? positiveThickness(rule?.bend),
    straightBasis: manualStraight !== null ? item.limitBasis : designBasis, bendBasis: manualBend !== null ? item.limitBasis : designBasis,
    hardnessLimit: valid && positiveThickness(item.hardnessMin) !== null && positiveThickness(item.hardnessMax) !== null
      ? { low: Number(item.hardnessMin), high: Number(item.hardnessMax), source: item.limitBasis, label: '材料库硬度限值', formal: true } : null,
    theoryMatched: Boolean(rule), theoryRule: rule, theoryZone: rule?.zone || '',
    pressure: rule?.pressure ?? null, temperature: rule?.temperature ?? null, bendRadius: rule?.bendRadius ?? null };
}
function getMaterialLibrary() {
  const saved = JSON.parse(localStorage.getItem(MATERIAL_LIBRARY_KEY) || '[]');
  const merged = new Map();
  MATERIAL_LIBRARY.forEach(item => merged.set(materialKey(item), item));
  const standardBySampleNo = new Map(MATERIAL_LIBRARY.filter(item => materialSampleNo(item)).map(item => [`${item.sys}|${materialSampleNo(item)}`, item]));
  saved.filter(item => !isLegacyMaterialRow(item)).forEach(item => {
    const standard = standardBySampleNo.get(`${String(item.sys || '').toUpperCase()}|${materialSampleNo(item)}`);
    if(standard) {
      /* 页面编辑过的行（_edited）按用户修改全量覆盖标准行；CSV 导入的旧行只回读库存三字段 */
      merged.set(materialKey(standard), item._edited
        ? { ...standard, ...item }
        : {
            ...standard,
            stockQty: item.stockQty || standard.stockQty || '',
            totalLengthM: item.totalLengthM || standard.totalLengthM || '',
            reserveLocation: item.reserveLocation || standard.reserveLocation || ''
          });
      return;
    }
    merged.set(materialKey(item), { stockQty:'', totalLengthM:'', reserveLocation:'', remark:'', ...item });
  });
  return splitMaterialSpecRows([...merged.values()]).map(materialTheoryForItem);
}
function saveMaterialLibrary(items, options = {}) {
  const beforeRows = getMaterialLibrary();
  localStorage.setItem(MATERIAL_LIBRARY_KEY, JSON.stringify(items));
  queueCloudStorageSave(MATERIAL_LIBRARY_KEY, items);
  invalidateViews(['components', 'dashboard', 'tube-analysis', 'maintenance-plan', 'inventory', 'diagram']);
  window.refreshWallMode?.();
  try {
    const beforeMap = new Map(beforeRows.map(item => [materialKey(item), item]));
    const afterMap = new Map((Array.isArray(items) ? items : []).map(item => [materialKey(item), item]));
    let added = 0, updated = 0, removed = 0, sample = '';
    afterMap.forEach((item, key) => {
      if(!beforeMap.has(key)) { added++; if(!sample) sample = item.component || ''; }
      else if(JSON.stringify(beforeMap.get(key)) !== JSON.stringify(item)) updated++;
    });
    beforeMap.forEach((item, key) => { if(!afterMap.has(key)) removed++; });
    if(added || updated || removed) {
      mlog(options.reason === 'import' ? 'import' : 'material', {
        dataset: 'material_library',
        stats: { added, updated, removed },
        added, updated, removed, sample,
        fileName: options.fileName || '',
        reason: options.reason || ''
      });
    }
  } catch(err) { console.warn('[维护记录] 材料库差异计算失败：', err); }
}
function materialRowToCSV(item) {
  return [
    item.component, item.sys, item.position, item.shape, item.spec, item.diameter, item.wallThickness,
    item.material, item.stockQty, item.totalLengthM, item.reserveLocation, item.remark,
    ...Object.keys(MATERIAL_LIMIT_FIELDS).map(key => item[key])
  ].map(csvEscape).join(',');
}
function materialCSVToItem(cols) {
  const oldFormat = cols.length >= 13;
  const remarkIndex = oldFormat ? 12 : 11;
  return {
    component: (cols[0] || '').trim(),
    sys: (cols[1] || '').trim().toUpperCase(),
    position: (cols[2] || '').trim(),
    shape: (cols[3] || '').trim(),
    spec: (cols[4] || '').trim(),
    diameter: (cols[5] || '').trim(),
    wallThickness: (cols[6] || '').trim(),
    material: (cols[7] || '').trim(),
    inUseQty: oldFormat ? (cols[8] || '').trim() : '',
    stockQty: (cols[oldFormat ? 9 : 8] || '').trim(),
    totalLengthM: (cols[oldFormat ? 10 : 9] || '').trim(),
    reserveLocation: (cols[oldFormat ? 11 : 10] || '').trim(),
    remark: (cols[remarkIndex] || '').trim()
  };
}
function downloadMaterialCSVTemplate() {
  const header = '\uFEFF' + [...MATERIAL_COLUMNS, ...Object.values(MATERIAL_LIMIT_FIELDS)].join(',');
  const examples = getMaterialLibrary().slice(0, 6).map(materialRowToCSV).join('\n');
  downloadBlob('受热面材料库_维护模板.csv', `${header}\n${examples}`, 'text/csv;charset=utf-8;');
}
function exportMaterialCSV() {
  const header = '\uFEFF' + [...MATERIAL_COLUMNS, ...Object.values(MATERIAL_LIMIT_FIELDS)].join(',');
  const rows = getMaterialLibrary().map(materialRowToCSV).join('\n');
  downloadBlob(`受热面材料库_${new Date().toISOString().slice(0,10)}.csv`, `${header}\n${rows}`, 'text/csv;charset=utf-8;');
}
function importMaterialRows(rawRows, options = {}) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  const stats = { imported: 0, errors: [] };
  if(rows.length < 2) { stats.errors.push('材料库 CSV 文件为空'); return stats; }
  const merged = new Map(getMaterialLibrary().map(item => [materialKey(item), item]));
  for(let i = 1; i < rows.length; i++) {
    const cols = (Array.isArray(rows[i]) ? rows[i] : []).map(item => String(item ?? ''));
    if(cols.every(cell => cell.trim() === '')) continue;
    const headers = rows[0].map(value => String(value ?? '').replace(/^\uFEFF/, '').trim());
    const byHeader = MATERIAL_COLUMNS.every(name => headers.includes(name));
    const item = materialCSVToItem(byHeader ? MATERIAL_COLUMNS.map(name => cols[headers.indexOf(name)]) : cols);
    if(!item.component || !item.spec || !item.material) continue;
    const old = merged.get(materialKey(item));
    const limits = {};
    for(const [key, name] of Object.entries(MATERIAL_LIMIT_FIELDS)) {
      if(byHeader && headers.includes(name)) limits[key] = (cols[headers.indexOf(name)] || '').trim();
    }
    const next = { ...old, ...item, ...limits };
    const problem = materialLimitError(next);
    if(problem) { stats.errors.push(`第 ${i+1} 行：${problem}`); continue; }
    if(Object.keys(limits).length && (Object.values(limits).some(Boolean) || old?._edited)) next._edited = true;
    merged.set(materialKey(item), next);
    stats.imported++;
  }
  saveMaterialLibrary([...merged.values()], { reason: 'import', fileName: options.fileName || '' });
  return stats;
}

function importMaterialCSV(event) {
  const file = event.target.files[0]; if(!file) return;
  const reader = new FileReader();
  reader.onload = function(e) {
    try {
      const lines = e.target.result.split(/\r?\n/).filter(line => line.trim() !== '');
      if(lines.length < 2) { showToast('材料库 CSV 文件为空', 'warn'); return; }
      const result = importMaterialRows(lines.map(parseCSVLine), { fileName: file.name });
      showToast(`材料库导入完成，更新/新增 ${result.imported} 条记录`, 'ok');
    } catch (err) {
      console.error(err);
      showToast('材料库 CSV 解析失败，请检查文件格式。', 'error');
    }
  };
  reader.readAsText(file, 'UTF-8'); event.target.value = '';
}
function openEditMaterialStock(encodedKey) {
  if(getAssistantRole() === 'viewer') { showToast('当前为只读账号，不能修改材料记录。', 'warn'); return; }
  const key = decodeURIComponent(encodedKey);
  const library = getMaterialLibrary();
  const index = library.findIndex(item => materialKey(item) === key);
  if(index < 0) { showToast('没有找到这条材料记录，可能已被重新导入覆盖。', 'warn'); return; }
  const item = library[index];
  openDataEditModal(`
    <div class="data-edit-panel" role="dialog" aria-modal="true" aria-labelledby="materialStockTitle">
      <div class="data-edit-head">
        <h3 id="materialStockTitle">编辑材料记录</h3>
        <button type="button" class="data-edit-close" onclick="closeDataEditModal()" aria-label="关闭">×</button>
      </div>
      <p class="data-edit-sub">${escapeHTML(item.component || '')} · ${escapeHTML(item.position || '')} · ${escapeHTML(item.spec || '')}</p>
      <div class="form-group"><label>部件名称</label><input type="text" id="ms-component" value="${escapeHTML(String(item.component ?? ''))}" /></div>
      <div class="form-group"><label>系统代码</label><input type="text" id="ms-sys" list="ms-sys-options" value="${escapeHTML(String(item.sys ?? ''))}" /><datalist id="ms-sys-options">${ALL_CODE_SYSTEMS.map(s => `<option value="${escapeHTML(s.sys)}">${escapeHTML(s.sys)} · ${escapeHTML(s.label)}</option>`).join('')}</datalist></div>
      <div class="form-group"><label>分段/位置（保留开头序号）</label><input type="text" id="ms-position" value="${escapeHTML(String(item.position ?? ''))}" /></div>
      <div class="form-group"><label>结构形式</label><input type="text" id="ms-shape" value="${escapeHTML(String(item.shape ?? ''))}" placeholder="例: 直管 / 蛇形管 / U形管" /></div>
      <div class="form-group"><label>规格型号</label><input type="text" id="ms-spec" value="${escapeHTML(String(item.spec ?? ''))}" placeholder="例: Φ63.5×7.5（多种用、分隔）" oninput="syncMaterialEditSpec()" /></div>
      <div class="form-group"><label>管径 / 壁厚(mm)（由规格自动识别）</label><input type="text" id="ms-size-preview" readonly style="opacity:.75;" value="${escapeHTML(materialEditSpecPreview(item.spec))}" /></div>
      <div class="form-group"><label>材质</label><input type="text" id="ms-material" value="${escapeHTML(String(item.material ?? ''))}" placeholder="例: SA-210C" /></div>
      <p class="data-edit-sub">限值只录入已有批准依据；留空保留材料库设计值或待核状态。</p>
      ${Object.entries(MATERIAL_LIMIT_FIELDS).map(([key, label]) => `<div class="form-group"><label for="ms-${key}">${label}</label><input id="ms-${key}" type="text" value="${escapeHTML(String(item[key] ?? ''))}" /></div>`).join('')}
      <div class="form-group"><label>库存根数</label><input type="text" id="ms-stock" value="${escapeHTML(String(item.stockQty ?? ''))}" placeholder="例: 120（可留空）" /></div>
      <div class="form-group"><label>库存总长度(m)</label><input type="text" id="ms-length" value="${escapeHTML(String(item.totalLengthM ?? ''))}" placeholder="例: 360（可留空）" /></div>
      <div class="form-group"><label>预留位置</label><input type="text" id="ms-reserve" value="${escapeHTML(String(item.reserveLocation ?? ''))}" placeholder="例: 1号库房B区" /></div>
      <div class="form-group"><label>备注</label><textarea id="ms-remark" rows="3">${escapeHTML(String(item.remark ?? ''))}</textarea></div>
      <div style="display:flex; gap:10px; margin-top:6px;">
        <button class="btn" style="flex:1;" onclick="saveMaterialStockEdit('${escapeHTML(encodedKey)}')"><svg class="btn-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg> 保存修改</button>
        <button class="btn btn-outline" onclick="closeDataEditModal()">取消</button>
      </div>
    </div>`);
}
function materialEditSpecPreview(spec) {
  const size = parseSpecSize(spec);
  return size.diameter ? `Φ${size.diameter} × ${size.wallThickness || '?'}` : '（按规格自动识别）';
}
function syncMaterialEditSpec() {
  const preview = document.getElementById('ms-size-preview');
  if(preview) preview.value = materialEditSpecPreview(document.getElementById('ms-spec')?.value || '');
}
function saveMaterialStockEdit(encodedKey) {
  if(getAssistantRole() === 'viewer') { showToast('当前为只读账号，不能修改材料记录。', 'warn'); return; }
  const key = decodeURIComponent(encodedKey);
  const fields = {
    component: (document.getElementById('ms-component')?.value || '').trim(),
    sys: (document.getElementById('ms-sys')?.value || '').trim().toUpperCase(),
    position: (document.getElementById('ms-position')?.value || '').trim(),
    shape: (document.getElementById('ms-shape')?.value || '').trim(),
    spec: (document.getElementById('ms-spec')?.value || '').trim(),
    material: (document.getElementById('ms-material')?.value || '').trim(),
    stockQty: (document.getElementById('ms-stock')?.value || '').trim(),
    totalLengthM: (document.getElementById('ms-length')?.value || '').trim(),
    reserveLocation: (document.getElementById('ms-reserve')?.value || '').trim(),
    remark: (document.getElementById('ms-remark')?.value || '').trim()
  };
  const pureNumber = (text) => /^\d+(\.\d+)?$/.test(text);
  if(!fields.component || !fields.position || !fields.spec) { showToast('部件名称、分段/位置、规格型号不能为空。', 'warn'); return; }
  if(!ALL_CODE_SYSTEMS.some(s => s.sys === fields.sys)) { showToast('系统代码请从列表选择（如 SLB、GGRQ、SMQ）。', 'warn'); return; }
  if(fields.stockQty && !pureNumber(fields.stockQty)) { showToast('库存根数请填数字（如 120），或留空。', 'warn'); return; }
  if(fields.totalLengthM && !pureNumber(fields.totalLengthM)) { showToast('库存总长度请填数字（米，如 360），或留空。', 'warn'); return; }
  const library = getMaterialLibrary();
  const index = library.findIndex(item => materialKey(item) === key);
  if(index < 0) { showToast('没有找到这条材料记录，可能已被重新导入覆盖。', 'warn'); return; }
  for(const key of Object.keys(MATERIAL_LIMIT_FIELDS)) fields[key] = (document.getElementById('ms-' + key)?.value ?? library[index][key] ?? '').trim();
  const problem = materialLimitError(fields);
  if(problem) { showToast(problem, 'warn'); return; }
  const original = library[index];
  if((original.sys !== fields.sys || original.spec !== fields.spec || normalizeMaterial(original.material) !== normalizeMaterial(fields.material)) && Object.keys(MATERIAL_LIMIT_FIELDS).some(key => original[key] && original[key] === fields[key])) {
    showToast('规格或材质已改变。请先清除旧限值并核对新依据，不能沿用原限值。', 'warn'); return;
  }
  const size = parseSpecSize(fields.spec);
  const next = library.map((item, i) => i === index
    ? { ...item, ...fields, diameter: size.diameter || '', wallThickness: size.wallThickness || '', _edited: true }
    : item);
  saveMaterialLibrary(next, { reason: 'manual' });
  closeDataEditModal();
  showToast('材料记录已更新并同步（若已登录云端）。', 'ok');
}
function renderMaterialLibrary(key) {
  if(deferViewRender('components')) return;
  const c = COMPONENTS[key];
  const componentName = MATERIAL_COMPONENT_BY_TAB[key] || c?.name || '';
  const allRows = getMaterialLibrary();
  const rows = allRows.filter(item => item.component === componentName || item.sys === c?.sys);
  const stockRows = rows.filter(item => item.stockQty || item.totalLengthM || item.reserveLocation).length;
  const tableRows = rows.map((item, index) => {
    const rule = materialRuleForRow(item);
    return `
    <tr data-material-row="${index}">
      <td>${escapeHTML(materialCell(item.categoryNo))}</td>
      <td style="font-family:inherit" title="${escapeHTML(item.sampleName || item.position)}">${escapeHTML(item.sampleName || item.position)}</td>
      <td>${escapeHTML(materialCell(item.diameter))}</td>
      <td>${escapeHTML(materialCell(item.wallThickness))}</td>
      <td style="font-family:inherit" title="${escapeHTML(materialCell(item.material))}">${escapeHTML(materialCell(item.material))}</td>
      <td>${escapeHTML(materialCell(rule.pressure))}</td>
      <td>${escapeHTML(materialCell(rule.temperature))}</td>
      <td>${escapeHTML(materialCell(rule.straight))}</td>
      <td>${escapeHTML(materialCell(rule.bendRadius))}</td>
      <td>${escapeHTML(materialCell(rule.bend))}</td>
      <td>${escapeHTML(materialCell(item.spec))}</td>
      <td>${escapeHTML(materialCell(item.stockQty))}</td>
      <td>${escapeHTML(materialCell(item.totalLengthM))}</td>
      <td style="font-family:inherit; min-width:220px; white-space:normal;">${escapeHTML(materialCell(item.remark))}</td>
      <td>${getAssistantRole() === 'viewer' ? '' : `<button class="btn btn-outline" style="padding:2px 8px; font-size:11px;" onclick="openEditMaterialStock('${encodeURIComponent(materialKey(item))}')">编辑</button>`}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="15" style="text-align:center; padding:20px;">暂无材料记录，可通过材料库 CSV 导入维护。</td></tr>';
  document.getElementById('compContent').innerHTML = `
    <div class="card">
      <div class="card-title"><span class="badge ${c?.badge || 'badge-sh'}">${escapeHTML(c?.sys || '')}</span> ${escapeHTML(componentName)} 材料清单</div>
      <div class="info-grid">
        <div class="info-item"><div class="k">材料记录</div><div class="v">${rows.length} 条</div></div>
        <div class="info-item"><div class="k">库存维护项</div><div class="v">${stockRows} 条</div></div>
        <div class="info-item"><div class="k">维护方式</div><div class="v">页面编辑 / CSV 导入导出</div></div>
      </div>
    </div>
    <section id="material-stock-chart" class="card op-stock"></section>
    <details class="card analysis-disclosure" id="material-records">
      <summary>查询或编辑材料明细</summary>
      <button type="button" class="btn btn-outline" id="material-clear-selection" hidden>查看全部规格</button>
      <div class="table-wrap material-table-wrap"><table class="material-table">
        <colgroup>
          <col class="mt-no"><col class="mt-name"><col class="mt-od"><col class="mt-wall"><col class="mt-material">
          <col class="mt-pressure"><col class="mt-temperature"><col class="mt-straight"><col class="mt-bend-radius"><col class="mt-bend">
          <col class="mt-spec"><col class="mt-stock-qty"><col class="mt-stock-length"><col class="mt-remark"><col class="mt-actions">
        </colgroup>
        <thead><tr><th>序号</th><th>名称</th><th>外径(mm)</th><th>取用壁厚(mm)</th><th>材料</th><th>设计压力(MPa)</th><th>设计温度(℃)</th><th>直管理论计算厚度(mm)</th><th>弯管半径(mm)</th><th>弯管外侧理论计算厚度(mm)</th><th>规格型号</th><th>库存根数</th><th>库存总长度(m)</th><th>备注</th><th>操作</th></tr></thead><tbody>${tableRows}</tbody></table></div>
    </details>`;
  window.BTOperationalCharts?.renderStock(document.getElementById('material-stock-chart'), rows);
  const clear = document.getElementById('material-clear-selection');
  if (clear) clear.onclick = () => {
    document.querySelectorAll('#material-records [data-material-row]').forEach(row => { row.hidden = false; });
    clear.hidden = true;
    document.querySelector('#material-records > summary')?.focus();
  };
}
function renderComponent(key) { renderMaterialLibrary(key); }
function renderHeaders() { document.getElementById('shHeaders').innerHTML = SH_HEADERS.map(h => `<tr><td>${h.n}</td><td>${h.name}</td><td>${h.spec}</td><td>${h.mat}</td></tr>`).join(''); document.getElementById('rhHeaders').innerHTML = RH_HEADERS.map(h => `<tr><td>${h.n}</td><td>${h.name}</td><td>${h.spec}</td><td>${h.mat}</td></tr>`).join(''); document.getElementById('ecoHeaders').innerHTML = ECO_HEADERS.map(h => `<tr><td>${h.n}</td><td>${h.name}</td><td>${h.spec}</td><td>${h.mat}</td></tr>`).join(''); }

function updateLifecycleDropdown() {
  if(deferViewRender('tube-analysis')) return;
  const sel = document.getElementById('lcSelect');
  const previous = sel.value;
  const codes = [...new Set(userDB.events.map(e => e.code))];
  sel.innerHTML = '<option value="">-- 请选择管码 --</option>' + codes.map(c => `<option value="${escapeHTML(c)}">${escapeHTML(c)}</option>`).join('');
  if(codes.includes(previous)) sel.value = previous;
}
function loadLifecycle(customCode) {
  const code = customCode || document.getElementById('lcSelect').value || document.getElementById('lcCustomCode').value.trim().toUpperCase();
  if(!code) return;
  const profile = getTubeProfileData(code);
  if(!profile) { document.getElementById('lcContent').innerHTML = `<div class="alert alert-warn">未找到 ${escapeHTML(code)} 的任何数据。</div>`; return; }
  document.getElementById('lcContent').innerHTML = buildTubeProfileHTML(code, { context: 'lifecycle' });
  analyzeTubeDetails(code);
}

function renderMatrix() {
  const tbody = document.getElementById('matrixBody');
  tbody.innerHTML = matrix.map(m => {
    const count = matrixRowCount(m);
    return `<tr><td style="font-family:inherit">${m.name}</td><td><span class="badge ${m.badge}">${m.sys}</span></td><td>${m.comp} · ${m.label || COMPONENT_LABELS[m.comp] || ''}</td><td>${matrixRowRangeText(m)}</td><td style="color:var(--accent)">${count}</td><td>${m.spec}</td><td style="font-family:inherit;font-size:11px">${m.mat}</td></tr>`;
  }).join('');
  /* 四张统计卡与生成说明统一取矩阵口径，避免写死数字与 matrix 定义脱节 */
  const stats = tubeLedgerMatrixStats();
  const setStatText = (id, text) => { const el = document.getElementById(id); if(el) el.textContent = text; };
  setStatText('invTotal', stats.total.toLocaleString());
  setStatText('invWW', stats.slb.toLocaleString());
  setStatText('invSH', stats.sh.toLocaleString());
  setStatText('invRhEco', stats.rhEco.toLocaleString());
  setStatText('invTotalNote', `${stats.total.toLocaleString()}条/炉`);
}
function pad(n, len) { return String(n).padStart(len, '0'); }
const MAINTENANCE_CYCLE_YEARS = 6;
const MAINTENANCE_OUTAGE_INTERVAL_YEARS = 2;
const MAINTENANCE_OUTAGE_COUNT = 3;
const MAINTENANCE_OUTAGE_PATTERN = [
  { type: 'A修', durationDays: 50, workloadShare: 50 },
  { type: 'C修', durationDays: 30, workloadShare: 25 },
  { type: 'C修', durationDays: 30, workloadShare: 25 }
];
/* 两台机组检修基线（业主 2026-10 确认）：
   2号机：2021-11 A修 → 2023 C修 → 2025 C修 → 2027-04 计划A修（后续 2029C / 2031C）
   1号机：2022-10 A修 → 2024-04 C修 → 2026-04 C修 → 2028-04 计划A修（后续 2030C / 2032C）
   计划年公式 year = startYear + 第N次停炉×2，故单炉视图基准年取「下次A修的前一个停炉年」：2号机 2025、1号机 2026。 */
const MAINTENANCE_UNIT_BASELINES = {
  '2': { historyLabels: ['2021A修', '2023C修', '2025C修'], nextA: '2027年4月', cycleStartYear: 2025 },
  '1': { historyLabels: ['2022A修', '2024C修', '2026C修'], nextA: '2028年4月', cycleStartYear: 2026 }
};
const MAINTENANCE_INSPECTION_ITEMS = ['割管取样', '射线', '测厚', '硬度', '防磨防爆检查'];
const MAINTENANCE_SYSTEM_PRIORITY = ['GZRQ', 'GGRQ', 'PSGRQ', 'DPGRQ', 'DZRQ', 'DGRQ', 'SLB', 'RSH', 'WSH', 'SMQ'];
function maintenanceFocusForSurface(sys) {
  if(['GGRQ', 'GZRQ', 'PSGRQ', 'DPGRQ'].includes(sys)) return '高温蠕变、氧化皮堆积、异种钢焊口和弯头外弧减薄';
  if(['DGRQ', 'DZRQ', 'SMQ'].includes(sys)) return '烟气冲刷、磨损减薄、支吊卡涩和积灰腐蚀';
  if(sys === 'SLB') return '水冷壁高热负荷区、防磨瓦、鳍片焊缝和局部鼓包';
  return '吊挂、密封、包覆区域和历史缺陷复查';
}
function maintenanceSystemPriority(sys) {
  const index = MAINTENANCE_SYSTEM_PRIORITY.indexOf(sys);
  return index >= 0 ? index : MAINTENANCE_SYSTEM_PRIORITY.length;
}
function maintenanceHistoryScore(text, status = '') {
  const value = `${text || ''} ${status || ''}`;
  let score = 0;
  [
    { pattern: /danger|严重|爆管|泄漏|裂纹|超标|更换|失效|异常|减薄至|蠕变损伤/i, score: 8 },
    { pattern: /warn|预警|减薄|蠕变|氧化皮|鼓包|硬度异常|脱碳|过热|磨损/i, score: 5 },
    { pattern: /射线|测厚|硬度|金相|割管|防磨防爆|检修|复查/i, score: 2 }
  ].forEach(rule => { if(rule.pattern.test(value)) score += rule.score; });
  return score;
}
function collectMaintenanceHistorySignals(boiler = 'all') {
  const signals = Object.fromEntries(CODE_SYSTEMS.map(item => [item.sys, { historyScore: 0, count: 0, reasons: [], latestDate: '' }]));
  const addSignal = (sys, score, reason, date = '') => {
    if(!signals[sys]) return;
    signals[sys].historyScore += score;
    signals[sys].count += 1;
    if(date && (!signals[sys].latestDate || new Date(date) > new Date(signals[sys].latestDate))) signals[sys].latestDate = date;
    if(reason && signals[sys].reasons.length < 4) signals[sys].reasons.push(reason);
  };
  Object.entries(systemLifecycleData()).forEach(([code, item]) => {
    if(boiler !== 'all' && getCodeBoiler(code) !== boiler) return;
    const sys = getCodeSystem(code);
    const timelineText = (item.timeline || []).map(t => `${t.t || ''}${t.d || ''}`).join(' ');
    const score = maintenanceHistoryScore(`${item.name || ''} ${item.risk || ''} ${timelineText}`, item.status);
    if(score) addSignal(sys, score, `系统样例：${item.risk || item.name || code}`, item.install);
  });
  userDB.events.forEach(event => {
    if(boiler !== 'all' && eventBoiler(event) !== boiler) return;
    const sys = getCodeSystem(event.code);
    const score = maintenanceHistoryScore(`${event.type || ''} ${event.desc || ''} ${event.thickness || ''} ${event.hardness || ''}`);
    if(score) addSignal(sys, score, `本地记录：${event.type || '检测'} ${event.desc || event.code}`, event.date);
  });
  userDB.replacements.forEach(record => {
    const recordBoiler = getCodeBoiler(record.oldCode) || getCodeBoiler(record.newCode);
    if(boiler !== 'all' && recordBoiler !== boiler) return;
    [record.oldCode, record.newCode].forEach(code => {
      const sys = getCodeSystem(code);
      addSignal(sys, 8, `换管记录：${record.reason || record.oldCode}`, record.date);
    });
  });
  return signals;
}
function getMaintenanceLedgerSurfaces() {
  const aggregates = new Map();
  matrix.forEach(row => {
    const ledgerCount = matrixRowCount(row);
    const current = aggregates.get(row.sys) || {
      sys: row.sys,
      label: CODE_SYSTEMS.find(item => item.sys === row.sys)?.label || row.name,
      ledgerCount: 0,
      specs: new Set(),
      materials: new Set(),
      zones: new Set(),
      badge: row.badge
    };
    current.ledgerCount += ledgerCount;
    current.specs.add(row.spec);
    current.materials.add(row.mat);
    current.zones.add(`${row.comp} · ${row.label || COMPONENT_LABELS[row.comp] || ''}`);
    aggregates.set(row.sys, current);
  });
  return [...aggregates.values()].map(item => ({
    ...item,
    spec: [...item.specs].join(' / '),
    material: [...item.materials].join(' / '),
    zones: [...item.zones].join(' / ')
  }));
}
function getLatestMaintenanceContext(boiler = 'all') {
  const records = [];
  const pushRecord = (sys, date, type, desc, source) => {
    if(!sys) return;
    records.push({ sys, date: date || '', type: type || '检修记录', desc: desc || '', source });
  };
  Object.entries(systemLifecycleData()).forEach(([code, item]) => {
    if(boiler !== 'all' && getCodeBoiler(code) !== boiler) return;
    const sys = getCodeSystem(code);
    (item.timeline || []).forEach(t => pushRecord(sys, t.date, t.t, t.d, '系统寿命样例'));
    pushRecord(sys, item.install, '投运/样例', item.risk || item.name, '系统寿命样例');
  });
  userDB.events.forEach(event => {
    if(boiler !== 'all' && eventBoiler(event) !== boiler) return;
    if(!/检修|检查|防磨防爆|测厚|射线|硬度|金相|割管|取样|更换|裂纹|磨损|减薄|蠕变/i.test(`${event.type || ''} ${event.desc || ''}`)) return;
    pushRecord(getCodeSystem(event.code), event.date, event.type, event.desc, '本地检测记录');
  });
  userDB.replacements.forEach(record => {
    const recordBoiler = getCodeBoiler(record.oldCode) || getCodeBoiler(record.newCode);
    if(boiler !== 'all' && recordBoiler !== boiler) return;
    pushRecord(getCodeSystem(record.oldCode), record.date, '管段更换', record.reason || record.oldCode, '更换登记');
    pushRecord(getCodeSystem(record.newCode), record.date, '管段更换', record.reason || record.newCode, '更换登记');
  });
  records.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  const bySys = {};
  records.forEach(record => {
    if(!bySys[record.sys]) bySys[record.sys] = [];
    bySys[record.sys].push(record);
  });
  return { latest: records[0] || null, bySys, records };
}
function buildAntiWearExpansionRecommendation(surface, latestContext) {
  const latest = latestContext.bySys[surface.sys]?.[0] || null;
  const latestText = latest ? `最近一次检修：${latest.date || '-'} ${latest.type || ''}（${latest.source || ''}）${latest.desc ? `，${latest.desc}` : ''}` : '最近一次检修：暂无明确记录';
  const signalText = `${surface.historyReasons?.join('；') || ''} ${latest?.type || ''} ${latest?.desc || ''}`;
  const abnormal = maintenanceHistoryScore(signalText, surface.historyScore >= 8 ? 'warn' : '') >= 5;
  const supplemental = !latest
    ? '重点补充：本周期首次建立防磨防爆基准，A修优先完成全视距排查和影像留档'
    : /防磨防爆|磨损|冲刷|护瓦|防磨瓦/i.test(`${latest.type || ''} ${latest.desc || ''}`)
      ? '重点补充：复核上次防磨防爆问题点、已处理部位和同排同屏相邻部位'
      : '重点补充：最近一次检修未明确防磨防爆结论，补做烟气冲刷、管卡磨损、防磨瓦和焊缝外观检查';
  const ranges = {
    SLB: '扩大检查范围：高热负荷区、燃烧器周边、卫燃带边界、相邻±3排及鳍片焊缝',
    GGRQ: '扩大检查范围：同屏相邻±2屏、外圈弯头、夹持管、异种钢焊口和吹灰器覆盖区',
    GZRQ: '扩大检查范围：同屏相邻±2屏、外圈弯头、定位管夹、入口喷水影响区和烟气走廊',
    PSGRQ: '扩大检查范围：屏底外圈、包扎管、相邻±2屏、管排晃动磨损和高温腐蚀区',
    DPGRQ: '扩大检查范围：屏底夹持管、外圈迎烟面、结渣冲刷区和相邻小屏',
    DGRQ: '扩大检查范围：水平段迎烟面、吹灰器附近、积灰桥接区、同排上下游管组',
    DZRQ: '扩大检查范围：水平段下部、支撑块/管卡接触点、低速积灰区和垂直段过渡区',
    SMQ: '扩大检查范围：蛇形管迎烟面、弯头外弧、灰斗上方、低温腐蚀和飞灰磨损区',
    RSH: '扩大检查范围：吊挂管、穿墙密封、顶棚边界和包覆过渡焊缝',
    WSH: '扩大检查范围：包墙密封区、角部膨胀缝、支吊结构接触点和相邻包覆管'
  };
  const expansion = ranges[surface.sys] || '扩大检查范围：同规格、同材质、同烟气冲刷路径及相邻管排';
  return `${latestText}；${supplemental}；${abnormal ? expansion : `常规范围：${expansion.replace('扩大检查范围：', '')}`}`;
}
function splitSurfacesByWorkload(surfaces) {
  const workloadTotal = surfaces.reduce((sum, surface) => sum + (surface.ledgerCount || 1), 0);
  const groups = MAINTENANCE_OUTAGE_PATTERN.map(pattern => ({ targetWorkload: workloadTotal * pattern.workloadShare / 100, workload: 0, surfaces: [] }));
  let groupIndex = 0;
  surfaces.forEach(surface => {
    const current = groups[groupIndex];
    if(groupIndex < groups.length - 1 && current.surfaces.length && current.workload >= current.targetWorkload) groupIndex += 1;
    groups[groupIndex].surfaces.push(surface);
    groups[groupIndex].workload += surface.ledgerCount || 1;
  });
  return groups.map(group => group.surfaces);
}
function buildMaintenanceOutagePlan(cycleStartYear = new Date().getFullYear(), boiler = 'all') {
  /* 单炉视图锁定机组真实检修基线（2号机下次A修 2027-04、1号机 2028-04）；
     基准年输入只影响全厂合并视图与超期未检的统计口径，不改变单炉的排程年份 */
  const baseline = MAINTENANCE_UNIT_BASELINES[boiler];
  const startYear = baseline ? baseline.cycleStartYear : (Number.isFinite(Number(cycleStartYear)) ? Number(cycleStartYear) : new Date().getFullYear());
  const historySignals = collectMaintenanceHistorySignals(boiler);
  const latestContext = getLatestMaintenanceContext(boiler);
  const rankedSurfaces = getMaintenanceLedgerSurfaces().map(surface => ({
    ...surface,
    historyScore: historySignals[surface.sys]?.historyScore || 0,
    historyCount: historySignals[surface.sys]?.count || 0,
    historyReasons: historySignals[surface.sys]?.reasons || [],
    latestHistoryDate: historySignals[surface.sys]?.latestDate || '',
    focus: maintenanceFocusForSurface(surface.sys)
  })).sort((a, b) => b.historyScore - a.historyScore || a.sys.localeCompare(b.sys));
  const workloadGroups = splitSurfacesByWorkload(rankedSurfaces);
  return MAINTENANCE_OUTAGE_PATTERN.map((pattern, index) => {
    const outageNo = index + 1;
    const surfaces = (workloadGroups[index] || []).map(surface => ({
      ...surface,
      outageNo,
      antiWearExpansion: buildAntiWearExpansionRecommendation(surface, latestContext)
    }));
    return {
      outageNo,
      type: pattern.type,
      durationDays: pattern.durationDays,
      workloadShare: pattern.workloadShare,
      boiler,
      year: startYear + (outageNo * MAINTENANCE_OUTAGE_INTERVAL_YEARS),
      cycleYear: outageNo * MAINTENANCE_OUTAGE_INTERVAL_YEARS,
      surfaces,
      items: MAINTENANCE_INSPECTION_ITEMS,
      latestMaintenance: latestContext.latest,
      focus: surfaces.map(surface => {
        const basis = surface.historyScore ? `历史风险${surface.historyScore}分，${surface.historyReasons.join('；')}` : '无高风险历史记录，按周期覆盖';
        return `${surface.label}：${surface.focus}；优化依据：${basis}；${surface.antiWearExpansion}`;
      }).join('；')
    };
  });
}
const MAINTENANCE_PHYSICAL_CHECK_RE = /测厚|厚度|射线|硬度|金相|割管|取样|检查|检修|防磨防爆|无损|超声|UT|RT|PT|MT|复查|复检|换管|更换/i;
function isMaintenanceInspectionRecord(record) {
  return MAINTENANCE_PHYSICAL_CHECK_RE.test(`${record?.type || ''} ${record?.desc || ''} ${record?.t || ''} ${record?.d || ''}`);
}
function getInspectionAsOfDate(asOfYear) {
  const year = Number(asOfYear) || new Date().getFullYear();
  return new Date(year, 11, 31, 23, 59, 59);
}
function yearsSinceDate(dateText, asOfYear) {
  if(/^\d{4}$/.test(String(dateText || ''))) return Math.max(0, Number(asOfYear) - Number(dateText));
  const date = new Date(dateText || 0);
  if(Number.isNaN(date.getTime())) return null;
  return Math.max(0, (getInspectionAsOfDate(asOfYear) - date) / (365.25 * 24 * 60 * 60 * 1000));
}
/* 矩阵行 → 该行(单机组)的规范编码清单；方向/方位取行内首选字母，其余字母仅用于校验 */
function matrixExpandCodes(m, unit) {
  const out = [];
  const prefix = `${unit}G-${m.sys}-${m.comp}`;
  if(m.special === 'rsq') {
    for(let c = m.corners[0]; c <= m.corners[1]; c += 1) {
      for(const layer of m.layers) {
        for(let n = m.nozzles[0]; n <= m.nozzles[1]; n += 1) {
          out.push({ code: `${prefix}-J${c}-${layer}${pad(n, 2)}-Q`, loc: `${c}号角 · ${layer}层第${n}喷口` });
        }
      }
    }
    return out;
  }
  const posList = m.pos ? [m.pos] : Array.from({length: m.pMax}, (_, i) => `${m.posLetters[0]}${pad(i + 1, 3)}`);
  const pos2List = m.pos2Letters ? Array.from({length: m.p2Max}, (_, i) => `${m.pos2Letters[0]}${pad(i + 1, 3)}`) : [null];
  const spaceList = m.spaces ? Array.from({length: m.spaces[1] - m.spaces[0] + 1}, (_, i) => `${m.spaces[0] + i}KJ`) : [null];
  /* 悬挂屏回路行（loopPairing）与省煤器组别行（dualDir）：两个方向字母都是不同物理管段，双向都进台账；
     其余行只展开规范方向（dirs 首位），反方向靠镜像归一。 */
  const dirList = (m.loopPairing || m.dualDir) ? m.dirs : [m.dirs[0]];
  for(const dir of dirList) {
    for(const sp of spaceList) {
      for(const p of posList) {
        for(const p2 of pos2List) {
          const head = [sp, p, p2].filter(Boolean).join('-');
          /* 集箱进出口侧蛇形管段（segSuffix）：尾部 -SQ-{U|D}，无管号与 Q/W 尾段 */
          if(m.segSuffix) {
            const locParts = [
              sp ? `第${parseInt(sp, 10)}检修空间` : '',
              `第${parseInt(p.slice(1), 10)}片 · 第${parseInt(p2.slice(1), 10)}根`,
              (m.dirLabels && m.dirLabels[dir]) || `${m.segSuffix}·${dir}`
            ].filter(Boolean);
            out.push({ code: `${prefix}-${head}-${m.segSuffix}-${dir}`, loc: locParts.join(' · ') });
            continue;
          }
          for(let t = 1; t <= m.tMax; t += 1) {
            const locParts = [
              sp ? `第${parseInt(sp, 10)}检修空间` : '',
              m.pos ? `${m.pos}墙/坡` : `第${parseInt(p.slice(1), 10)}排/屏`,
              p2 ? `第${parseInt(p2.slice(1), 10)}小屏` : '',
              `${dir}${pad(t, 3)}`
            ].filter(Boolean);
            out.push({ code: `${prefix}-${[head, `${dir}${pad(t, 3)}`].filter(Boolean).join('-')}-Q`, loc: locParts.join(' · ') });
          }
        }
      }
    }
  }
  return out;
}
function matrixRowCount(m) {
  if(m.special === 'rsq') return (m.corners[1] - m.corners[0] + 1) * m.layers.length * (m.nozzles[1] - m.nozzles[0] + 1);
  if(m.segSuffix) return m.pMax * (m.pos2Letters ? m.p2Max : 1) * m.dirs.length;
  /* 悬挂屏回路行双向展开（F 入口段 + B 出口段）；省煤器组别行双向展开（U 上组 + D 下组）；其余行只计规范方向 */
  const dirFactor = (m.loopPairing || m.dualDir) ? m.dirs.length : 1;
  let count = (m.pos ? 1 : m.pMax * (m.pos2Letters ? m.p2Max : 1)) * m.tMax * dirFactor;
  if(m.spaces) count *= (m.spaces[1] - m.spaces[0] + 1);
  return count;
}
/* 台账矩阵统计：管理单元总数与分系统口径，随 matrix 定义自动更新（勿写死数字） */
function tubeLedgerMatrixStats() {
  const stats = { total: 0, slb: 0, sh: 0, rhEco: 0 };
  matrix.forEach(item => {
    const count = matrixRowCount(item);
    stats.total += count;
    if(item.sys === 'SLB') stats.slb += count;
    else if(['DGRQ', 'DPGRQ', 'PSGRQ', 'GGRQ'].includes(item.sys)) stats.sh += count;
    else stats.rhEco += count;
  });
  return stats;
}
function matrixRowRangeText(m) {
  if(m.special === 'rsq') return `J${m.corners[0]}~J${m.corners[1]} · ${m.layers[0]}~${m.layers[m.layers.length - 1]}层 · 喷口${m.nozzles[0]}~${m.nozzles[1]}`;
  if(m.segSuffix) return `${m.posLetters.join('/')}${pad(1, 3)}~${m.pMax} × ${m.pos2Letters.join('/')}${pad(1, 3)}~${m.p2Max} · ${m.segSuffix}-${m.dirs.join('/')}`;
  if(m.pos) return `${m.pos} · 管1~${m.tMax}`;
  const posText = `${m.posLetters.join('/')}${pad(1, 3)}~${m.pMax}`;
  const pos2Text = m.pos2Letters ? ` × ${m.pos2Letters.join('/')}${pad(1, 3)}~${m.p2Max}` : '';
  const spaceText = m.spaces ? ` · 空间${m.spaces[0]}~${m.spaces[1]}KJ` : '';
  return `${posText}${pos2Text}${spaceText} · ${m.dirs.join('/')}1~${m.tMax}${m.fieldDirs ? (m.fieldTMax ? `；现场${m.fieldDirs.join('/')}1~${m.fieldTMax}（F↔B镜像归一）` : '；现场F/B管位总数待核') : ''}`;
}
function getGeneratedTubeLedgerRows(boiler = 'all') {
  const cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
  const key = `ledger:${boiler}`;
  if(cache?.derived.has(key)) return cache.derived.get(key);
  // 全厂和单炉共用矩阵行。先合并矩阵，再按原录入顺序补本地管位，保留原有去重和炉号口径。
  const boilers = boiler === 'all' ? ['1', '2'] : [String(boiler)];
  const byCode = new Map();
  for(const boilerId of boilers) {
    const baseKey = `ledger-matrix:${boilerId}`;
    let base = cache?.derived.get(baseKey);
    if(!base) {
      base = new Map();
      for(const item of matrix) {
        const label = CODE_SYSTEMS.find(sys => sys.sys === item.sys)?.label || item.name;
        for(const entry of matrixExpandCodes(item, boilerId)) {
          const position = tubePositionKey(entry.code);
          const row = { code: entry.code, boiler: boilerId, sys: item.sys, label, surface: item.name,
            location: entry.loc, spec: item.spec, material: item.mat, badge: item.badge };
          // 索引不进入导出、助手快照或检修明细的字段。
          Object.defineProperty(row, 'positionKey', { value: position });
          base.set(position, row);
        }
      }
      cache?.derived.set(baseKey, base);
    }
    for(const [position, row] of base) byCode.set(position, row);
  }
  userDB.events.forEach(event => {
    const code = normalizedTubeCode(event.code);
    const position = tubePositionKey(code);
    if(!code || byCode.has(position)) return;
    if(boiler !== 'all' && eventBoiler(event) !== String(boiler)) return;
    const comp = matchComponentFromCode(code);
    byCode.set(position, {
      code,
      boiler: eventBoiler(event) || getCodeBoiler(code),
      sys: getCodeSystem(code),
      label: CODE_SYSTEMS.find(sys => sys.sys === getCodeSystem(code))?.label || comp?.name || '本地录入管段',
      surface: comp?.name || '本地录入管段',
      location: tubeLocationText(code),
      spec: event.spec || comp?.spec || '',
      material: event.material || comp?.mat || '',
      badge: comp?.badge || 'badge-rh'
    });
  });
  const rows = [...byCode.values()];
  cache?.derived.set(key, rows);
  return rows;
}
function tubeLocationText(code) {
  const parsed = parseTubeCode(code);
  if(!parsed) return '-';
  if(parsed.corner !== null) return `${parsed.corner}号角 · ${parsed.layer}层第${parsed.nozzle}喷口`;
  if(parsed.partKind === 'SQ') return `第${parsed.posNum}片 · 第${parsed.pos2Num}根 · 蛇形管${parsed.dir === 'U' ? '上部' : '下部'}`;
  const posText = parsed.pos && /000$/.test(parsed.pos)
    ? ({ F000: '前墙/坡', B000: '后墙/坡', L000: '左墙/坡', R000: '右墙/坡' })[parsed.pos] || parsed.pos
    : parsed.pos ? `第${parsed.posNum}排/屏` : '';
  const parts = [
    parsed.space ? `第${parsed.space}检修空间` : '',
    posText,
    parsed.pos2 ? `第${parsed.pos2Num}小屏` : '',
    parsed.tube !== null ? `${parsed.dir}${pad(parsed.tube, 3)}` : '整排取样'
  ].filter(Boolean);
  return parts.join(' · ');
}
function maintenanceInspectionIndex(year, boiler, options = {}) {
  const key = JSON.stringify(['inspection-index', year, boiler, Boolean(options.localInspectionsOnly), new Date().toDateString()]);
  return cachedTubeData(key, () => collectTubeInspectionRecords(boiler, options));
}
function compareMaintenanceOrder(a, b) {
  return b.yearsSort - a.yearsSort || maintenanceSystemPriority(a.sys) - maintenanceSystemPriority(b.sys) || a.code.localeCompare(b.code);
}
function getDashboardInspectionCoverage(unit = dashboardUnit) {
  const year = Number(document.getElementById('maintenanceCycleStart')?.value) || new Date().getFullYear();
  return cachedTubeData(`inspection-coverage:${unit}:${year}`, () => {
    const inspections = maintenanceInspectionIndex(year, unit, { localInspectionsOnly: true });
    const grouped = new Map();
    let seen = 0;
    const rows = getGeneratedTubeLedgerRows(unit);
    for(const row of rows) {
      const latest = inspections.get(row.positionKey ?? tubePositionKey(row.code));
      let surface = grouped.get(row.sys);
      if(!surface) {
        surface = { sys: row.sys, total: 0, seen: 0, gaps: 0, first: null };
        grouped.set(row.sys, surface);
      }
      surface.total++;
      if(latest) { surface.seen++; seen++; } else surface.gaps++;
      // 保留原先按超期清单首次出现的系统顺序和标签，只排序每个系统的首行。
      if(!latest || !surface.gaps) {
        const candidate = { code: row.code, sys: row.sys, label: row.label, yearsSort: latest ? yearsSinceDate(latest.date, year) : 999 };
        if(!surface.first || compareMaintenanceOrder(candidate, surface.first) < 0) surface.first = candidate;
      }
    }
    const bySurface = [...grouped.values()].sort((a, b) => compareMaintenanceOrder(a.first, b.first))
      .map(({ sys, first, total, seen, gaps }) => ({ sys, label: first.label, total, seen, gaps }));
    return { total: rows.length, seen, gaps: rows.length - seen, bySurface };
  });
}
function openDashboardMaintenance(sys = 'all', unit = dashboardUnit) {
  const read = id => document.getElementById(id);
  read('maintenanceBoiler').value = ['1','2'].includes(unit) ? unit : 'all';
  const surface = read('maintenanceSurfaceFilter');
  surface.value = Array.from(surface.options).some(o => o.value === sys) ? sys : 'all';
  read('maintenanceOverdueThreshold').value = 'never';
  read('maintenanceLocalChecks').checked = true;
  read('maintenance-detail').open = true;
  viewLifecycle['maintenance-plan'].dirty = true;
  switchView('maintenance-plan');
  read('maintenance-detail').scrollIntoView({ block: 'start' });
}
function maintenanceEvidenceOptions() {
  return { localInspectionsOnly: Boolean(document.getElementById('maintenanceLocalChecks')?.checked) };
}
function collectTubeInspectionRecords(boiler = 'all', { localInspectionsOnly = false } = {}) {
  const records = new Map();
  const add = (code, date, type, desc, source) => {
    const normalized = String(code || '').toUpperCase();
    if(!normalized || !date || (localInspectionsOnly && yearsSinceDate(date, new Date().getFullYear()) === null)) return;
    const recordBoiler = getCodeBoiler(normalized);
    if(boiler !== 'all' && recordBoiler !== String(boiler)) return;
    const candidate = { code: normalized, date, type: type || '检查', desc: desc || '', source };
    const position = tubePositionKey(normalized);
    const old = records.get(position);
    if(!old || String(candidate.date).localeCompare(String(old.date)) > 0) records.set(position, candidate);
  };
  if(!localInspectionsOnly) Object.entries(systemLifecycleData()).forEach(([code, item]) => {
    (item.timeline || []).forEach(event => {
      if(isMaintenanceInspectionRecord(event)) add(code, event.date, event.t, event.d, '系统寿命样例');
    });
  });
  userDB.events.forEach(event => {
    if(localInspectionsOnly && (/报废|安装投运|换管|更换|计划/.test(event.type || '') || /^计划项[：:]/.test(String(event.desc || '').trim()))) return;
    if(isMaintenanceInspectionRecord(event)) add(event.code, event.date, event.type, event.desc, '本地检测记录');
  });
  if(!localInspectionsOnly) userDB.replacements.forEach(record => {
    add(record.oldCode, record.date, '管段更换', record.reason || '更换登记', '更换登记');
    add(record.newCode, record.date, '安装投运', `替换 ${record.oldCode || ''}`, '更换登记');
  });
  return records;
}
function classifyInspectionAging(years, hasRecord) {
  if(!hasRecord) return { priority: 'P1', bucket: '未见检查记录', threshold: 12, className: 'p1' };
  if(years >= 12) return { priority: 'P1', bucket: '12年以上', threshold: 12, className: 'p1' };
  if(years >= 10) return { priority: 'P2', bucket: '10年以上', threshold: 10, className: 'p2' };
  if(years >= 8) return { priority: 'P3', bucket: '8年以上', threshold: 8, className: 'p3' };
  if(years >= 6) return { priority: 'P4', bucket: '6年以上', threshold: 6, className: 'p4' };
  return { priority: '已查', bucket: '6年内', threshold: 0, className: 'p4' };
}
function maintenanceOverdueAction(row) {
  const focus = maintenanceFocusForSurface(row.sys);
  if(!row.hasRecord) return `无明确检查记录，先补测厚/硬度/外观，建立基准；${focus}`;
  if(row.yearsSince >= 12) return `立即列入最近停炉窗口，做测厚、硬度、金相/无损复核；${focus}`;
  if(row.yearsSince >= 10) return `优先安排A修或最近C修复查，高温区同步扩大到相邻屏/排；${focus}`;
  if(row.yearsSince >= 8) return `下次C修纳入抽查，结合吹灰器、管卡和迎烟面扩大检查；${focus}`;
  return `纳入6年滚动覆盖，补齐最近一次检查结论和影像记录；${focus}`;
}
function buildMaintenanceOverdueRows(asOfYear, boiler = 'all', options = {}) {
  const cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
  const cacheKey = JSON.stringify(['overdue', asOfYear, boiler, Boolean(options.localInspectionsOnly), new Date().toDateString()]);
  if(cache?.derived.has(cacheKey)) return cache.derived.get(cacheKey);
  const inspectionMap = cache ? maintenanceInspectionIndex(asOfYear, boiler, options) : collectTubeInspectionRecords(boiler, options);
  const missing = classifyInspectionAging(999, false);
  const missingActions = new Map();
  const rows = getGeneratedTubeLedgerRows(boiler).map(row => {
    const latest = inspectionMap.get(row.positionKey ?? tubePositionKey(row.code));
    const years = latest ? yearsSinceDate(latest.date, asOfYear) : null;
    const aging = latest ? classifyInspectionAging(years ?? 999, true) : missing;
    const detail = {
      ...row,
      hasRecord: Boolean(latest),
      lastDate: latest?.date || '',
      lastType: latest?.type || '',
      lastSource: latest?.source || '',
      yearsSince: years,
      yearsSort: latest ? years : 999,
      priority: aging.priority,
      bucket: aging.bucket,
      threshold: aging.threshold,
      className: aging.className
    };
    if(!latest && !missingActions.has(row.sys)) missingActions.set(row.sys, maintenanceOverdueAction(detail));
    detail.action = latest ? maintenanceOverdueAction(detail) : missingActions.get(row.sys);
    return detail;
  }).sort((a, b) => b.yearsSort - a.yearsSort || maintenanceSystemPriority(a.sys) - maintenanceSystemPriority(b.sys) || a.code.localeCompare(b.code));
  if(cache) cache.derived.set(cacheKey, rows);
  return rows;
}
function getOverdueStats(rows) {
  const stats = { noRecord: 0, over12: 0, over10: 0, over8: 0, over6: 0, total: rows.length };
  for(const row of rows) {
    if(!row.hasRecord) stats.noRecord++;
    const years = row.hasRecord ? (row.yearsSince ?? 0) : 999;
    if(years >= 12) stats.over12++;
    if(years >= 10) stats.over10++;
    if(years >= 8) stats.over8++;
    if(years >= 6) stats.over6++;
  }
  return stats;
}
function filterMaintenanceOverdueRows(rows, threshold, surface = 'all') {
  const surfaceRows = surface === 'all' ? rows : rows.filter(row => row.sys === surface);
  if(threshold === 'never') return surfaceRows.filter(row => !row.hasRecord);
  const limit = Number(threshold) || 6;
  return surfaceRows.filter(row => !row.hasRecord || (row.yearsSince ?? 0) >= limit);
}
function interleaveMaintenanceRowsBySurface(rows, limit = 120) {
  const groups = new Map();
  MAINTENANCE_SYSTEM_PRIORITY.forEach(sys => groups.set(sys, []));
  rows.forEach(row => {
    if(!groups.has(row.sys)) groups.set(row.sys, []);
    groups.get(row.sys).push(row);
  });
  const result = [];
  while(result.length < limit) {
    let added = false;
    for(const sys of groups.keys()) {
      const group = groups.get(sys);
      if(group && group.length) {
        result.push(group.shift());
        added = true;
        if(result.length >= limit) break;
      }
    }
    if(!added) break;
  }
  return result;
}
function renderMaintenanceAgingBuckets(stats) {
  const target = document.getElementById('maintenanceOverdueBuckets');
  if(!target) return;
  const buckets = [
    { label: '未见检查记录', value: stats.noRecord, desc: '台账中没有测厚、射线、硬度、金相、检修或防磨防爆记录', cls: 'critical' },
    { label: '12年以上', value: stats.over12, desc: '最高优先级，建议最近停炉窗口先查', cls: 'critical' },
    { label: '10年以上', value: stats.over10, desc: '高温受热面、焊口和弯头优先复核', cls: 'critical' },
    { label: '8年以上', value: stats.over8, desc: '下次C修应覆盖，补齐检查结论', cls: 'warn' },
    { label: '6年以上', value: stats.over6, desc: '进入6年滚动覆盖清单，避免继续漏检', cls: 'warn' }
  ];
  target.innerHTML = buckets.map(item => `<div class="aging-bucket ${item.cls}"><div class="k">${escapeHTML(item.label)}</div><div class="v">${item.value.toLocaleString()}</div><div class="d">${escapeHTML(item.desc)}</div></div>`).join('');
}
function renderMaintenancePlan() {
  if(deferViewRender('maintenance-plan')) return;
  const body = document.getElementById('maintenanceOutagePlanBody');
  const coverageBody = document.getElementById('maintenanceCoverageBody');
  const overdueBody = document.getElementById('maintenanceOverdueBody');
  if(!body || !coverageBody || !overdueBody) return;
  const startInput = document.getElementById('maintenanceCycleStart');
  const boilerSelect = document.getElementById('maintenanceBoiler');
  const thresholdSelect = document.getElementById('maintenanceOverdueThreshold');
  const surfaceSelect = document.getElementById('maintenanceSurfaceFilter');
  const startYear = Number(startInput?.value) || new Date().getFullYear();
  const boiler = boilerSelect?.value || 'all';
  const threshold = thresholdSelect?.value || '6';
  const surfaceFilter = surfaceSelect?.value || 'all';
  const boilerText = boiler === 'all' ? '1号炉 / 2号炉' : `${boiler}号炉`;
  const surfaceText = surfaceFilter === 'all' ? '全部受热面' : `${surfaceFilter} · ${CODE_SYSTEMS.find(item => item.sys === surfaceFilter)?.label || ''}`;
  const evidence = maintenanceEvidenceOptions();
  // 每次数据修订只保留当前视图的渲染状态。阈值仅影响明细与摘要，受热面另影响热图。
  const state = cachedTubeData('maintenance-render', () => ({}));
  const planKey = JSON.stringify([startYear, boiler]);
  const modelKey = JSON.stringify([startYear, boiler, evidence.localInspectionsOnly, new Date().toDateString()]);
  if(state.modelKey !== modelKey || state.body !== body || state.coverageBody !== coverageBody) {
    const overdueRows = buildMaintenanceOverdueRows(startYear, boiler, evidence);
    const overdueStats = getOverdueStats(overdueRows);
    const plan = state.planKey === planKey ? state.plan : buildMaintenanceOutagePlan(startYear, boiler);
    renderMaintenanceOverview(body, coverageBody, plan, overdueRows, overdueStats);
    Object.assign(state, { modelKey, body, coverageBody, overdueRows, overdueStats, planKey, plan, surface: null });
  }
  const { overdueRows, overdueStats, plan } = state;
  if(state.surface !== surfaceFilter || state.viz !== window.BTWorkloadViz || state.overdueBody !== overdueBody) {
    window.BTWorkloadViz?.renderHeatmap(overdueRows, { boiler, startYear, surface: surfaceFilter, ...evidence });
    Object.assign(state, { surface: surfaceFilter, viz: window.BTWorkloadViz, overdueBody });
  }
  const filteredOverdueRows = filterMaintenanceOverdueRows(overdueRows, threshold, surfaceFilter);
  const visibleOverdueRows = surfaceFilter === 'all' ? interleaveMaintenanceRowsBySurface(filteredOverdueRows, 120) : filteredOverdueRows.slice(0, 120);
  overdueBody.innerHTML = visibleOverdueRows.map(row => `
    <tr>
      <td class="priority-cell ${escapeHTML(row.className)}">${escapeHTML(row.priority)}</td>
      <td style="color:var(--accent)">${escapeHTML(row.code)}</td>
      <td><span class="badge ${escapeHTML(row.badge || 'badge-rh')}">${escapeHTML(row.sys)}</span> ${escapeHTML(row.label)}</td>
      <td style="font-family:inherit;">${escapeHTML(row.location || tubeLocationText(row.code))}</td>
      <td>${row.hasRecord ? `${escapeHTML(row.lastDate)}<br><span style="color:var(--text-dim);font-size:11px;">${escapeHTML(row.lastType)} · ${escapeHTML(row.lastSource)}</span>` : '<span class="badge badge-eco">未见记录</span>'}</td>
      <td>${row.hasRecord ? `${row.yearsSince.toFixed(1)}年` : '未见记录'}</td>
      <td><span class="badge ${row.threshold >= 10 || !row.hasRecord ? 'badge-eco' : row.threshold >= 8 ? 'badge-sh' : 'badge-rh'}">${escapeHTML(row.bucket)}</span></td>
      <td style="font-family:inherit; white-space:normal; min-width:280px;">${escapeHTML(row.action)}</td>
    </tr>`).join('') || '<tr><td colspan="8" style="text-align:center; padding:20px;">当前筛选条件下暂无超期未检查炉管。</td></tr>';
  renderMaintenanceSummary(boilerText, startYear, overdueStats, surfaceText, threshold, filteredOverdueRows.length, visibleOverdueRows.length, plan);
}
function renderMaintenanceOverview(body, coverageBody, plan, overdueRows, overdueStats) {
  for(const years of [12, 10, 8, 6]) {
    const el = document.getElementById(`maintenance-overdue-${years}`);
    if(el) el.textContent = overdueStats[`over${years}`].toLocaleString();
  }
  renderMaintenanceAgingBuckets(overdueStats);
  body.innerHTML = plan.map(outage => `
    <tr>
      <td>第${outage.outageNo}次停炉（第${outage.cycleYear}年）</td>
      <td>${escapeHTML(outage.type)} · ${outage.durationDays}天</td>
      <td>${outage.workloadShare}%</td>
      <td>${outage.year}</td>
      <td style="font-family:inherit; white-space:normal;">${outage.surfaces.map(surface => `<span class="badge badge-sh" style="margin:2px;">${escapeHTML(surface.sys)} · ${escapeHTML(surface.label)} · ${surface.ledgerCount}管</span>`).join('')}</td>
      <td style="font-family:inherit; white-space:normal;">${outage.items.map(item => `<span class="badge badge-ww" style="margin:2px;">${escapeHTML(item)}</span>`).join('')}</td>
      <td style="font-family:inherit; white-space:normal; min-width:320px;">${escapeHTML(outage.focus)}</td>
    </tr>`).join('');
  const assignedSurfaces = plan.flatMap(outage => outage.surfaces.map(surface => ({ ...surface, plannedYear: outage.year })));
  const overdueBySys = overdueRows.reduce((map, row) => {
    if(!map[row.sys]) map[row.sys] = { noRecord: 0, over12: 0, over10: 0, over8: 0, over6: 0 };
    if(!row.hasRecord) map[row.sys].noRecord += 1;
    if(!row.hasRecord || (row.yearsSince ?? 0) >= 12) map[row.sys].over12 += 1;
    if(!row.hasRecord || (row.yearsSince ?? 0) >= 10) map[row.sys].over10 += 1;
    if(!row.hasRecord || (row.yearsSince ?? 0) >= 8) map[row.sys].over8 += 1;
    if(!row.hasRecord || (row.yearsSince ?? 0) >= 6) map[row.sys].over6 += 1;
    return map;
  }, {});
  coverageBody.innerHTML = assignedSurfaces.map(surface => {
    const outageNo = surface.outageNo;
    const aging = overdueBySys[surface.sys] || { noRecord: 0, over12: 0, over10: 0, over8: 0, over6: 0 };
    return `
      <tr>
        <td style="font-family:inherit;"><span class="badge badge-rh">${escapeHTML(surface.sys)}</span> ${escapeHTML(surface.label)} · ${surface.ledgerCount || 0}管</td>
        ${MAINTENANCE_INSPECTION_ITEMS.map(() => '<td><span class="badge badge-ww">已覆盖</span></td>').join('')}
        <td>第${outageNo}次停炉 · ${surface.plannedYear || '-'} · 台账${surface.ledgerCount || 0}管 · 未见记录${aging.noRecord} · 12年以上${aging.over12} · 8年以上${aging.over8}</td>
      </tr>`;
  }).join('');
}
function renderMaintenanceSummary(boilerText, startYear, overdueStats, surfaceText, threshold, hitCount, visibleCount, plan) {
  const summary = document.getElementById('maintenancePlanSummary');
  const latest = plan.find(item => item.latestMaintenance)?.latestMaintenance;
  const latestText = latest ? `${latest.date || '-'} ${latest.type || ''} ${latest.desc || ''}` : '暂无最近一次检修记录';
  const thresholdText = threshold === 'never' ? '未见检查记录' : `${threshold}年以上`;
  if(summary) summary.innerHTML = `<div>ℹ</div><div>${escapeHTML(boilerText)}截至 ${startYear} 年，全量台账 ${overdueStats.total.toLocaleString()} 根中，未见检查记录 ${overdueStats.noRecord.toLocaleString()} 根，12年以上/未见记录 ${overdueStats.over12.toLocaleString()} 根，10年以上/未见记录 ${overdueStats.over10.toLocaleString()} 根，8年以上/未见记录 ${overdueStats.over8.toLocaleString()} 根，6年以上/未见记录 ${overdueStats.over6.toLocaleString()} 根。当前筛选：${escapeHTML(surfaceText)} · ${escapeHTML(thresholdText)}，命中 ${hitCount.toLocaleString()} 根；全部受热面视图会按系统均衡展示前 ${visibleCount} 根，避免只显示某一个受热面。下方A/C/C安排仍按 ${MAINTENANCE_CYCLE_YEARS} 年滚动覆盖：A修50天承担50%工作量，两次C修各30天、各承担25%；机组检修基线：2号机 2021-11 A修→2023/2025 C修、下次 2027年4月 A修，1号机 2022-10 A修→2024-04/2026-04 C修、下次 2028年4月 A修（单炉视图按机组基线排程）；最近一次检修上下文：${escapeHTML(latestText)}。</div>`;
}
function exportMaintenanceOverdueCSV() {
  const startYear = Number(document.getElementById('maintenanceCycleStart')?.value) || new Date().getFullYear();
  const boiler = document.getElementById('maintenanceBoiler')?.value || 'all';
  const threshold = document.getElementById('maintenanceOverdueThreshold')?.value || '6';
  const surface = document.getElementById('maintenanceSurfaceFilter')?.value || 'all';
  const boilerText = boiler === 'all' ? '1号炉-2号炉' : `${boiler}号炉`;
  const surfaceText = surface === 'all' ? '全部受热面' : surface;
  const thresholdText = threshold === 'never' ? '未见检查记录' : `${threshold}年以上`;
  const rows = filterMaintenanceOverdueRows(buildMaintenanceOverdueRows(startYear, boiler, maintenanceEvidenceOptions()), threshold, surface);
  const header = ['炉号','管段编码','受热面代码','受热面','位置','规格','材质','上次检查日期','上次检查类型','记录来源','距今年限','分层','优先级','建议动作'];
  const dataRows = rows.map(row => [
    row.boiler || getCodeBoiler(row.code),
    row.code,
    row.sys,
    row.label,
    row.location || tubeLocationText(row.code),
    row.spec || '',
    row.material || '',
    row.lastDate || '未见记录',
    row.lastType || '',
    row.lastSource || '',
    row.hasRecord ? row.yearsSince.toFixed(1) : '未见记录',
    row.bucket,
    row.priority,
    row.action
  ]);
  const csv = '\uFEFF' + [header, ...dataRows].map(row => row.map(maintenanceCSVCell).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `漏检超期炉管清单_${boilerText}_${surfaceText}_${thresholdText}_${startYear}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}
function maintenanceCSVCell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function exportMaintenancePlanCSV() {
  const startYear = Number(document.getElementById('maintenanceCycleStart')?.value) || new Date().getFullYear();
  const boiler = document.getElementById('maintenanceBoiler')?.value || 'all';
  const boilerText = boiler === 'all' ? '1号炉/2号炉' : `${boiler}号炉`;
  const boilerIds = boiler === 'all' ? ['1', '2'] : [boiler];
  /* 按炉分别取计划：buildMaintenanceOutagePlan 对单炉视图锁定机组基线（2号机 2027-04 A修起、1号机 2028-04 A修起），
     全厂导出时两炉错开两年，不再共用同一条 A/C/C 时间轴 */
  const rows = boilerIds.flatMap(boilerId => {
    const planStartYear = MAINTENANCE_UNIT_BASELINES[boilerId]?.cycleStartYear || startYear;
    return buildMaintenanceOutagePlan(startYear, boilerId).flatMap(outage => outage.surfaces.flatMap(surface => outage.items.flatMap(item => {
      const planCode = `${boilerId}-${surface.sys}-PL-000-0000-${outage.type === 'A修' ? 'A01' : `C0${outage.outageNo}`}`;
      const desc = `计划项：${item}；受热面：${surface.sys} ${surface.label}；台账工作量：${surface.ledgerCount || 0}管；周期起始年：${planStartYear}；${outage.type} 第${outage.outageNo}次停炉（第${outage.cycleYear}年），计划年份：${outage.year}，工期：${outage.durationDays}天，工作量：${outage.workloadShare}%；历史风险分：${surface.historyScore || 0}；重点补充/扩大检查范围：${surface.antiWearExpansion || ''}；现场结果：；责任人：；完成日期：；备注：`;
      return [
        '事件',
        boilerId,
        '',
        planCode,
        surface.spec || '',
        surface.material || '',
        '',
        '',
        '检修维护',
        '',
        desc
      ];
    })));
  });
  const csv = '\uFEFF' + [EVENT_CSV_COLUMNS, ...rows].map(row => row.map(maintenanceCSVCell).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `检修模块_A-C-C计划清单_${boilerText}_${startYear}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}
function generateCSV(boilerId) {
  const logBox = document.getElementById('invLogBox');
  const progBar = document.getElementById('invProgBar');
  const progFill = document.getElementById('invProgFill');
  const previewBox = document.getElementById('invPreview');
  logBox.style.display = 'block'; progBar.style.display = 'block'; logBox.innerHTML = ''; progFill.style.width = '0%';
  const boilers = boilerId === 0 ? [1, 2] : [boilerId];
  let csvContent = '\uFEFF' + '炉号,机组,系统代码,部件代码,位置描述,流水号,完整管码,部件名称,规格,材质' + '\n';
  let previewLines = [];
  const tasks = [];
  boilers.forEach(b => matrix.forEach(m => matrixExpandCodes(m, String(b)).forEach(entry => tasks.push({ b, m, entry }))));
  const rowCount = tasks.length;
  invLog(`[INIT] 启动生成引擎... 目标: ${boilers.join(', ')}，预计 ${rowCount.toLocaleString()} 条`);
  let cursor = 0;
  function processChunk() {
    const startTime = performance.now();
    while(performance.now() - startTime < 50 && cursor < rowCount) {
      const { b, m, entry } = tasks[cursor];
      csvContent += `${b},${b}G,${m.sys},${m.comp},${entry.loc},001,${entry.code},${m.name},${m.spec},${m.mat}
`;
      if(cursor < 10) previewLines.push(`<span>${entry.code}</span> | ${m.name}`);
      cursor += 1;
    }
    progFill.style.width = `${(cursor / rowCount) * 100}%`;
    if(cursor < rowCount) { requestAnimationFrame(processChunk); return; }
    progFill.style.width = '100%';
    invLog(`[DONE] 总计 ${rowCount.toLocaleString()} 条。正在打包...`);
    previewBox.innerHTML = previewLines.join('<br>') + '<br><span>... (共 ' + rowCount.toLocaleString() + ' 条)</span>';
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `锅炉管段台账_${boilerId===0?'全厂':boilerId+'号炉'}_${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  requestAnimationFrame(processChunk);
}
function invLog(msg) { const logBox = document.getElementById('invLogBox'); logBox.innerHTML += `<div>[${new Date().toLocaleTimeString('zh-CN', {hour12:false})}] ${msg}</div>`; logBox.scrollTop = logBox.scrollHeight; }

function normalizeLLMBaseUrl(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}
/* ---------------- 模型配置：localStorage 是唯一真相，DOM 只是编辑缓冲 ----------------
   以前 getLLMConfig 直接读表单 DOM，导致「表单没回填/还没渲染」时把已保存配置判成未配置，
   而且逻辑无法单测。现在读写分离：
   - readLLMConfigFromStorage / getLLMConfig：读已保存配置（任何非面板逻辑都用它）
   - getLLMFormConfig：面板内的操作（识别模型、测试连接）用，允许使用尚未保存的输入
   - saveLLMConfig：表单 → 存储
------------------------------------------------------------------------- */
function readLLMConfigFromStorage() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LLM_CONFIG_KEY) || '{}') || {}; } catch(err) { saved = {}; }
  const preset = LLM_PROVIDER_PRESETS[saved.provider] || LLM_PROVIDER_PRESETS.custom || { baseUrl: '' };
  return {
    provider: saved.provider || 'custom',
    baseUrl: normalizeLLMBaseUrl(saved.baseUrl || preset.baseUrl || ''),
    apiKey: saved.apiKey || '',
    model: String(saved.model || '').trim(),
    temperature: Number(saved.temperature ?? 0.2),
    models: Array.isArray(saved.models) ? saved.models.slice(0, 200) : []
  };
}
function getLLMConfig() {
  const config = readLLMConfigFromStorage();
  return {
    provider: config.provider,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    temperature: config.temperature
  };
}
function getLLMFormConfig() {
  const saved = readLLMConfigFromStorage();
  const readField = (id, fallback) => {
    const el = document.getElementById(id);
    const value = el && typeof el.value === 'string' ? el.value.trim() : '';
    return value === '' ? fallback : value;
  };
  // API Key 以表单为准：空值表示明确清空本地 Key（改用服务端代理），不能回退到已保存值。
  const keyInput = document.getElementById('llm-api-key');
  return {
    provider: readField('llm-provider', saved.provider),
    baseUrl: normalizeLLMBaseUrl(readField('llm-base-url', saved.baseUrl)),
    apiKey: keyInput && typeof keyInput.value === 'string' ? keyInput.value.trim() : saved.apiKey,
    model: readField('llm-model', saved.model),
    temperature: Number(readField('llm-temperature', saved.temperature))
  };
}
function saveLLMConfig() {
  const config = getLLMFormConfig();
  const saved = readLLMConfigFromStorage();
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify({ ...config, models: saved.models }));
  setLLMStatus('配置已保存到本浏览器（模型：' + (config.model || '未选择') + '）。', 'ok');
  syncLLMConfigStatus();
}
function loadLLMConfigToForm() {
  const config = readLLMConfigFromStorage();
  const ids = { provider:'llm-provider', baseUrl:'llm-base-url', apiKey:'llm-api-key', temperature:'llm-temperature' };
  Object.entries(ids).forEach(([key, id]) => { const el = document.getElementById(id); if(el) el.value = config[key]; });
  renderLLMModelOptions(config.models.length ? config.models : (config.model ? [config.model] : []), config.model);
  syncLLMConfigStatus();
}
function syncLLMConfigStatus() {
  const config = readLLMConfigFromStorage();
  if(llmServerStatus?.serverKey && !config.apiKey) {
    const serverModel = String(llmServerStatus.model || '').trim();
    setLLMStatus('已就绪：模型调用走服务端代理' + (serverModel ? '（模型：' + serverModel + '）' : '') + '，密钥不会下发到浏览器。', 'ok');
    return;
  }
  if(llmServerStatus?.serverKey && config.apiKey) {
    setLLMStatus('检测到本地 API Key：当前走浏览器直连。若服务商不支持跨域，请清空 API Key 并保存，改用服务端代理。', 'warn');
    return;
  }
  if(config.baseUrl && config.apiKey && config.model) {
    setLLMStatus('已载入配置：' + config.model + '（' + config.baseUrl + '）', 'ok');
    return;
  }
  const missing = [];
  if(!config.baseUrl) missing.push('Base URL');
  if(!config.apiKey) missing.push('API Key');
  if(!config.model) missing.push('模型');
  setLLMStatus(missing.length ? '未完成配置：还缺 ' + missing.join('、') + '；当前可用规则分析' : '未配置模型', 'info');
}
// 服务端模型接口状态（/api/llm/status）：{ serverKey, baseUrl, model }，绝不包含密钥本身。
let llmServerStatus = null;
function usingServerLLM(config = getLLMFormConfig()) {
  return Boolean(llmServerStatus?.serverKey) && !config.apiKey;
}
async function refreshLLMServerStatus() {
  if(!cloudStorageEnabled()) return;
  try {
    const response = await fetch('/api/llm/status');
    if(!response.ok) return;
    llmServerStatus = await response.json();
  } catch {
    llmServerStatus = null;
    window.__llmServerKey = false;
    return;
  }
  // 助手模块（独立 IIFE）通过该标志感知服务端密钥模式
  window.__llmServerKey = Boolean(llmServerStatus?.serverKey);
  applyLLMServerDefaults();
  updateLLMServerHint();
  syncLLMConfigStatus();
}
/* 服务端已配置默认地址/模型时先回填表单：某些网关不支持 /models，
   用户无需点“识别可用模型”就能直接测试连接。本地已保存的值优先。 */
function applyLLMServerDefaults() {
  if(!llmServerStatus?.serverKey) return;
  const saved = readLLMConfigFromStorage();
  const baseInput = document.getElementById('llm-base-url');
  if(baseInput && !baseInput.value.trim() && !saved.baseUrl && llmServerStatus.baseUrl) {
    baseInput.value = llmServerStatus.baseUrl;
  }
  const serverModel = String(llmServerStatus.model || '').trim();
  if(!serverModel || saved.model) return;
  const modelInput = document.getElementById('llm-model');
  if(!modelInput || modelInput.value.trim()) return;
  modelInput.value = serverModel;
  const datalist = document.getElementById('llm-model-options');
  if(datalist && ![...datalist.options].some(option => option.value === serverModel)) {
    const option = document.createElement('option');
    option.value = serverModel;
    datalist.appendChild(option);
  }
}
function updateLLMServerHint() {
  if(!llmServerStatus?.serverKey) return;
  const keyInput = document.getElementById('llm-api-key');
  if(!keyInput) return;
  if(!keyInput.value) keyInput.placeholder = '留空即使用服务端密钥（推荐）';
  const note = keyInput.closest('.form-group')?.querySelector('.llm-note');
  if(!note) return;
  note.textContent = keyInput.value
    ? '服务端已配置模型密钥，但当前填写了本地 Key：将走浏览器直连。若直连失败（例如网关不支持跨域），请清空此输入框并保存，改用服务端代理。'
    : '服务端已配置模型密钥：API Key 留空即走服务端代理，密钥不会出现在浏览器；也可填写自己的 Key 直连服务商。';
}
function applyLLMProviderPreset() {
  const provider = document.getElementById('llm-provider').value;
  const preset = LLM_PROVIDER_PRESETS[provider];
  if(!preset || provider === 'custom') return;
  document.getElementById('llm-base-url').value = preset.baseUrl;
  // 预设自带的模型先填入输入框：识别接口不可用时也能直接使用，识别成功后可在建议列表里切换。
  renderLLMModelOptions(preset.model ? [preset.model] : [], preset.model || '');
  setLLMStatus(`已套用 ${provider} 预设，请填写或确认 API Key 后识别可用模型，也可直接使用或手动填写模型 ID。`, 'info');
}
function buildLLMContext() {
  const localCodes = [...new Set(userDB.events.map(e => e.code))].slice(0, 8);
  const recentEvents = userDB.events.slice(-8).map(e => `${e.date} ${e.code} ${e.type}: ${e.desc}`).join('\n') || '暂无本地录入事件';
  const lifecycle = Object.entries(systemLifecycleData()).slice(0, 4).map(([code, d]) => `${code}: ${d.name}, ${d.spec}, 投运/记录 ${d.install}, 风险 ${d.risk}`).join('\n');
  const ledgerStats = tubeLedgerMatrixStats();
  const parts = [
    '系统：锅炉炉管全生命周期管理系统，覆盖 1#/2# 机组炉管台账、寿命跟踪、预警与检修记录。',
    `总览：单炉管管理单元 ${ledgerStats.total}；水冷壁 ${ledgerStats.slb}；过热器系统 ${ledgerStats.sh}；再热+省煤器 ${ledgerStats.rhEco}。`,
    `当前实际预警：\n${formatDashboardWarningsForPrompt()}`,
    `本地录入：事件 ${userDB.events.length} 条，更换 ${userDB.replacements.length} 条；涉及管码：${localCodes.join(', ') || '暂无'}`,
    `寿命样例：\n${lifecycle}`,
    `最近本地事件：\n${recentEvents}`
  ];
  if(Array.isArray(lastLLMVisualInsights) && lastLLMVisualInsights.length) {
    parts.push(`总览可视化分析结论（本地规则计算，可作为解读依据）：\n${lastLLMVisualInsights.map(i => `- ${i}`).join('\n')}`);
  }
  return parts.join('\n\n');
}
function buildLLMMessages(promptText) {
  return [
    { role: 'system', content: '你是电站锅炉受热面炉管寿命管理专家。请基于给定台账、预警、测厚、蠕变和检修上下文，输出结构化、可执行的深度分析。不要编造未给出的现场数据；不确定处请标注需要复核。优先返回严格JSON，不要包裹Markdown代码块。JSON字段：summary(数组), risks(数组，每项含code,level,reason,action), mechanisms(数组), maintenance(数组), uncertainty(数组)。' },
    { role: 'user', content: `${buildLLMContext()}\n\n分析任务：${promptText}\n\n请按以下JSON结构返回，便于系统渲染：{"summary":["关键结论"],"risks":[{"code":"管码或部件","level":"高/中/低","reason":"主要原因","action":"建议动作"}],"mechanisms":["失效机理判断"],"maintenance":["检修建议"],"uncertainty":["依据与不确定性"]}` }
  ];
}
function extractLLMResponseText(data) {
  return data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text || data?.output_text || '';
}
function extractLLMModels(data) {
  const rawModels = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return [...new Set(rawModels.map(item => typeof item === 'string' ? item : item?.id || item?.name).filter(Boolean))].sort();
}
/* 模型输入框是可编辑的 combobox：datalist 只提供识别结果的建议，用户始终可以手动填写模型 ID。
   这样在服务商不提供 /models、接口跨域失败或返回结构不兼容时，不会因为“识别不出模型”而无法调用。 */
function renderLLMModelOptions(models, selected = '') {
  const input = document.getElementById('llm-model');
  const datalist = document.getElementById('llm-model-options');
  const list = [...new Set(models || [])].filter(Boolean);
  if(datalist) {
    datalist.innerHTML = list.map(id => `<option value="${escapeHTML(id)}"></option>`).join('');
  }
  if(!input) return;
  if(selected) input.value = selected;
  else if(!input.value && list.length === 1) input.value = list[0];
}
function formatLLMError(err, action = '调用') {
  const message = err?.message || String(err);
  if(/Failed to fetch|NetworkError|Load failed/i.test(message)) {
    return `${action}失败：浏览器无法连接模型接口。常见原因是服务商接口不允许本地 HTML 页面跨域访问(CORS)、API Base URL 填写错误、网络代理不可达，或安全软件拦截。\n\n处理建议：\n1. 确认 Base URL 形如 https://xxx/v1，页面会自动请求 /models 和 /chat/completions。\n2. 若同一地址和 Key 在服务端工具可用、但浏览器失败，基本就是跨域限制，需要本地代理或后端转发。\n3. 也可以换一个明确支持 OpenAI Compatible 且允许浏览器跨域的网关地址。\n\n原始错误：${message}`;
  }
  return `${action}失败：${message}`;
}
function setLLMStatus(message, type = 'info') {
  const el = document.getElementById('llm-status');
  if(!el) return;
  el.textContent = message;
  el.style.color = type === 'ok' ? 'var(--ok)' : type === 'error' ? 'var(--danger)' : type === 'warn' ? 'var(--warn)' : 'var(--text-dim)';
}
function setLLMViewMode(mode) {
  const report = document.getElementById('llm-report-view');
  const raw = document.getElementById('llm-raw-view');
  const reportTab = document.getElementById('llm-report-tab');
  const rawTab = document.getElementById('llm-raw-tab');
  if(report) report.style.display = mode === 'raw' ? 'none' : 'block';
  if(raw) raw.style.display = mode === 'raw' ? 'block' : 'none';
  if(reportTab) reportTab.classList.toggle('active', mode !== 'raw');
  if(rawTab) rawTab.classList.toggle('active', mode === 'raw');
}
function normalizeReportArray(value) {
  if(Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : JSON.stringify(item));
  if(typeof value === 'string' && value.trim()) return value.split(/\n+/).map(v => v.replace(/^[-*\d.、\s]+/, '').trim()).filter(Boolean);
  return [];
}
function parseLLMReport(text) {
  const raw = String(text || '').trim();
  const jsonText = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
  try {
    const parsed = JSON.parse(jsonText);
    return {
      summary: normalizeReportArray(parsed.summary || parsed.keyFindings || parsed.conclusion),
      risks: Array.isArray(parsed.risks) ? parsed.risks : [],
      mechanisms: normalizeReportArray(parsed.mechanisms),
      maintenance: normalizeReportArray(parsed.maintenance || parsed.actions || parsed.recommendations),
      uncertainty: normalizeReportArray(parsed.uncertainty || parsed.evidence),
      raw
    };
  } catch (err) {
    const lines = raw.split(/\n+/).map(line => line.replace(/^#+\s*/, '').replace(/^[-*\d.、\s]+/, '').trim()).filter(Boolean);
    return {
      summary: lines.slice(0, 4),
      risks: [],
      mechanisms: [],
      maintenance: [],
      uncertainty: ['模型未返回结构化JSON，已保留原文供核对。'],
      raw
    };
  }
}
function renderList(items) {
  const list = normalizeReportArray(items);
  if(list.length === 0) return '<div class="v">暂无明确条目</div>';
  return `<ul>${list.map(item => `<li>${escapeHTML(item)}</li>`).join('')}</ul>`;
}
function renderLLMReport(text) {
  const report = parseLLMReport(text);
  const target = document.getElementById('llm-report-view');
  if(!target) return;
  const riskRows = report.risks.length ? report.risks.map(item => `
    <tr>
      <td>${escapeHTML(item.code || item.target || item.name || '未指明')}</td>
      <td>${escapeHTML(item.level || item.risk || '待判定')}</td>
      <td>${escapeHTML(item.reason || item.cause || '')}</td>
      <td>${escapeHTML(item.action || item.recommendation || '')}</td>
    </tr>`).join('') : '<tr><td colspan="4">模型未提供结构化风险排序，请查看关键结论或原文。</td></tr>';
  target.innerHTML = `
    <div class="llm-report-grid">
      <div class="llm-report-card"><div class="k">关键结论</div><div class="v">${renderList(report.summary)}</div></div>
      <div class="llm-report-card"><div class="k">检修建议</div><div class="v">${renderList(report.maintenance)}</div></div>
    </div>
    <div class="llm-report-section">
      <h4>风险排序</h4>
      <div class="table-wrap"><table class="llm-report-table"><thead><tr><th>对象</th><th>风险等级</th><th>主要原因</th><th>建议动作</th></tr></thead><tbody>${riskRows}</tbody></table></div>
    </div>
    <div class="llm-report-section"><h4>失效机理</h4>${renderList(report.mechanisms)}</div>
    <div class="llm-report-section"><h4>依据与不确定性</h4>${renderList(report.uncertainty)}</div>
  `;
}
/* ---------------- 模型输出数值审计（只提示，不改写报告） ---------------- */
function auditLLMText(reportText, evidenceText) {
  const unknown = reason => ({ ok: false, status: 'unknown', skipped: true, count: 0, examples: [], reason });
  try {
    const mod = window.BTAssistantAnalysis;
    if(!mod || typeof mod.auditNumericClaims !== 'function') return unknown('audit_unavailable');
    const audit = mod.auditNumericClaims(reportText, evidenceText);
    return audit && typeof audit === 'object' ? audit : unknown('invalid_audit_result');
  } catch(err) { return unknown('audit_error'); }
}
function auditLLMNotice(audit) {
  if(!audit || audit.status === 'unknown' || audit.skipped && audit.status !== 'not_applicable') return '数值校验未完成：本地证据不足或审计模块不可用，不能认定报告数值有依据。' + (audit?.count ? ` 有 ${audit.count} 处数值未匹配，请人工核对。` : '');
  if(audit.status === 'not_applicable') return '本次报告没有可检验的数值主张，未进行数值校验。';
  if(audit.ok) return '数值一致性检查：未发现数值或单位不匹配；这不证明数值所属对象、时间归属或诊断结论正确。';
  return '数值校验：发现 ' + audit.count + ' 处数值在本地证据中找不到（' + audit.examples.join('、') + '），引用前请核对。';
}
function prependLLMNotice(text, tone) {
  const host = document.getElementById('llm-report-view');
  if(!host || !text) return;
  const box = document.createElement('div');
  box.className = 'llm-audit-note';
  const ok = tone !== 'warn';
  box.style.cssText = 'margin:0 0 10px;padding:7px 10px;border-radius:6px;font-size:12px;line-height:1.6;' +
    'border-left:3px solid ' + (ok ? 'var(--ok)' : 'var(--warn)') + ';' +
    'background:color-mix(in srgb, ' + (ok ? 'var(--ok)' : 'var(--warn)') + ' 10%, transparent);' +
    'color:var(--text-mid);';
  box.textContent = text;
  host.insertBefore(box, host.firstChild);
}
function renderLLMResult(text) {
  const value = text || '模型没有返回可显示内容。';
  const el = document.getElementById('llm-result');
  const raw = document.getElementById('llm-raw-view');
  if(el) el.textContent = value;
  if(raw) raw.textContent = value;
  renderLLMReport(value);
  setLLMViewMode('report');
  if(window.BTReportPro && typeof window.BTReportPro.onReportReplaced === 'function') window.BTReportPro.onReportReplaced(false);
}
function exportLLMReportPDF() {
  const report = document.getElementById('llm-report-view');
  const prompt = document.getElementById('llm-prompt')?.value || '';
  const raw = document.getElementById('llm-result')?.textContent || '';
  if(window.BTReportPro && typeof window.BTReportPro.guardExport === 'function') {
    if(!window.BTReportPro.guardExport('PDF')) return;
  } else if(!report || !raw || raw.includes('模型返回的深度分析会整理成报告显示在这里')) {
    showToast('请先生成结构化报告，再导出 PDF。', 'warn');
    return;
  }
  if(!report) {
    showToast('未找到报告容器，请刷新页面重试。', 'error');
    return;
  }
  const printWindow = window.open('', '_blank');
  if(!printWindow) {
    showToast('浏览器阻止了打印窗口，请允许弹窗后重试。', 'error');
    return;
  }
  const exportedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  printWindow.document.write(`
    <!DOCTYPE html>
    <html lang="zh-CN">
    <head>
      <meta charset="UTF-8">
      <title>AI结构化分析报告</title>
      <style>
        @page { size: A4; margin: 16mm; }
        body { margin: 0; background: #fff; color: #1f2937; font-family: "Microsoft YaHei", "Segoe UI", Arial, sans-serif; font-size: 12px; line-height: 1.65; }
        .printable-report { max-width: 190mm; margin: 0 auto; }
        .report-header { border-bottom: 2px solid #0f766e; padding-bottom: 12px; margin-bottom: 18px; }
        h1 { margin: 0 0 8px; font-size: 24px; color: #0f766e; letter-spacing: 1px; }
        .meta { color: #64748b; font-size: 11px; display: grid; gap: 3px; }
        .prompt { margin: 14px 0 18px; padding: 10px 12px; border-left: 3px solid #0f766e; background: #f8fafc; color: #334155; }
        .llm-report-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 14px; }
        .llm-report-card, .llm-report-section { border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px; margin-bottom: 12px; background: #fff; break-inside: avoid; }
        .llm-report-card .k { color: #0f766e; font-size: 12px; font-weight: 700; margin-bottom: 6px; }
        .llm-report-card .v, .llm-report-section, li { color: #1f2937; }
        .llm-report-section h4 { margin: 0 0 8px; color: #0f766e; font-size: 14px; }
        ul { margin: 0; padding-left: 18px; }
        table { width: 100%; border-collapse: collapse; table-layout: fixed; }
        th, td { border: 1px solid #cbd5e1; padding: 7px; text-align: left; vertical-align: top; word-break: break-word; }
        th { background: #ecfdf5; color: #0f766e; font-weight: 700; }
        .table-wrap { overflow: visible; }
        ${window.BTDocx ? window.BTDocx.printVarsCss() : ':root{--accent:#0f766e;--text-dim:#475569;--text-faint:#64748b;--text-ghost:#94a3b8;--text-hi:#0f172a;--line:#94a3b8;--line-subtle:#cbd5e1;--danger:#dc2626;--warn:#d97706;--ok:#16a34a;--surface-sunken:#f1f5f9;}'}
        .llm-report-viz { break-inside: auto; }
        .llm-viz-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin: 8px 0 10px; }
        .llm-viz-metric { border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 10px; }
        .llm-viz-metric .k { color: #64748b; font-size: 10px; }
        .llm-viz-metric .v { color: #0f172a; font-weight: 700; font-size: 13px; }
        figure.llm-viz-chart { margin: 8px 0 12px; break-inside: avoid; }
        figure.llm-viz-chart svg { width: 100%; height: auto; }
        ul.llm-viz-insights { margin: 8px 0 0; padding-left: 18px; color: #334155; }
        @media print { .print-hint { display: none; } }
      </style>
    </head>
    <body>
      <main class="printable-report">
        <section class="report-header">
          <h1>AI结构化分析报告</h1>
          <div class="meta">
            <div>系统：锅炉炉管全生命周期管理系统</div>
            <div>导出时间：${escapeHTML(exportedAt)}</div>
          </div>
        </section>
        <section class="prompt"><strong>分析问题：</strong>${escapeHTML(prompt)}</section>
        ${report.innerHTML}
        <p class="print-hint" style="color:#64748b;margin-top:18px;">请在打印窗口中选择“保存为 PDF”。</p>
      </main>
    </body>
    </html>
  `);
  printWindow.document.close();
  printWindow.focus();
  setTimeout(() => printWindow.print(), 250);
}
function clearLLMResult() {
  renderLLMResult('模型返回的深度分析会整理成报告显示在这里。');
  if(window.BTReportPro && typeof window.BTReportPro.onReportReplaced === 'function') window.BTReportPro.onReportReplaced(true);
  setLLMStatus('结果已清空。', 'info');
}

/* 首次点击才下载助手界面；加载失败保留入口，允许重试。 */
async function openAssistantOnDemand() {
  const launcher = document.getElementById('assistant-lazy-launcher');
  if(launcher?.disabled) return;
  if(launcher) { launcher.disabled = true; launcher.textContent = 'AI 助手加载中…'; }
  try {
    if(!window.BTAssistant?.open) await window.BTLazy.ensure('assistant');
    window.BTAssistant.open();
    if(launcher) launcher.hidden = true;
  } catch(err) {
    if(launcher) { launcher.disabled = false; launcher.textContent = 'AI 数据助手'; }
    showToast('助手加载失败，请重试：' + err.message, 'warn');
  }
}

/* 总览深度分析面板：本地可视化分析（复用助手分析引擎，图表作为大模型解读的数据依据） */
let lastLLMVisualInsights = [];
let pendingLLMVizRerun = false;
function runLLMVisualAnalysis(forceLoad = false) {
  if(deferViewRender('dashboard')) return;
  const view = document.getElementById('llm-viz-view');
  const module = window.BTAssistantAnalysis;
  if(!view) return;
  if(!module || typeof module.runAnalysis !== 'function') {
    if(!window.BTLazy) {
      view.innerHTML = '<div class="llm-note">可视化分析组件未加载，请刷新页面。</div>';
      return;
    }
    // 初始化不加载助手；点击刷新或打开助手后，再在模块就绪时运行分析。
    if(!pendingLLMVizRerun) {
      if(!window.BTLazy.isReady('assistant')) {
        pendingLLMVizRerun = true;
        view.innerHTML = '<div class="llm-note">点击“刷新”加载可视化分析，或打开 AI 助手后自动显示。</div>';
        window.BTLazy.onReady('assistant', () => { pendingLLMVizRerun = false; runLLMVisualAnalysis(); });
      } else {
        // 模块组已加载但分析模块缺失（发布包不完整），明确提示而不是一直显示“加载中”
        view.innerHTML = '<div class="llm-note">可视化分析组件未加载，请刷新页面。</div>';
      }
    }
    if(forceLoad) {
      view.innerHTML = '<div class="llm-note">可视化分析组件加载中…</div>';
      window.BTLazy.ensure('assistant').catch((err) => {
        pendingLLMVizRerun = false;
        view.innerHTML = '<div class="llm-note">可视化分析组件加载失败，请检查网络后刷新页面。</div>';
        console.warn('[可视化分析] 模块加载失败：', err);
      });
    }
    return;
  }
  const query = document.getElementById('llm-viz-type')?.value || '壁厚趋势';
  const spec = module.parseAnalysis(query, {});
  if(spec && dashboardUnit !== 'all') spec.filters = { ...spec.filters, unit: dashboardUnit };
  const snapshot = typeof collectAssistantSnapshot === 'function' ? collectAssistantSnapshot() : { events: userDB.events || [], replacements: userDB.replacements || [] };
  const result = spec ? module.runAnalysis(spec, snapshot) : null;
  if(!result || !result.ok) {
    view.innerHTML = '<div class="llm-note">当前数据不足以生成「' + escapeHTML(query) + '」，请先在「数据录入」导入测厚/事件数据。</div>';
    lastLLMVisualInsights = [];
    return;
  }
  lastLLMVisualInsights = result.insights || [];
  let chartSvg = '';
  try { chartSvg = module.chartSvg(result.chart, { emptyText: '暂无可绘制的数据' }); } catch (err) { chartSvg = ''; }
  let chartDataHtml = '';
  try { chartDataHtml = typeof module.chartTableMarkup === 'function' ? module.chartTableMarkup(result.chart) : ''; } catch (err) { chartDataHtml = ''; }
  const metricsHtml = (result.metrics || []).map(m =>
    `<div class="llm-viz-metric"><span class="k">${escapeHTML(m.label)}</span><span class="v">${escapeHTML(String(m.value))}</span></div>`).join('');
  const insightsHtml = (result.insights || []).map(i => `<li>${escapeHTML(i)}</li>`).join('');
  view.innerHTML = `
    <div class="llm-viz-title">${escapeHTML(getDashboardUnitLabel())} · ${escapeHTML(result.title || query)} · 样本 ${result.sampleSize ?? 0} 条</div>
    ${metricsHtml ? `<div class="llm-viz-metrics">${metricsHtml}</div>` : ''}
    ${chartSvg ? `<figure class="llm-viz-chart">${chartSvg}${chartDataHtml}</figure>` : ''}
    ${insightsHtml ? `<ul class="llm-viz-insights">${insightsHtml}</ul>` : ''}`;
}
async function discoverLLMModels(options = {}) {
  const config = getLLMFormConfig();
  const useServer = usingServerLLM(config);
  if(!useServer) {
    if(!config.baseUrl) throw new Error('请填写 API Base URL。');
    if(!config.apiKey) throw new Error('请填写 API Key，或在服务端配置 LLM_API_KEY 后留空。');
  }
  if(!options.silent) {
    setLLMStatus(useServer ? '正在通过服务端识别可用模型...' : '正在识别可用模型...', 'info');
    renderLLMResult('正在请求 /models 获取模型列表...');
  }
  const response = useServer
    ? await fetch('/api/llm/models')
    : await fetch(`${config.baseUrl}/models`, { headers: { Authorization: `Bearer ${config.apiKey}` } });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch (err) { throw new Error(`模型列表接口返回非JSON内容：${raw.slice(0, 240)}`); }
  if(!response.ok) throw new Error(`HTTP ${response.status}: ${data.error?.message || data.error || raw.slice(0, 240) || '模型列表请求失败'}`);
  const models = extractLLMModels(data);
  if(models.length === 0) throw new Error('接口已响应，但没有返回可识别的模型列表。可直接在「可用模型」输入框手动填写模型 ID（参考服务商文档）后保存或测试连接。');
  const previous = JSON.parse(localStorage.getItem(LLM_CONFIG_KEY) || '{}');
  const serverDefault = llmServerStatus?.model;
  // 手动填写的模型优先保留：识别到新列表时不覆盖用户输入，只把它作为下拉建议。
  const typedModel = String(document.getElementById('llm-model')?.value || '').trim();
  const selected = typedModel
    || ((previous.model && models.includes(previous.model)) ? previous.model : '')
    || ((serverDefault && models.includes(serverDefault)) ? serverDefault : '')
    || models[0];
  renderLLMModelOptions(models, selected);
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify({ ...config, model: selected, models }));
  if(!options.silent) {
    const manualNote = typedModel && !models.includes(typedModel) ? '（手动填写，未出现在接口列表中）' : '';
    renderLLMResult(`已识别 ${models.length} 个可用模型：\n${models.join('\n')}`);
    setLLMStatus(`模型识别完成，当前使用：${selected}${manualNote}`, 'ok');
  }
  return models;
}
async function discoverLLMModelsFromUI() {
  try {
    await discoverLLMModels();
  } catch (err) {
    renderLLMResult(formatLLMError(err, '模型识别') + '\n\n如果服务商不提供 /models 接口或返回格式不兼容，请在「可用模型」输入框直接手动填写模型 ID（例如 deepseek-chat、qwen-plus），保存配置后即可调用。');
    setLLMStatus('模型识别失败，可手动填写模型 ID 后重试，详情见结果框。', 'error');
  }
}
async function ensureLLMModelSelected() {
  let config = getLLMFormConfig();
  if(config.model) return config;
  // 服务端已配置默认模型时直接使用，避免再请求网关可能不支持的 /models。
  const serverModel = String(llmServerStatus?.model || '').trim();
  if(usingServerLLM(config) && serverModel) return { ...config, model: serverModel };
  try {
    await discoverLLMModels({ silent: true });
  } catch (err) {
    throw new Error(`自动识别模型失败：${err?.message || err}。请在「可用模型」输入框中手动填写模型 ID 后重试。`);
  }
  config = getLLMFormConfig();
  if(!config.model) throw new Error('未选择可用模型：请先识别模型并选择，或在「可用模型」中手动填写模型 ID。');
  return config;
}
async function sendLLMMessages(messages, maxTokens = 1800, options = {}) {
  const config = await ensureLLMModelSelected();
  if(!config.model) throw new Error('未识别到可用模型。');
  localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify(config));
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 60000);
  const controller = timeoutMs && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const payload = { model: config.model, messages, temperature: config.temperature, max_tokens: maxTokens };
  const useServer = usingServerLLM(config);
  try {
    const response = useServer
      ? await fetch('/api/llm/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined
        })
      : await fetch(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined
        });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch (err) { throw new Error(`接口返回非JSON内容：${raw.slice(0, 240)}`); }
    if(!response.ok) throw new Error(`HTTP ${response.status}: ${data.error?.message || data.error || raw.slice(0, 240) || '接口请求失败'}`);
    const text = extractLLMResponseText(data);
    if(!text) throw new Error('接口返回成功，但未找到 choices[0].message.content。');
    return text;
  } catch (err) {
    if(controller && controller.signal.aborted) {
      const timeoutError = new Error(`模型调用超时（${Math.round(timeoutMs / 1000)} 秒）`);
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    throw err;
  } finally {
    if(timer) clearTimeout(timer);
  }
}

async function callLLMChatCompletions(promptText, maxTokens = 1800) {
  const payload = { messages: buildLLMMessages(promptText) };
  return sendLLMMessages(payload.messages, maxTokens);
}

async function callAssistantChatCompletions(messages, maxTokens = 600) {
  return sendLLMMessages(messages, maxTokens, { timeoutMs: 8000 });
}

// 视觉/文档识别调用：图片与长文档解析耗时明显更长，给独立的长超时。
async function callVisionLLM(messages, maxTokens = 3000) {
  return sendLLMMessages(messages, maxTokens, { timeoutMs: 90000 });
}
async function testLLMConnection() {
  setLLMStatus('正在测试连接...', 'info');
  renderLLMResult('正在向模型发送最小测试请求...');
  try {
    const text = await callLLMChatCompletions('请只回复：连接成功。', 64);
    renderLLMResult(text);
    setLLMStatus('连接测试完成。', 'ok');
  } catch (err) {
    renderLLMResult(formatLLMError(err, '连接测试'));
    setLLMStatus('连接测试失败，详情见结果框。', 'error');
  }
}
async function runLLMAnalysis() {
  const promptText = document.getElementById('llm-prompt').value.trim();
  if(!promptText) { setLLMStatus('请先输入分析问题。', 'warn'); return; }
  setLLMStatus('正在调用大模型进行深度分析...', 'info');
  renderLLMResult('请求已发送，等待模型返回...');
  try {
    const text = await callLLMChatCompletions(promptText, 2200);
    renderLLMResult(text);
    const audit = auditLLMText(text, promptText);
    if(audit && !audit.ok && !audit.skipped) {
      prependLLMNotice(auditLLMNotice(audit), 'warn');
      setLLMStatus('深度分析完成，但发现 ' + audit.count + ' 处数值无本地依据，请核对。', 'warn');
    } else {
      const notice = auditLLMNotice(audit);
      const notApplicable = audit?.status === 'not_applicable';
      if(notice && !notApplicable) prependLLMNotice(notice, audit?.ok ? 'ok' : 'warn');
      setLLMStatus('深度分析完成。' + notice, audit?.ok ? 'ok' : notApplicable ? 'info' : 'warn');
    }
  } catch (err) {
    renderLLMResult(formatLLMError(err, '调用'));
    setLLMStatus('调用失败，详情见结果框。', 'error');
  }
}
async function runWarningTrendAnalysis() {
  const promptBox = document.getElementById('llm-prompt');
  const warnings = formatDashboardWarningsForPrompt();
  promptBox.value = `预警趋势分析：请基于当前实际预警列表，判断未来运行风险趋势、风险排序、可能失效机理、建议复检项目、检修优先级和需要补充的数据。\n\n当前实际预警：\n${warnings}`;
  await runLLMAnalysis();
}

function collectAIThicknessTargets() {
  const codes = [...new Set(userDB.events.map(e => e.code))].filter(Boolean);
  return codes
    .map(code => {
      const thicknessData = extractThicknessData(code, { includeSystem: false });
      const meta = findLifecycleEntry(code) || {};
      const compInfo = matchComponentFromCode(code);
      const label = meta.name || compInfo?.name || '本地录入管段';
      if(thicknessData.length >= 1) return { code, label, points: thicknessData.length, latest: thicknessData[thicknessData.length - 1] }; /* 单测点也入列：走行业先验速率预估 */
      return null;
    })
    .filter(Boolean)
    .sort((a, b) => a.code.localeCompare(b.code));
}
function populateAIThicknessTargets() {
  if(deferViewRender('tube-analysis')) return;
  const sel = document.getElementById('ai-target');
  if(!sel) return;
  const targets = collectAIThicknessTargets();
  if(targets.length === 0) {
    sel.innerHTML = '<option value="">本地暂无具备分析条件的炉管</option>';
    sel.disabled = false;
    return;
  }
  sel.disabled = false;
  const previous = sel.value;
  sel.innerHTML = targets.map(item => `<option value="${escapeHTML(item.code)}">${escapeHTML(item.code)} (${escapeHTML(item.label)} · ${item.points}条测厚)</option>`).join('');
  if(previous && targets.some(item => item.code === previous)) sel.value = previous;
}
function median(values) {
  const list = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if(list.length === 0) return 0;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}
function robustTheilSenModel(points) {
  const slopes = [];
  for(let i = 0; i < points.length; i++) {
    for(let j = i + 1; j < points.length; j++) {
      const dx = points[j].year - points[i].year;
      if(Math.abs(dx) > 0) slopes.push((points[j].val - points[i].val) / dx);
    }
  }
  const slope = median(slopes);
  const intercept = median(points.map(point => point.val - slope * point.year));
  const residuals = points.map(point => point.val - (slope * point.year + intercept));
  const mad = median(residuals.map(value => Math.abs(value - median(residuals))));
  return { slope, intercept, residuals, mad: mad || 0.03 };
}
function extractMaterialHint(value) {
  const text = String(value || '').toUpperCase();
  const patterns = [
    'SA-213TP347H', 'SA-213TP304H', 'SA-213T91', 'SA-213T22',
    'SA-210C', '12CR1MOVG', '15CRMOG', 'TP347H', 'TP304H', 'T91', 'T22', '20G'
  ];
  return patterns.find(pattern => text.replace(/\s/g, '').includes(pattern.replace(/\s/g, ''))) || '';
}
function resolveMaterialTheoryThickness(code, pipeType) {
  code = String(code || '').trim().toUpperCase();
  const cache = typeof getTubeDataCache === 'function' ? getTubeDataCache() : null;
  const cacheKey = JSON.stringify(['theory', code, pipeType]);
  if(cache?.derived.has(cacheKey)) return cache.derived.get(cacheKey);
  const inventory = validateCodeAgainstMatrix(code)?.row;
  const component = matchComponentFromCode(code);
  const service = tubeServiceEvidence(code);
  const lifecycle = service.boundary ? null : findLifecycleEntry(code);
  const events = service.current.filter(event => sameTubeMeasurement(event.code, code) && isTubeInspectionEvidence(event))
    .sort((a,b) => String(b.date).localeCompare(String(a.date)));
  const measurement = latestTubeThickness(code).point?.event;
  const specRecord = measurement?.spec || measurement?.material ? measurement : events.find(event => event.spec || event.material);
  const localSpec = specRecord?.spec;
  const localMaterial = specRecord?.material;
  const spec = localSpec || lifecycle?.spec || inventory?.spec || component?.spec || '';
  // Explicit tube metadata takes precedence over multi-spec component descriptions.
  const material = localMaterial || extractMaterialHint(localSpec || lifecycle?.spec) || inventory?.mat || component?.mat || '';
  const pairs = specPairs(spec);
  const sizes = [...new Map(pairs.map(pair => [`${Number(pair.diameter)}x${Number(pair.wall)}`, pair])).values()];
  const materials = materialAliases(material);
  const sys = getCodeSystem(code), zone = '';
  const meta = { sys, zone, spec, material };
  const library = typeof cachedTubeData === 'function' ? cachedTubeData('material-library', () => getMaterialLibrary()) : getMaterialLibrary();
  const candidates = sizes.length === 1 && materials.length === 1 ? library.filter(item =>
    item.sys === sys && (!item.theoryZone || !zone || item.theoryZone === zone) &&
    Number(item.diameter) === Number(sizes[0].diameter) && Number(item.wallThickness) === Number(sizes[0].wall) &&
    materialAliases(item.material).length === 1 && materialAliases(item.material)[0] === materials[0]) : [];
  const selected = candidates.length === 1 ? candidates[0] : null;
  const requestedType = pipeType || measurement?.pipeType || specRecord?.pipeType || lifecycle?.pipeType || (selected?.shape === '直管' ? 'straight' : '');
  const normalizedType = ['straight', '直管'].includes(requestedType) ? 'straight' : ['bend', '弯管外侧'].includes(requestedType) ? 'bend' : null;
  const straight = positiveThickness(selected?.straight), bend = positiveThickness(selected?.bend);
  const threshold = normalizedType === 'straight' ? straight : normalizedType === 'bend' ? bend : null;
  const reason = !selected ? '材料库未唯一匹配，请补全材质、外径及名义壁厚' : !normalizedType ? '未指定测点管型' : threshold === null ? '材料库缺少所选管型理论厚度' : '';
  const info = { matched: Boolean(selected && threshold !== null), pipeType: normalizedType, threshold,
    nominalWall: selected?.nominalWall ?? (sizes.length === 1 ? positiveThickness(sizes[0].wall) : null), straight, bend,
    source: selected ? `材料库：${selected.sampleName || selected.position} · ${selected.spec} · ${selected.material}` : reason,
    basis: normalizedType === 'straight' ? selected?.straightBasis || '' : normalizedType === 'bend' ? selected?.bendBasis || '' : '',
    reason, material: selected?.material || material, spec: selected?.spec || spec, rule: selected || false, row: selected, meta };
  if(cache) cache.derived.set(cacheKey, info);
  return info;
}
function resolveTubeTheoryThreshold(code, pipeType) { return resolveMaterialTheoryThickness(code, pipeType); }
function selectedTubePipeType(code) { const k = parseTubeCode(code)?.partKind; return window.__tubePipeTypes?.[normalizedTubeCode(code)] ?? window.__tubePipeTypes?.[code] ?? (k === 'W' ? 'bend' : (k === 'Q' || k === 'SQ') ? 'straight' : undefined); }
function formatTheoryDetails(info) {
  const mm = value => value === null || value === undefined ? '未提供' : `${value.toFixed(2)}mm`;
  return `名义壁厚 ${mm(info.nominalWall)} · 直管理论厚度 ${mm(info.straight)} · 弯管外侧理论厚度 ${mm(info.bend)} · 最终采用 ${info.pipeType === 'straight' ? '直管' : info.pipeType === 'bend' ? '弯管外侧' : '管型未指定'} ${mm(info.threshold)}。${info.reason || info.source}`;
}
function yearWhenCrosses(currentYear, currentValue, threshold, rate) {
  if(rate <= 0 || currentValue <= threshold) return currentValue <= threshold ? currentYear : Infinity;
  return currentYear + ((currentValue - threshold) / rate);
}
function robustLinearTrend(points) {
  const sorted = points.filter(p => Number.isFinite(Number(p.value ?? p.val)) && Number.isFinite(Number(p.year))).map(p => ({ ...p, year: Number(p.year), value: Number(p.value ?? p.val) })).sort((a,b) => a.year - b.year);
  if(sorted.length < 2) return { slope: 0, intercept: sorted[0]?.value || 0, residualMad: 0, points: sorted };
  const slopes = [];
  for(let i = 0; i < sorted.length; i += 1) for(let j = i + 1; j < sorted.length; j += 1) {
    const dt = sorted[j].year - sorted[i].year;
    if(dt > 0) slopes.push((sorted[j].value - sorted[i].value) / dt);
  }
  slopes.sort((a,b) => a - b);
  const slope = slopes[Math.floor(slopes.length / 2)] || 0;
  const intercepts = sorted.map(p => p.value - slope * p.year).sort((a,b) => a - b);
  const intercept = intercepts[Math.floor(intercepts.length / 2)] || 0;
  const residuals = sorted.map(p => p.value - (intercept + slope * p.year)).sort((a,b) => a - b);
  const med = residuals[Math.floor(residuals.length / 2)] || 0;
  const deviations = residuals.map(r => Math.abs(r - med)).sort((a,b) => a - b);
  return { slope, intercept, residualMad: deviations[Math.floor(deviations.length / 2)] || 0, points: sorted };
}
function assessPredictionQuality(history, outliers = 0) {
  const span = history.length >= 2 ? history[history.length - 1].year - history[0].year : 0;
  const score = Math.max(0, Math.min(100, Math.round(35 + Math.min(history.length, 8) * 6 + Math.min(span, 6) * 5 - outliers * 8)));
  return { points: history.length, span, score, reliable: history.length >= 3 && span >= 1 && score >= 55 };
}
/* 文本只提供筛查事实：否定、疑似和检查项目名不当成已确认缺陷。
   不完整或无法确定作用域的自然语言保留为待核实，原始记录始终保留。 */
function classifyInspectionFindings(event) {
  const detail = [event.desc, event.inspectionResult ? `检测结果：${event.inspectionResult}` : '', event.result ? `结果：${event.result}` : ''].filter(Boolean).join('；') || String(event.type || '');
  const sourceKey = event.sourceId ? `source:${event.sourceId}` : JSON.stringify([normalizedTubeCode(event.code), event.date || '', detail]);
  const findings = [];
  const markers = /(?:不能|无法|不)(?:排除|确定)(?:发现|存在|有)?|(?:疑似|可能|可疑)(?:发现|存在|有)?|(?:是否|有无)(?:存在)?|未(?:能)?(?:证实|确认)(?:存在)?|尚未确认(?:存在)?|待(?:确认|复核|复检|核实)|建议(?:检查|复查|复检)|未(?:发现|见|检出|查见|观察到|检测到|出现|发生)|没有(?:发现|检出|出现)?|不存在|无(?!损|法)(?:明显|显著|可见)?(?:的)?|(?:检查|结果|确认|证实|显示|表现)为|(?:检测结果|结果性质|结果|结论)[:：]\s*|发现|检出|查见|存在|观察到|可见|出现|确认|证实|伴有|发生|有(?:明显|局部|显著)?/g;
  detail.replace(/但是|然而|不过|但|而/g, '；').split(/[，,。；;\n！!]/).forEach(rawClause => {
    const clause = rawClause.trim();
    if(!clause) return;
    const terms = /晶界裂纹|氧化皮|裂纹|球化|蠕变|脱碳|过热|腐蚀|异常|劣化|超标|疏松|不合格|泄漏|鼓包|爆管|报废|更换|异物|减薄/g;
    let match;
    while((match = terms.exec(clause))) {
      const keyword = match[0];
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + keyword.length);
      let assertion = 'uncertain';
      let marker;
      markers.lastIndex = 0;
      while((marker = markers.exec(before))) {
        assertion = /^(?:不能|无法|不排除|不确定|疑似|可能|可疑|是否|有无|未证实|未确认|未能|尚未|待|建议)/.test(marker[0])
          ? 'uncertain' : /^(?:未|没有|不存在|无)/.test(marker[0]) ? 'negated' : 'confirmed';
      }
      if(/^(?:\s|[:：]|程度|现象|征象)*(?:未见|未发现|未检出|不存在|无(?!法)|阴性)/.test(after)) assertion = 'negated';
      else if(/^(?:\s|[:：]|[（(])*(?:疑似|可能|可疑|有无|尚待|待|未证实|未确认|不能|无法|不排除)/.test(after)) assertion = 'uncertain';
      else if(!before.trim() && /^(?:\s|[:：])*(?:存在|明显|可见|阳性|已确认|已证实|严重|轻微|[1-4ⅠⅡⅢⅣ]级)/.test(after)) assertion = 'confirmed';
      else if(keyword === '不合格' && !before.match(/未|没有|不存在|无(?!损)|疑似|可能|可疑|是否|有无|待|不排除/)) assertion = 'confirmed';
      if(/[？?]|[吗么]\s*$/.test(clause) || /(?:疑似|可能|可疑|不能排除|无法排除|不排除|未证实|未确认|尚待|建议|待复|待核实)/.test(clause)) assertion = 'uncertain';
      findings.push({ keyword, assertion, clause, sourceKey, sourceId: event.sourceId || '', date: event.date || '' });
    }
  });
  return findings;
}
function collectAICompositeSignals(code, history = []) {
  const events = currentTubeEvents(code)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const hardnessHistory = events
    .filter(event => sameTubeMeasurement(event.code, code) && isExactInspectionDate(event.date, event.datePrecision))
    .map(event => ({ date: event.date, year: inspectionDateYear(event.date), value: parseFloat(event.hardness), source: event.type || '记录', desc: event.desc || '' }))
    .filter(point => point.value > 0 && Number.isFinite(point.value) && Number.isFinite(new Date(point.date).getTime()));
  const metallographyPattern = /金相|组织|晶粒|碳化物|球化|晶界|蠕变|脱碳|裂纹|氧化|过热|珠光体|贝氏体|马氏体/i;
  const inspectionPattern = /无损|UT|PT|MT|RT|超声|射线|磁粉|渗透|割管|取样|复检|检修|更换|硬度|测厚|换管/i;
  const metallography = events.filter(event => metallographyPattern.test(`${event.type || ''} ${event.desc || ''}`));
  const inspectionEvents = events.filter(event => inspectionPattern.test(`${event.type || ''} ${event.desc || ''}`));
  const latestHardness = hardnessHistory[hardnessHistory.length - 1] || null;
  const firstHardness = hardnessHistory[0] || null;
  const hardnessDelta = latestHardness && firstHardness ? latestHardness.value - firstHardness.value : 0;
  const hardnessPoints = hardnessHistory.map(point => ({ ...point }));
  const hardnessModel = robustLinearTrend(hardnessPoints);
  const hardnessRate = hardnessModel.slope;
  const hardnessQuality = assessPredictionQuality(hardnessPoints);
  const hardnessTrend = hardnessHistory.length < 2
    ? (latestHardness ? `单点硬度 ${latestHardness.value}HB，需后续复测形成趋势${hardnessPriorHint(code)}` : '暂无硬度数据')
    : `硬度 ${firstHardness.value}HB → ${latestHardness.value}HB，变化 ${hardnessDelta >= 0 ? '+' : ''}${hardnessDelta.toFixed(0)}HB，变化率 ${hardnessRate >= 0 ? '+' : ''}${hardnessRate.toFixed(1)} HB/年` + hardnessPriorHint(code);
  const hardnessForecast = latestHardness && hardnessHistory.length >= 3 && hardnessQuality.reliable
    ? (() => {
        const lastPoint = hardnessPoints[hardnessPoints.length - 1];
        const bandHalf = Math.max(3, (hardnessModel.residualMad || 0) * 1.4826);
        const points = [1, 2, 3].map(dt => {
          const val = latestHardness.value + hardnessRate * dt;
          const half = bandHalf + Math.max(1.5, Math.abs(hardnessRate) * 0.3 * dt);
          return { year: Number((lastPoint.year + dt).toFixed(1)), val: Math.round(val), low: Math.round(val - half), high: Math.round(val + half) };
        });
        return { oneYear: points[0].val, threeYear: points[2].val, direction: Math.abs(hardnessRate) < 1 ? '稳定' : hardnessRate < 0 ? '软化' : '硬化',
          confidence: hardnessQuality.reliable ? hardnessQuality.score : Math.min(54, hardnessQuality.score),
          points, bandHalf: Math.round(bandHalf) };
      })()
    : null;
  const metallographyKeywords = [...new Set(metallography.flatMap(event => {
    const text = `${event.type || ''} ${event.desc || ''}`;
    return ['金相','组织','晶粒','碳化物','球化','晶界','蠕变','脱碳','裂纹','氧化','过热','腐蚀']
      .filter(keyword => text.includes(keyword));
  }))];
  const hardnessRisk = Math.abs(hardnessDelta) >= 15 ? 1 : 0;
  const findingMap = new Map();
  events.forEach(event => classifyInspectionFindings(event).forEach(finding => {
    const key = JSON.stringify([finding.sourceKey, finding.keyword, finding.assertion, finding.clause]);
    if(!findingMap.has(key)) findingMap.set(key, finding);
  }));
  const riskFindings = [...findingMap.values()];
  const assertionsByFact = new Map();
  riskFindings.forEach(finding => {
    const key = JSON.stringify([finding.sourceKey, finding.keyword]);
    const assertions = assertionsByFact.get(key) || new Set();
    assertions.add(finding.assertion);
    assertionsByFact.set(key, assertions);
  });
  riskFindings.forEach(finding => {
    const assertions = assertionsByFact.get(JSON.stringify([finding.sourceKey, finding.keyword]));
    if(assertions.has('confirmed') && assertions.has('negated')) { finding.assertion = 'uncertain'; finding.conflict = true; }
  });
  const confirmedFindings = riskFindings.filter(finding => finding.assertion === 'confirmed');
  const pendingFindings = riskFindings.filter(finding => finding.assertion === 'uncertain');
  // 沿用既有信号档位；取最高档，不按测厚数量或同一来源所属分类重复累加。
  const textRisk = confirmedFindings.reduce((weight, finding) => Math.max(weight, metallographyPattern.test(finding.keyword) ? 2 : 1), 0);
  return {
    events,
    hardnessHistory,
    hardnessTrend,
    hardnessRate,
    hardnessForecast,
    hardnessQuality,
    latestHardness,
    metallography,
    metallographyKeywords,
    inspectionEvents,
    riskFindings,
    pendingFindings,
    riskAdditions: Math.max(hardnessRisk, textRisk),
    evidenceSummary: [
      `测厚数据：${history.length} 条`,
      `硬度历史：${hardnessHistory.length ? hardnessTrend : '暂无硬度数据'}`,
      `金相组织：${metallography.length ? metallography.map(e => `${e.date} ${e.type} ${e.desc}`).join('；') : '暂无金相组织记录'}`,
      `无损/检修：${inspectionEvents.length ? inspectionEvents.map(e => `${e.date} ${e.type} ${e.desc}`).join('；') : '暂无无损或检修结论'}`,
      `事实核对：明确阳性 ${confirmedFindings.length} 项，待核实 ${pendingFindings.length} 项；否定和疑似描述不按已确认缺陷计分`
    ]
  };
}
function buildCompositeAIReport(trendData, composite) {
  const rank = { '正常': 1, '关注': 2, '预警': 3, '高危': 4, '立即更换预警': 4, '接近理论厚度·提前更换预警': 4 };
  const score = Math.min(4, (rank[trendData.status] || 2) + composite.riskAdditions);
  const screeningRisk = score >= 4 ? '高危' : score >= 3 ? '预警' : score >= 2 ? '关注' : '正常';
  const compositeRisk = composite.pendingFindings?.length && screeningRisk === '正常' ? '待核实' : screeningRisk;
  const hardnessText = composite.hardnessHistory.length
    ? composite.hardnessHistory.map(p => `${p.date}：${p.value}HB（${p.source}）`).join('\n')
    : '暂无硬度历史';
  const metallographyText = composite.metallography.length
    ? composite.metallography.map(e => `${e.date}：${e.type}，${e.desc}`).join('\n')
    : '暂无金相组织记录';
  const inspectionText = composite.inspectionEvents.length
    ? composite.inspectionEvents.map(e => `${e.date}：${e.type}，${e.desc}`).join('\n')
    : '暂无无损/割管/检修结论';
  const evidenceText = composite.evidenceSummary.map(item => `- ${item}`).join('\n');
  const factsText = (composite.riskFindings || []).map(finding => `${finding.date} [${finding.assertion === 'confirmed' ? '明确阳性' : finding.assertion === 'negated' ? '否定' : '待核实'}] ${finding.clause}${finding.sourceId ? `（来源 ${finding.sourceId}）` : ''}`).join('\n') || '暂无可明确判定的文本缺陷事实。';
  const report = `【AI综合分析判断】\n综合风险：${compositeRisk}\n综合证据：\n${evidenceText}\n\n事实极性与来源：\n${factsText}\n\n硬度历史：\n${hardnessText}\n硬度预测：${composite.hardnessForecast ? `${composite.hardnessForecast.direction}，1年 ${composite.hardnessForecast.oneYear}HB，3年 ${composite.hardnessForecast.threeYear}HB，置信度 ${composite.hardnessForecast.confidence}%` : `数据不足，${composite.hardnessTrend}`}\n\n金相组织/材料劣化证据：\n${metallographyText}\n\n无损检测与检修结论：\n${inspectionText}\n\n综合判断逻辑：本结果为筛查分级，不是工程寿命评定。风险附加取已核实信号最高档，不按测厚记录数量或同一来源的分类重复累加；否定、疑似及未确认描述不作为已确认缺陷，待核实不等于正常，须结合原始报告复核。当前厚度与理论阈值、硬度实测变化和明确阳性事实分别保留，文本分类不改写壁厚减薄速率、剩余寿命或更换判定。`;
  return { compositeRisk, score, hardnessText,
    metallographyText: `${metallographyText}\n\n已核对的事实极性（不得将否定、疑似或待核实项改写为已确认缺陷）：\n${factsText}`,
    inspectionText, evidenceText, factsText, report };
}
function assessReplacementWarning(current, thresholdInfo) {
  const threshold = Number(thresholdInfo?.threshold);
  const value = Number(current);
  if(current === null || current === undefined || current === '' || !thresholdInfo?.matched || threshold <= 0 || !Number.isFinite(threshold) || !Number.isFinite(value)) return { level: 'unknown', label: '无法判定更换预警', margin: null };
  const margin = value - threshold;
  const nearLimit = 0.2;
  if(margin <= 0) return { level: 'replace', label: '立即更换预警', margin };
  if(margin <= nearLimit + 1e-9) return { level: 'replace-soon', label: '接近理论厚度·提前更换预警', margin };
  return { level: 'normal', label: '高于理论厚度下限', margin };
}
/* 行业经验先验减薄速率（mm/y）：单测点无法拟合趋势时的兜底，随本管实测积累自动退位。
   区间含义：slow=同类机组偏慢、fast=偏快；均为占位经验值，可按电厂实际修订。 */
const PRIOR_THINNING_RATES = {
  SLB: { slow: 0.05, fast: 0.15 }, RSH: { slow: 0.03, fast: 0.08 }, WSH: { slow: 0.03, fast: 0.08 },
  DGRQ: { slow: 0.05, fast: 0.12 }, DPGRQ: { slow: 0.06, fast: 0.15 }, PSGRQ: { slow: 0.08, fast: 0.18 },
  GGRQ: { slow: 0.08, fast: 0.20 }, DZRQ: { slow: 0.05, fast: 0.12 }, GZRQ: { slow: 0.08, fast: 0.20 },
  SMQ: { slow: 0.03, fast: 0.08 }
};
/* 材质级先验速率（优先于受热面默认值）：合金成分决定抗氧化/腐蚀能力，减薄速度差异可达数倍 */
const PRIOR_RATE_MATERIAL_RULES = [
  { match: /tp347|tp304|304h|347h|tp321/i, label: '奥氏体不锈钢', slow: 0.03, fast: 0.08 },
  { match: /t91|t92|p91|p92|x10crmovnb|grade 9/i, label: '马氏体耐热钢(T91级)', slow: 0.04, fast: 0.10 },
  { match: /12cr1mo|15crmo|10crmo|t22|t12|2\.25cr|crmo/i, label: '低合金铬钼钢', slow: 0.05, fast: 0.12 },
  { match: /20g|sa-210|a210|st45|碳钢/i, label: '碳钢', slow: 0.06, fast: 0.18 }
];
/* 材质典型硬度参考区间（HB，母材供货态，依据标准/工程资料 2026-10 核实）：
   奥氏体: ASME SA-213 规定 ≤192 HBW（TP304H 192HB/200HV/90HRB max），下限为典型供货值；
   T91级: ASME SA-213 规定 ≤250 HBW；工程下限 180 HBW（P91 母材 180~250HB，见 CN104634679B 及焊接工艺文献）；
   铬钼钢: GB/T 5310 12Cr1MoVG 退火/高温回火态 ≤179 HBW，正火+回火供货典型 135~180；
   碳钢: 20# ≤156 HBS（GB/T 699 供货），SA-210C 标准上限 ≤179 HB、典型供货 130~160。 */
const HARDNESS_MATERIAL_REFERENCE = [
  { match: /tp347|tp304|304h|347h|tp321/i, label: '奥氏体不锈钢', low: 140, high: 192, direction: '稳定（时效硬化极缓）', rate: '约 ±0.5 HB/年' },
  { match: /t91|t92|p91|p92|x10crmovnb|grade 9/i, label: '马氏体耐热钢(T91级)', low: 180, high: 250, direction: '稳定（回火马氏体，变化缓慢）', rate: '约 ±0.5 HB/年' },
  { match: /12cr1mo|15crmo|10crmo|t22|t12|2\.25cr|crmo/i, label: '低合金铬钼钢', low: 135, high: 180, direction: '缓慢软化（珠光体球化）', rate: '约 -0.3~-1 HB/年' },
  { match: /20g|sa-210|a210|st45|碳钢/i, label: '碳钢', low: 120, high: 160, direction: '软化（球化为主）', rate: '约 -0.5~-2 HB/年' }
];
function getHardnessMaterialRef(material) {
  const text = String(material || '').trim();
  if(!text) return null;
  for(let i = 0; i < HARDNESS_MATERIAL_REFERENCE.length; i += 1) {
    if(HARDNESS_MATERIAL_REFERENCE[i].match.test(text)) return HARDNESS_MATERIAL_REFERENCE[i];
  }
  return null;
}
function getTubeHardnessLimit(code, material, spec) {
  const info = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
  const label = material || info.material;
  const grades = materialAliases(label);
  const sameGrade = grades.length === 1 && grades[0] === materialAliases(info.material)[0];
  const specKey = value => specPairs(value).map(pair => `${Number(pair.diameter)}x${Number(pair.wall)}`).join('|');
  if(sameGrade && (!spec || specKey(spec) === specKey(info.spec)) && info.rule?.hardnessLimit) return info.rule.hardnessLimit;
  const ref = grades.length === 1 ? getHardnessMaterialRef(label) : null;
  return ref ? { ...ref, formal: false, source: '材质典型硬度参考（非验收限值）' } : null;
}
function hardnessPriorHint(code) {
  const material = getTubeMaterialText(code);
  const ref = getHardnessMaterialRef(material);
  if(!ref) return '';
  return `；按材质「${material}」（${ref.label}）经验：典型趋势${ref.direction}，${ref.rate}（先验参考，需复测确认）`;
}
function getTubeMaterialText(code) {
  try {
    const list = (userDB.events || []).filter(e => e.code === code && e.material);
    if(list.length) return String(list[list.length - 1].material).trim();
  } catch (err) { /* 忽略 */ }
  return '';
}
function getPriorThinningRates(code, materialHint) {
  const material = String(materialHint || getTubeMaterialText(code) || '');
  for(let i = 0; i < PRIOR_RATE_MATERIAL_RULES.length; i += 1) {
    const rule = PRIOR_RATE_MATERIAL_RULES[i];
    if(rule.match.test(material)) return { slow: rule.slow, fast: rule.fast, label: rule.label, basis: 'material' };
  }
  const sys = String(code || '').split('-')[1]?.toUpperCase() || '';
  return { ...(PRIOR_THINNING_RATES[sys] || { slow: 0.05, fast: 0.15 }), label: '', basis: 'surface' };
}
/* 两年后劣化预测：实测模式用基准/加速速率，先验模式用先验区间；统一输出区间+裕量+是否触阈 */
function buildTwoYearForecast(current, threshold, slowRate, fastRate, basis) {
  if(current === null || current === undefined || !Number.isFinite(Number(current))) return null;
  const currentVal = Number(current);
  const twoYearHigh = currentVal - slowRate * 2;  /* 偏慢情景 → 壁厚偏高 */
  const twoYearLow = currentVal - fastRate * 2;   /* 偏快情景 → 壁厚偏低 */
  const mid = (twoYearHigh + twoYearLow) / 2;
  const thresh = Number.isFinite(Number(threshold)) && Number(threshold) > 0 ? Number(threshold) : null;
  return {
    basis, /* 'measured' | 'prior' */
    wallHigh: twoYearHigh, wallLow: twoYearLow, wallMid: mid,
    margin: thresh !== null ? twoYearLow - thresh : null,
    touchesThreshold: thresh !== null ? twoYearLow <= thresh : null,
    certainlyBelow: thresh !== null ? twoYearHigh <= thresh : null
  };
}
function formatTwoYearText(twoYear) {
  if(!twoYear) return '--';
  const line = `两年后壁厚 ${twoYear.wallLow.toFixed(2)}~${twoYear.wallHigh.toFixed(2)}mm` + (twoYear.basis === 'prior' ? '（先验）' : '');
  if(twoYear.margin === null) return line;
  return line + (twoYear.certainlyBelow ? '，将低于预警阈值' : twoYear.touchesThreshold ? `，偏快情景将触阈（裕量 ${twoYear.margin.toFixed(2)}mm）` : `，裕量 ${twoYear.margin.toFixed(2)}mm`);
}

function predictThicknessTrendFromHistory(code, history, pipeType) {
  const sorted = [...history].filter(p => positiveThickness(p.val) !== null && p.year !== null && Number.isFinite(Number(p.year))).map(p => ({...p, val: Number(p.val), year: Number(p.year)})).sort((a,b) => a.year - b.year);
  const first = sorted[0], last = sorted[sorted.length - 1];
  const thresholdInfo = resolveTubeTheoryThreshold(code, pipeType);
  const threshold = thresholdInfo.threshold;
  const currentValue = sorted[sorted.length - 1]?.val ?? null;
  const replacementWarning = assessReplacementWarning(currentValue, thresholdInfo);
  if(sorted.length < 2 || !thresholdInfo.matched) {
    const quality = assessPredictionQuality(sorted);
    const compositeSignals = collectAICompositeSignals(code, sorted);
    const status = ['replace','replace-soon'].includes(replacementWarning.level) ? replacementWarning.label : (sorted.length === 1 && thresholdInfo.matched ? '先验预估' : '数据不足');

    /* 单测点 + 规格已匹配：用行业先验速率给出区间预测（含两年后劣化），明确标注非本管实测 */
    if(sorted.length === 1 && thresholdInfo.matched) {
      const prior = getPriorThinningRates(code);
      const priorMedian = (prior.slow + prior.fast) / 2;
      const horizonEnd = Math.ceil(last.year + 6);
      const prediction = [];
      for(let y = Math.ceil(last.year) + 1; y <= horizonEnd; y += 1) {
        const dt = y - last.year;
        const p50 = last.val - priorMedian * dt;
        const band = Math.max(0.03, (prior.fast - prior.slow) * dt / 2);
        prediction.push({ year: y, val: parseFloat(p50.toFixed(2)), low: parseFloat((p50 - band).toFixed(2)), high: parseFloat((p50 + band).toFixed(2)) });
      }
      const slowYear = yearWhenCrosses(last.year, last.val, threshold, prior.slow);
      const fastYear = yearWhenCrosses(last.year, last.val, threshold, prior.fast);
      const medianYear = yearWhenCrosses(last.year, last.val, threshold, priorMedian);
      const twoYear = buildTwoYearForecast(last.val, threshold, prior.slow, prior.fast, 'prior');
      const trendData = { target: code, current: currentValue, threshold, thresholdInfo, replacementWarning,
        rateValue: priorMedian, rate: `${prior.slow.toFixed(2)}~${prior.fast.toFixed(2)} mm/y（行业先验${prior.basis === 'material' ? '·' + prior.label : ''}）`, rul: null, rulText: '先验区间', conf: 20, status,
        history: sorted, prediction, twoYear,
        thresholdYear: Number.isFinite(slowYear) && Number.isFinite(fastYear) ? `${fastYear.toFixed(0)}~${slowYear.toFixed(0)}（先验）` : '未触及（先验）',
        p50ThresholdYear: Number.isFinite(medianYear) ? medianYear.toFixed(0) + '（先验）' : '未触及',
        acceleratedThresholdYear: Number.isFinite(fastYear) ? fastYear.toFixed(0) + '（先验）' : '未触及',
        baselineThresholdYear: Number.isFinite(slowYear) ? slowYear.toFixed(0) + '（先验）' : '未触及',
        outliers: [], quality, reliable: false, priorBased: true,
        modelName: '行业先验速率区间（单测点兜底）' };
      const composite = buildCompositeAIReport(trendData, compositeSignals);
      return { ...trendData, compositeRisk: composite.compositeRisk, compositeScore: composite.score, compositeSignals, composite,
        report: `仅有 1 个测点，无法拟合本管趋势；${prior.basis === 'material' ? `按材质「${getTubeMaterialText(code) || prior.label}」（${prior.label}）行业先验速率 ${prior.slow.toFixed(2)}~${prior.fast.toFixed(2)} mm/y 预估` : `按受热面行业先验速率 ${prior.slow.toFixed(2)}~${prior.fast.toFixed(2)} mm/y 预估（未识别材质，可录入材质后细化）`}。
${formatTheoryDetails(thresholdInfo)}
${replacementWarning.label}
两年后预估：${formatTwoYearText(twoYear)}。
※ 先验结论仅供参考，积累 2 个及以上测点后自动切换为实测趋势。

${composite.report}` };
    }

    const trendData = { target: code, current: currentValue, threshold, thresholdInfo, replacementWarning,
      rateValue: null, rate: '不可可靠预测', rul: null, rulText: '不可可靠预测', conf: 0, status,
      history: sorted, prediction: [], thresholdYear: '不可可靠预测', p50ThresholdYear: '不可可靠预测',
      acceleratedThresholdYear: '不可可靠预测', baselineThresholdYear: '不可可靠预测', outliers: [], quality, reliable: false,
      modelName: 'Theil-Sen + 近期窗口 + 三情景' };
    const composite = buildCompositeAIReport(trendData, compositeSignals);
    return { ...trendData, compositeRisk: composite.compositeRisk, compositeScore: composite.score, compositeSignals, composite,
      report: `不可可靠预测：${thresholdInfo.reason || '有效测厚历史不足2个时点'}。
${formatTheoryDetails(thresholdInfo)}
${replacementWarning.label}

${composite.report}` };
  }
  const model = robustTheilSenModel(sorted);
  const robustRate = Math.max(0, -model.slope);
  const recentPoints = sorted.slice(-Math.min(4, sorted.length));
  const recentModel = robustTheilSenModel(recentPoints);
  const recentRate = Math.max(0, -recentModel.slope);
  const elapsedYears = last.year - first.year;
  const averageRate = elapsedYears > 0 ? Math.max(0, (first.val - last.val) / elapsedYears) : 0;
  const conservativeRate = Math.max(robustRate * 0.5 + recentRate * 0.3 + averageRate * 0.2, 0);
  const p50Rate = Math.max(robustRate, 0);
  const acceleratedRate = Math.max(conservativeRate * 1.35, p50Rate * 1.2, 0.001);
  const residualBand = Math.max(0.05, model.mad * 1.4826);
  const outliers = sorted.filter((point, index) => Math.abs(model.residuals[index]) > Math.max(0.18, residualBand * 2.5));
  const quality = assessPredictionQuality(sorted, outliers.length);
  const p50Year = yearWhenCrosses(last.year, last.val, threshold, p50Rate);
  const conservativeYear = yearWhenCrosses(last.year, last.val, threshold, conservativeRate);
  const acceleratedYear = yearWhenCrosses(last.year, last.val, threshold, acceleratedRate);
  const reliable = Boolean(quality.reliable && thresholdInfo.matched);
  const horizonEnd = Math.min(Math.ceil(Math.max(last.year + 4, Number.isFinite(conservativeYear) ? conservativeYear : last.year + 8)), Math.ceil(last.year + 12));
  const prediction = [];
  for(let y = Math.ceil(last.year) + 1; y <= horizonEnd; y += 1) {
    const dt = y - last.year;
    const p50 = last.val - p50Rate * dt;
    const band = residualBand + Math.max(0.03, Math.abs(conservativeRate - p50Rate) * dt);
    prediction.push({ year: y, baseline: Math.max(0, last.val - conservativeRate * dt), accelerated: Math.max(0, last.val - acceleratedRate * dt), val: parseFloat(p50.toFixed(2)), low: parseFloat((p50 - band).toFixed(2)), high: parseFloat((p50 + band).toFixed(2)) });
  }
  if(prediction.length === 0) prediction.push({ year: Math.ceil(last.year + 1), val: last.val, low: last.val - residualBand, high: last.val + residualBand });
  const yearsToThreshold = Number.isFinite(conservativeYear) ? Math.max(0, conservativeYear - last.year) : Infinity;
  const status = ['replace','replace-soon'].includes(replacementWarning.level) ? replacementWarning.label : !reliable ? '数据不足' : yearsToThreshold <= 1 ? '高危' : yearsToThreshold <= 3 ? '预警' : yearsToThreshold <= 6 ? '关注' : '正常';
  const confidence = reliable ? quality.score : Math.min(54, quality.score);
  const rulHours = Number.isFinite(yearsToThreshold) ? Math.max(0, Math.round(yearsToThreshold * 8000)) : 999999;
  const thresholdYearText = reliable && Number.isFinite(conservativeYear) ? conservativeYear.toFixed(1) : '不可可靠预测';
  const twoYear = buildTwoYearForecast(last.val, threshold, conservativeRate, acceleratedRate, 'measured');
  const trendReport = `【稳健壁厚减薄趋势预测】\n对象：${code}\n模型：Theil-Sen鲁棒趋势 + 近期窗口 + 三情景退化\n\n数据质量：${quality.points} 个测点，时间跨度 ${quality.span.toFixed(1)} 年，置信度 ${confidence}%\n${reliable ? '' : '结论：当前数据不足以支持可靠寿命预测，仅作趋势筛查。'}\n\n测厚历史：\n${sorted.map(p => `${p.dateStr}：${p.val}mm（${p.source || '记录'}）`).join('\n')}\n\n规格预警阈值：${threshold.toFixed(2)}mm\n阈值来源：${thresholdInfo.source}\n\n趋势预测结果：\n- 当前壁厚：${last.val}mm\n- 稳健减薄速率：${robustRate.toFixed(3)} mm/y\n- 近期减薄速率：${recentRate.toFixed(3)} mm/y\n- 偏乐观评估速率：${conservativeRate.toFixed(3)} mm/y\n- 偏保守速率（防加速劣化）：${acceleratedRate.toFixed(3)} mm/y\n- 最可能触阈（P50）：${Number.isFinite(p50Year) ? p50Year.toFixed(1) : '未触及'} 年\n- 偏乐观估计触阈：${Number.isFinite(conservativeYear) ? conservativeYear.toFixed(1) : '未触及'} 年\n- 偏保守估计触阈（防最坏情况）：${Number.isFinite(acceleratedYear) ? acceleratedYear.toFixed(1) : '未触及'} 年\n- 异常候选测点：${outliers.length ? outliers.map(p => p.dateStr).join('、') : '未识别明显异常'}\n${twoYear ? '两年后预测：' + formatTwoYearText(twoYear) : ''}\n\n诊断提示：预测不能替代现场检验；若存在裂纹、鼓包、泄漏、严重蠕变或阈值未匹配，应立即转专业寿命评估。`;
  const trendData = {
    target: code, current: last.val, threshold, thresholdInfo, replacementWarning, rateValue: conservativeRate, rate: `${conservativeRate.toFixed(3)} mm/y`, rul: reliable ? rulHours : null,
    rulText: reliable ? (rulHours >= 999999 ? '>999,999' : rulHours.toLocaleString()) : '不可可靠预测', conf: confidence, status, history: sorted, prediction,
    twoYear,
    thresholdYear: thresholdYearText, p50ThresholdYear: Number.isFinite(p50Year) ? p50Year.toFixed(1) : '未触及', acceleratedThresholdYear: Number.isFinite(acceleratedYear) ? acceleratedYear.toFixed(1) : '未触及',
    baselineThresholdYear: Number.isFinite(conservativeYear) ? conservativeYear.toFixed(1) : '未触及', outliers, quality, reliable, modelName: 'Theil-Sen + 近期窗口 + 三情景'
  };
  const compositeSignals = collectAICompositeSignals(code, sorted);
  const composite = buildCompositeAIReport(trendData, compositeSignals);
  return { ...trendData, compositeRisk: composite.compositeRisk, compositeScore: composite.score, compositeSignals, composite, report: `${formatTheoryDetails(thresholdInfo)}\n更换判定：${replacementWarning.label}；实测 ${last.val}mm，裕量 ${replacementWarning.margin.toFixed(2)}mm，提前预警裕量≤0.20mm。\n${trendReport}\n\n${composite.report}` };
}function buildTrendAnalysisPrompt(data) {
  return `炉管综合寿命风险大模型深度分析。\n\n分析对象：${data.target}\n\n测厚历史：\n${data.history.map(p => `- ${p.dateStr}: ${p.val}mm (${p.source || '记录'})`).join('\n')}\n\n趋势预测结果：\n- 当前壁厚：${data.current}mm\n- 保守年化减薄速率：${data.rate}\n- 对应规格理论厚度预警值：${data.threshold === null ? '未匹配，不可可靠预测' : data.threshold + 'mm'}\n- ${formatTheoryDetails(data.thresholdInfo)}\n- 更换预警：${data.replacementWarning.label}\n- 阈值来源：${data.thresholdInfo?.source || '未匹配'}\n- 最可能触阈年份（P50）：${data.p50ThresholdYear}\n- 偏乐观估计触阈年份：${data.thresholdYear}（留有余量的估算，不代表概率保证）\n- 偏乐观触阈估算小时：${data.rulText}h\n- 趋势评级：${data.status}\n- 本地综合风险：${data.compositeRisk || data.status}\n- 数据置信度：${data.conf}%\n\n硬度历史：\n${data.composite?.hardnessText || '暂无硬度历史'}\n硬度预测：${data.compositeSignals?.hardnessForecast ? `${data.compositeSignals.hardnessForecast.direction}，1年 ${data.compositeSignals.hardnessForecast.oneYear}HB，3年 ${data.compositeSignals.hardnessForecast.threeYear}HB，置信度 ${data.compositeSignals.hardnessForecast.confidence}%` : '数据不足，不能可靠预测'}\n\n金相组织/材料劣化证据：\n${data.composite?.metallographyText || '暂无金相组织记录'}\n\n无损检测、割管取样和检修结论：\n${data.composite?.inspectionText || '暂无无损/割管/检修结论'}\n\n关联区域温度与超温辅助证据及本地双轨寿命修正：\n${data.thermalText || '尚未读取共享温度证据；不得假定正常或0超温。'}\n约束：模型不得凭集箱壁温、区域温度或累计超温时长生成寿命折减系数，不得擅自篡改本地几何基线数值；若上方已给出本地计算的超温热暴露修正双轨预测结果，请直接引用本地几何基线与超温修正双轨数据对照研判。\n\n请调用大模型专家能力，在不编造现场数据的前提下，综合几何减薄基线、超温修正双轨预测、当前厚度、硬度变化、金相组织、裂纹/蠕变/脱碳/球化等证据，输出该炉管综合风险等级、主要失效机理、相邻管排排查范围、复测项目、检修优先级和需要补充的数据。`;
}
async function runDeepAIAnalysisFromTrend(data) {
  const promptBox = document.getElementById('llm-prompt');
  if(promptBox) promptBox.value = buildTrendAnalysisPrompt(data);
  const aiLLMBox = document.getElementById('ai-llm-report');
  if(aiLLMBox) aiLLMBox.textContent = '正在复用总览模型配置，调用大模型进行综合分析...';
  setLLMStatus('AI模块正在调用大模型综合分析...', 'info');
  try {
    const evidenceText = buildTrendAnalysisPrompt(data);
    const thermalRevision = data.thermalText;
    const text = await callLLMChatCompletions(evidenceText, 2200);
    if(window.__activeTubeAnalysis !== data) return;
    if(data.thermalText !== thermalRevision) {
      if(aiLLMBox) aiLLMBox.textContent = '分析期间温度证据已更新，本次远程结果已弃用。请重新分析以使用最新证据。';
      return;
    }
    const audit = auditLLMText(text, evidenceText);
    const notice = auditLLMNotice(audit);
    if(aiLLMBox) aiLLMBox.textContent = (notice ? notice + '\n\n' : '') + text;
    renderLLMResult(text);
    if(notice && audit?.status !== 'not_applicable') prependLLMNotice(notice, audit?.ok ? 'ok' : 'warn');
    if(audit && !audit.ok && !audit.skipped) {
      setLLMStatus('AI模块分析完成，但发现 ' + audit.count + ' 处数值无本地依据，请核对。', 'warn');
      setAIVisibilityStatus('本地预测已完成；大模型报告中存在无本地依据的数值，请核对后再引用。', 'warn');
    } else if(!audit?.ok && audit?.status !== 'not_applicable') {
      setLLMStatus('AI模块分析已返回，但数值校验未完成，请核对本地证据。', 'warn');
      setAIVisibilityStatus('本地预测已完成；远程报告数值校验未完成，引用前请人工核对。', 'warn');
    } else {
      setLLMStatus('AI模块大模型综合分析完成。' + (audit?.status === 'not_applicable' ? notice : ''), audit?.ok ? 'ok' : 'info');
      setAIVisibilityStatus('本地预测与大模型综合分析均已完成。', 'info');
    }
  } catch (err) {
    if(window.__activeTubeAnalysis !== data) return;
    const message = formatLLMError(err, 'AI大模型调用');
    if(aiLLMBox) aiLLMBox.textContent = message;
    renderLLMResult(message);
    setLLMStatus('AI模块大模型调用失败，详情见结果框。', 'error');
    setAIVisibilityStatus('本地预测已完成，但大模型调用失败；请查看下方错误说明。', 'warn');
  }
}
function scrollToAIResults() {
  const box = document.getElementById('ai-results');
  if(!box) return;
  requestAnimationFrame(() => setTimeout(() => box.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40));
}
function setAIVisibilityStatus(text, level = 'info') {
  const box = document.getElementById('ai-visibility-status');
  if(!box) return;
  box.className = `alert alert-${level}`;
  box.innerHTML = `<strong>预测模型结果</strong><span>${escapeHTML(text)}</span>`;
}
function analyzeTubeDetails(code) {
  const info = resolveMaterialTheoryThickness(code, selectedTubePipeType(code));
  document.getElementById('ai-custom-target').value = code;
  document.getElementById('ai-pipe-type').value = info.pipeType || '';
  return runAIAnalysis(code, info.pipeType || '');
}
function changeAnalysisPipeType(value) {
  const code = document.getElementById('ai-custom-target').value.trim().toUpperCase() || document.getElementById('ai-target').value;
  if(!code) return;
  const canonical = normalizedTubeCode(code);
  window.__tubePipeTypes = { ...window.__tubePipeTypes, [code]: value, [canonical]: value };
  for(const id of ['searchResult', 'lcContent']) {
    const box = document.getElementById(id);
    const displayedCode = box?.querySelector('.tube-detail h3')?.textContent.trim().split(/\s+/)[0];
    if(displayedCode && normalizedTubeCode(displayedCode) === canonical) box.innerHTML = buildTubeProfileHTML(code, { context: id === 'lcContent' ? 'lifecycle' : 'search', pipeType: value });
  }
  renderDashboardWarnings();
  return runAIAnalysis(code, value);
}
async function runAIAnalysis(explicitTarget, pipeType) {
  const manualTarget = document.getElementById('ai-custom-target')?.value.trim().toUpperCase();
  const target = explicitTarget || manualTarget || document.getElementById('ai-target').value;
  if(!target) { showToast('请选择或输入管段编码。', 'warn'); return; }
  pipeType = pipeType ?? (document.getElementById('ai-pipe-type').value || selectedTubePipeType(target));
  const history = extractThicknessData(target, { includeSystem: false });
  const data = predictThicknessTrendFromHistory(target, history, pipeType);
  window.__activeTubeAnalysis = data;
  setAIVisibilityStatus('本地预测模型已完成：正在展示壁厚/硬度趋势、理论阈值与风险判定。', 'info');
  document.getElementById('ai-pipe-type').value = data.thresholdInfo.pipeType || '';
  renderAIResults(data);
  scrollToAIResults();
  // 确保超温懒加载组就绪（含预置基线与修正算法），并异步挂载双轨修正结果，不回写原基线字段。
  if(!window.BTTemperatureEvidence && window.BTLazy?.ensure) {
    try { await window.BTLazy.ensure('overtemperature'); } catch (_) {}
  }
  if(window.BTTemperatureEvidence) await window.BTTemperatureEvidence.attachAnalysis(data, { force: true });
  if(window.__activeTubeAnalysis !== data) return data;
  const report = document.getElementById('ai-llm-report');
  const config = getLLMFormConfig();
  if(config.baseUrl && config.apiKey && config.model) {
    await runDeepAIAnalysisFromTrend(data);
  } else {
    if(report) report.textContent = '本地预测模型已完成分析；大模型接口未配置，未发起远程请求。';
    setAIVisibilityStatus('本地预测已完成；远程大模型未配置，当前结果可直接用于现场判定。', 'info');
  }
  return data;
}

function renderHardnessChart(data) {
  const svg = document.getElementById('hardnessChart');
  const signal = data.compositeSignals;
  if(!svg || !signal) return;
  const points = signal.hardnessHistory.map(p => ({ ...p, year: p.year ?? inspectionDateYear(p.date) })).filter(p => Number.isFinite(p.value) && Number.isFinite(p.year));
  const label = document.getElementById('hardnessTrendLabel');
  const one = document.getElementById('hardnessOneYear');
  const three = document.getElementById('hardnessThreeYear');
  const conf = document.getElementById('hardnessConfidence');
  if(label) label.textContent = signal.hardnessForecast ? `${signal.hardnessForecast.direction} · ${signal.hardnessRate.toFixed(1)} HB/年` : '数据不足，不能可靠预测';
  if(one) one.textContent = signal.hardnessForecast ? `${signal.hardnessForecast.oneYear} HB` : '--';
  if(three) three.textContent = signal.hardnessForecast ? `${signal.hardnessForecast.threeYear} HB` : '--';
  if(conf) conf.textContent = signal.hardnessForecast ? `${signal.hardnessForecast.confidence}%` : '--';
  if(points.length < 1) { svg.innerHTML = '<text x="24" y="44" fill="var(--chart-label)" font-size="14">暂无硬度数据</text>'; return; }
  const width=980,height=260,p={top:30,right:28,bottom:42,left:58}; const vals=points.map(x=>x.value).concat(signal.hardnessForecast ? [signal.hardnessForecast.oneYear,signal.hardnessForecast.threeYear] : []); const min=Math.min(...vals)-10,max=Math.max(...vals)+10; const minY=Math.min(...points.map(x=>x.year)), maxY=Math.max(...points.map(x=>x.year), points[points.length-1].year + (signal.hardnessForecast ? 3 : 1), minY+1); const xs=y=>p.left+(y-minY)/Math.max(1,maxY-minY)*(width-p.left-p.right); const ys=v=>p.top+(height-p.top-p.bottom)-((v-min)/Math.max(1,max-min))*(height-p.top-p.bottom); const path=points.map((x,i)=>`${i?'L':'M'} ${xs(x.year)} ${ys(x.value)}`).join(' '); const materialRef = getHardnessMaterialRef(getTubeMaterialText(data.target));
  const hardnessVerdict = signal.hardnessForecast ? `趋势判断：${signal.hardnessForecast.direction}，${signal.hardnessRate.toFixed(1)} HB/年（置信度 ${signal.hardnessForecast.confidence}%）；预计 1 年后 ${signal.hardnessForecast.oneYear} HB、3 年后 ${signal.hardnessForecast.threeYear} HB${materialRef ? '；' + materialRef.label + '典型区间 ' + materialRef.low + '~' + materialRef.high + 'HB' : ''}` : (points.length ? `趋势判断：硬度记录仅 ${points.length} 条（需 3 条以上），暂无法可靠判断${materialRef ? '；按材质（' + materialRef.label + '）经验：' + materialRef.direction + '，' + materialRef.rate : ''}，建议补充检测` : '趋势判断：暂无硬度数据');
  svg.innerHTML=`<rect x="${p.left}" y="${p.top}" width="${width-p.left-p.right}" height="${height-p.top-p.bottom}" rx="6" fill="var(--chart-panel)" stroke="var(--chart-panel-stroke)"/><text x="${p.left}" y="18" fill="var(--chart-title)" font-size="14" font-weight="700">硬度趋势预测（HB）</text><text x="${p.left}" y="34" fill="var(--chart-label)" font-size="11">${hardnessVerdict}</text><path d="${path}" fill="none" stroke="var(--chart-orange)" stroke-width="3"/>${points.map(x=>`<circle cx="${xs(x.year)}" cy="${ys(x.value)}" r="5" fill="var(--chart-dot-fill)" stroke="var(--chart-orange)" stroke-width="2"><title>${x.date} ${x.value}HB</title></circle>`).join('')}<line x1="${p.left}" y1="${ys(points[points.length-1].value)}" x2="${width-p.right}" y2="${ys(points[points.length-1].value)}" stroke="var(--chart-orange)" stroke-opacity="0.25" stroke-dasharray="5 5"/><text x="${p.left-8}" y="${p.top+4}" text-anchor="end" fill="var(--chart-label)" font-size="11">${max.toFixed(0)}</text><text x="${p.left-8}" y="${height-p.bottom+4}" text-anchor="end" fill="var(--chart-label)" font-size="11">${min.toFixed(0)}</text>`;
  for(let year = Math.ceil(minY); year <= maxY; year++) svg.innerHTML += `<text x="${xs(year)}" y="${height-12}" text-anchor="middle" fill="var(--chart-label)" font-size="11">${year}</text>`;
  if(signal.hardnessForecast) {
    const y0 = points[points.length - 1].year;
    const v0 = points[points.length - 1].value;
    const fp = Array.isArray(signal.hardnessForecast.points) && signal.hardnessForecast.points.length
      ? signal.hardnessForecast.points
      : [{ year: y0 + 1, val: signal.hardnessForecast.oneYear, low: signal.hardnessForecast.oneYear, high: signal.hardnessForecast.oneYear },
         { year: y0 + 2, val: Math.round((signal.hardnessForecast.oneYear + signal.hardnessForecast.threeYear) / 2), low: 0, high: 0 },
         { year: y0 + 3, val: signal.hardnessForecast.threeYear, low: signal.hardnessForecast.threeYear, high: signal.hardnessForecast.threeYear }];
    /* 不确定性区间带：由实测残差(MAD)外推，随时间展宽 */
    const bandTop = [{ x: xs(y0), y: ys(v0) }].concat(fp.map(pt => ({ x: xs(pt.year), y: ys(pt.high) })));
    const bandBottom = [{ x: xs(y0), y: ys(v0) }].concat(fp.map(pt => ({ x: xs(pt.year), y: ys(pt.low) }))).reverse();
    const bandPoints = bandTop.concat(bandBottom).map(pt => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    const pathD = [{ x: xs(y0), y: ys(v0) }].concat(fp.map(pt => ({ x: xs(pt.year), y: ys(pt.val) })))
      .map((pt, i) => `${i ? 'L' : 'M'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(' ');
    svg.innerHTML += `<polygon points="${bandPoints}" fill="var(--chart-violet)" fill-opacity="0.13" stroke="none"/>` +
      `<path d="${pathD}" fill="none" stroke="var(--chart-violet)" stroke-width="3" stroke-dasharray="8 5"/>` +
      fp.map((pt, i) => `<circle cx="${xs(pt.year)}" cy="${ys(pt.val)}" r="4" fill="var(--chart-violet)"><title>${(pt.year - y0).toFixed(0)}年后预测 ${pt.val} HB${pt.low !== pt.high ? `（区间 ${pt.low}~${pt.high}）` : ''}</title></circle>` +
        `<text x="${xs(pt.year)}" y="${ys(pt.val) - 10}" text-anchor="middle" fill="var(--chart-violet)" font-size="10">${(pt.year - y0).toFixed(0)}年 ${pt.val}</text>`).join('') +
      `<text x="${xs(y0) + 6}" y="${ys(v0) + 16}" fill="var(--chart-violet)" font-size="10">┄ 预测（带=不确定性区间）</text>`;
  }
  if(materialRef && Number.isFinite(ys(materialRef.high)) && Number.isFinite(ys(materialRef.low))) {
    const yTop = ys(materialRef.high), yBottom = ys(materialRef.low);
    if(yTop < height - p.bottom && yBottom > p.top) {
      const clipTop = Math.max(p.top, yTop), clipBottom = Math.min(height - p.bottom, yBottom);
      svg.innerHTML += `<rect x="${p.left}" y="${clipTop.toFixed(1)}" width="${width - p.left - p.right}" height="${Math.max(2, clipBottom - clipTop).toFixed(1)}" fill="var(--chart-grid)" fill-opacity="0.14" stroke="var(--chart-label)" stroke-opacity="0.25" stroke-dasharray="4 4"/><text x="${width - p.right}" y="${(clipTop - 4).toFixed(1)}" text-anchor="end" fill="var(--chart-label)" font-size="10">${materialRef.label}典型 ${materialRef.low}~${materialRef.high}HB（参考）</text>`;
    }
  }

}function renderAIResults(data) {
  document.getElementById('ai-loading').style.display = 'none';
  document.getElementById('ai-results').style.display = 'block';
  document.getElementById('ai-rul').textContent = data.rulText || data.rul.toLocaleString();
  document.getElementById('ai-rate').textContent = data.rate;
  const twoYearEl = document.getElementById('ai-twoyear');
  if(twoYearEl) {
    twoYearEl.textContent = data.twoYear ? formatTwoYearText(data.twoYear) : '--';
    twoYearEl.style.color = data.twoYear?.certainlyBelow ? 'var(--danger)' : data.twoYear?.touchesThreshold ? 'var(--warn)' : 'var(--ok)';
  }
  const thresholdEl = document.getElementById('ai-threshold-detail');
  if(thresholdEl) thresholdEl.textContent = formatTheoryDetails(data.thresholdInfo);
  document.getElementById('ai-conf').textContent = data.conf;
  document.getElementById('ai-status').textContent = data.status;
  document.getElementById('ai-status').style.color = data.status === '正常' ? 'var(--ok)' : data.status === '关注' ? 'var(--warn)' : 'var(--danger)';
  const compositeEl = document.getElementById('ai-composite');
  const replacementEl = document.getElementById('ai-replacement-warning');
  if(replacementEl) { replacementEl.textContent = data.replacementWarning?.label || '无法判定更换预警'; replacementEl.style.color = data.replacementWarning?.level === 'normal' ? 'var(--ok)' : data.replacementWarning?.level === 'unknown' ? 'var(--warn)' : 'var(--danger)'; }
  if(compositeEl) {
    compositeEl.textContent = data.compositeRisk || data.status;
    compositeEl.style.color = data.compositeRisk === '正常' ? 'var(--ok)' : data.compositeRisk === '关注' ? 'var(--warn)' : 'var(--danger)';
  }
  renderAIChart(data);
  renderHardnessChart(data);
  renderThermalLifeCorrection(data, { chartAlreadyRendered: true });
  const thermalBox = document.getElementById('ai-thermal-evidence');
  if(thermalBox) thermalBox.innerHTML = window.BTTemperatureEvidence?.profileHTML(data.target) || '';
  document.getElementById('ai-report-text').textContent = data.report || '不可可靠预测';
}
function renderThermalLifeCorrection(data, options = {}) {
  const host = document.getElementById('ai-thermal-correction');
  if(!host) return;
  const corr = data?.thermalCorrection;
  if(!corr) {
    host.className = 'thermal-dual-panel is-baseline';
    host.innerHTML = '';
    return;
  }
  if(!corr.applicable) {
    host.className = 'thermal-dual-panel is-baseline';
    host.innerHTML = `<div class="thermal-dual-head"><h4>超温热暴露寿命预测修正（双轨对照） <span class="thermal-dual-badge">维持几何基线</span></h4></div><p class="thermal-dual-sub">${escapeHTML(corr.reason || '暂无确认关联的壁温测点，维持上方几何测厚基线。')}</p>`;
    return;
  }
  host.className = corr.hasOvertemp ? 'thermal-dual-panel' : 'thermal-dual-panel is-baseline';
  const badgeText = corr.hasOvertemp ? `加速修正 ×${corr.factor.toFixed(3)}（+${corr.deltaPct.toFixed(1)}%）` : '×1.000 · 维持几何基线';
  const twoYearAdj = corr.adjustedTwoYear ? formatTwoYearText(corr.adjustedTwoYear) : '--';
  const twoYearBase = data.twoYear ? formatTwoYearText(data.twoYear) : '--';
  const rulAdjText = corr.forecastAvailable ? (corr.priorBased ? `触阈年 ${corr.adjustedThresholdYear}` : `${corr.adjustedRulText} h（触阈 ${corr.adjustedThresholdYear}）`) : '待补充测厚数据';
  const rulBaseText = corr.forecastAvailable ? (corr.priorBased ? `基线 ${data.thresholdYear}` : `基线 ${data.rulText} h（触阈 ${data.thresholdYear}）`) : '基线不可可靠预测';
  const rateAdjText = corr.forecastAvailable ? corr.adjustedRateText : `速率系数 ×${corr.factor.toFixed(3)}`;
  const rateBaseText = `基线 ${data.rate || '--'}`;
  const riskAdjText = corr.forecastAvailable ? (corr.adjustedCompositeRisk || corr.adjustedStatus || data.compositeRisk || data.status) : (data.compositeRisk || data.status || '--');
  const riskBaseText = `基线 ${data.compositeRisk || data.status || '--'}`;
  const pointBrief = (corr.points || []).filter(p => p.durationMs > 0).slice(0, 3).map(p => `${p.tag}（${(p.durationMs / 3600000).toFixed(2)}h${p.isDirect ? '·直测' : '·就近'}）`).join('、');
  host.innerHTML = `
    <div class="thermal-dual-head">
      <h4>超温热暴露寿命预测修正（基线 vs 超温修正双轨对照） <span class="thermal-dual-badge">${escapeHTML(badgeText)}</span></h4>
      <span style="font-size:12px;color:var(--text-dim);">${escapeHTML(corr.couplingLabel || '')}${pointBrief ? ' · 超温源：' + escapeHTML(pointBrief) : ''}</span>
    </div>
    <p class="thermal-dual-sub">${escapeHTML(corr.reason)}</p>
    <div class="thermal-dual-grid">
      <div class="thermal-dual-item">
        <div class="k">超温修正减薄速率</div>
        <div class="v-adj">${escapeHTML(rateAdjText)}</div>
        <div class="v-base">${escapeHTML(rateBaseText)}</div>
      </div>
      <div class="thermal-dual-item">
        <div class="k">超温修正触阈寿命 / 年份</div>
        <div class="v-adj">${escapeHTML(rulAdjText)}</div>
        <div class="v-base">${escapeHTML(rulBaseText)}</div>
      </div>
      <div class="thermal-dual-item">
        <div class="k">超温修正两年后壁厚</div>
        <div class="v-adj" style="font-size:13.5px;">${escapeHTML(twoYearAdj)}</div>
        <div class="v-base">${escapeHTML('基线 ' + twoYearBase)}</div>
      </div>
      <div class="thermal-dual-item">
        <div class="k">超温修正综合风险</div>
        <div class="v-adj" style="color:${riskAdjText === '正常' ? 'var(--ok)' : riskAdjText === '关注' ? 'var(--warn)' : 'var(--danger)'}">${escapeHTML(riskAdjText)}</div>
        <div class="v-base">${escapeHTML(riskBaseText)}</div>
      </div>
    </div>`;
  if(!options.chartAlreadyRendered) renderAIChart(data);
}
window.renderThermalLifeCorrection = renderThermalLifeCorrection;
function renderThicknessHistoryOnly(data) {
  const svg = document.getElementById('aiChart'), points = data.history;
  const minYear = points[0].year, span = Math.max(1, points[points.length-1].year - minYear);
  const min = Math.max(0, Math.min(...points.map(p => p.val))-0.4), max = Math.max(...points.map(p => p.val))+0.4;
  const x = y => 76 + (y-minYear)/span*720, y = v => 350-(v-min)/(max-min)*260;
  svg.innerHTML = `<text x="24" y="30" fill="var(--chart-orange)" font-size="14">不可可靠预测 · 仅展示实测历史，不生成临时阈值或预测线</text><path d="${points.map((p,i) => `${i?'L':'M'} ${x(p.year)} ${y(p.val)}`).join(' ')}" fill="none" stroke="var(--chart-accent)" stroke-width="3"/>${points.map(p => `<circle cx="${x(p.year)}" cy="${y(p.val)}" r="5" fill="var(--chart-accent)"><title>${escapeHTML(p.dateStr || p.year)} ${p.val}mm</title></circle><text x="${x(p.year)}" y="380" fill="var(--chart-label)" font-size="12">${p.year}</text>`).join('')}`;
}
function renderAIChart(data) {
  if(!document.getElementById('aiChart')) return;
  if(!data || !Array.isArray(data.history) || data.history.length === 0) { document.getElementById('aiChart').innerHTML = '<text x="24" y="44" fill="var(--chart-label)" font-size="14">暂无可绘制的测厚数据</text>'; return; }
  if(!Number.isFinite(data.threshold)) { renderThicknessHistoryOnly(data); return; }
  const svg = document.getElementById('aiChart');
  svg.innerHTML = '';
  const width = 980, height = 420, padding = { top: 56, right: 230, bottom: 62, left: 76 };
  const chartW = width - padding.left - padding.right, chartH = height - padding.top - padding.bottom;
  const allPoints = [...data.history, ...data.prediction];
  const minYear = Math.floor(Math.min(...allPoints.map(p => p.year)));
  const tCorr = data.thermalCorrection && data.thermalCorrection.hasOvertemp && Array.isArray(data.thermalCorrection.adjustedPrediction) && data.thermalCorrection.adjustedPrediction.length ? data.thermalCorrection : null;
  const numericP50 = parseFloat(data.p50ThresholdYear);
  const numericP90 = parseFloat(data.thresholdYear);
  const numericThermalYear = tCorr ? parseFloat(tCorr.adjustedThresholdYear) : NaN;
  const markerYears = [numericP50, numericP90, numericThermalYear].filter(y => Number.isFinite(y) && y <= data.history[data.history.length-1].year + 12);
  const maxYear = Math.ceil(Math.max(...allPoints.map(p => p.year), ...markerYears));
  const allVals = [
    data.threshold,
    ...data.history.map(p => p.val),
    ...data.prediction.flatMap(p => [p.val, p.low, p.high, p.baseline, p.accelerated].filter(Number.isFinite)),
    ...(tCorr ? tCorr.adjustedPrediction.flatMap(p => [p.val, p.baseline, p.accelerated].filter(Number.isFinite)) : [])
  ];
  const minVal = Math.max(0, Math.min(...allVals) - 0.4);
  const maxVal = Math.max(...allVals) + 0.4;
  const xScale = (year) => padding.left + ((year - minYear) / Math.max(1, maxYear - minYear)) * chartW;
  const yScale = (val) => padding.top + chartH - ((val - minVal) / Math.max(0.1, maxVal - minVal)) * chartH;
  const plotRight = width - padding.right, plotBottom = height - padding.bottom;
  svg.innerHTML += `<defs>
    <linearGradient id="aiBand" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" style="stop-color:var(--chart-green-soft)"/><stop offset="100%" style="stop-color:var(--chart-accent-faint)"/></linearGradient>
    <linearGradient id="riskZone" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" style="stop-color:var(--chart-red-zone-1)"/><stop offset="100%" style="stop-color:var(--chart-red-zone-2)"/></linearGradient>
    <linearGradient id="panelFill" x1="0" x2="1"><stop offset="0%" style="stop-color:var(--chart-panel-1)"/><stop offset="100%" style="stop-color:var(--chart-panel-2)"/></linearGradient>
    <filter id="aiGlow"><feGaussianBlur stdDeviation="2.5" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  </defs>`;
  svg.innerHTML += `<rect x="${padding.left}" y="${padding.top}" width="${chartW}" height="${chartH}" rx="6" fill="var(--chart-panel)" stroke="var(--chart-panel-stroke)" />`;
  const threshY = yScale(data.threshold);
  svg.innerHTML += `<rect x="${padding.left}" y="${threshY}" width="${chartW}" height="${Math.max(0, plotBottom - threshY)}" fill="url(#riskZone)" />`;
  for(let i=0; i<=5; i++) {
    const y = padding.top + (chartH / 5) * i, val = maxVal - ((maxVal - minVal) / 5) * i;
    svg.innerHTML += `<line x1="${padding.left}" y1="${y}" x2="${plotRight}" y2="${y}" stroke="var(--chart-grid)" stroke-opacity="0.14" stroke-width="1" /><text x="${padding.left-12}" y="${y+4}" fill="var(--chart-label)" font-size="11" text-anchor="end">${val.toFixed(1)}</text>`;
  }
  for(let y = minYear; y <= maxYear; y++) {
    const x = xScale(y);
    svg.innerHTML += `<line x1="${x}" y1="${padding.top}" x2="${x}" y2="${plotBottom}" stroke="var(--chart-grid)" stroke-opacity="0.08" stroke-width="1" /><text x="${x}" y="${height - 22}" fill="var(--chart-label)" font-size="11" text-anchor="middle">${y}</text>`;
  }
  svg.innerHTML += `<line x1="${padding.left}" y1="${plotBottom}" x2="${plotRight}" y2="${plotBottom}" stroke="var(--chart-grid)" stroke-opacity="0.36" /><line x1="${padding.left}" y1="${padding.top}" x2="${padding.left}" y2="${plotBottom}" stroke="var(--chart-grid)" stroke-opacity="0.36" />`;
  svg.innerHTML += `<text x="${padding.left}" y="28" fill="var(--chart-title)" font-size="15" font-weight="700">壁厚减薄趋势预测</text><text x="${padding.left}" y="45" fill="var(--chart-label)" font-size="11">单位 mm · 预警阈值按材料库规格匹配</text><text x="22" y="${padding.top + 14}" fill="var(--chart-label)" font-size="11" transform="rotate(-90 22 ${padding.top + 14})">厚度 / mm</text>`;
  const bandTop = data.prediction.map(p => `${xScale(p.year)},${yScale(p.high)}`).join(' ');
  const bandBottom = [...data.prediction].reverse().map(p => `${xScale(p.year)},${yScale(p.low)}`).join(' ');
  if(data.prediction.length > 1) svg.innerHTML += `<polygon points="${bandTop} ${bandBottom}" fill="url(#aiBand)" stroke="var(--chart-green-line)" stroke-width="1" />`;
  svg.innerHTML += `<line x1="${padding.left}" y1="${threshY}" x2="${plotRight}" y2="${threshY}" stroke="var(--chart-red)" stroke-width="2.4" stroke-dasharray="10 8" stroke-linecap="butt" />`;
  svg.innerHTML += `<text x="${padding.left + 8}" y="${Math.max(padding.top + 14, threshY - 8)}" fill="var(--chart-red-soft)" font-size="11" font-weight="700">理论阈值 ${data.threshold.toFixed(2)}mm</text>`;
  const histPath = data.history.map((p, i) => `${i===0?'M':'L'} ${xScale(p.year)} ${yScale(p.val)}`).join(' ');
  svg.innerHTML += `<path d="${histPath}" fill="none" stroke="var(--chart-accent)" stroke-width="3.4" filter="url(#aiGlow)" />`;
  data.history.forEach(p => {
    const isOutlier = data.outliers?.some(o => o.dateStr === p.dateStr && o.val === p.val);
    svg.innerHTML += `<circle cx="${xScale(p.year)}" cy="${yScale(p.val)}" r="${isOutlier ? 6.5 : 5.5}" fill="var(--chart-dot-fill)" stroke="${isOutlier ? 'var(--chart-orange)' : 'var(--chart-accent)'}" stroke-width="2.5" style="cursor:pointer"><title>${p.dateStr} ${p.val}mm ${isOutlier ? '异常候选' : ''}</title></circle>`;
  });
  const lastHist = data.history[data.history.length - 1];
  const predPath = `M ${xScale(lastHist.year)} ${yScale(lastHist.val)} ` + data.prediction.map(p => `L ${xScale(p.year)} ${yScale(p.val)}`).join(' ');
  svg.innerHTML += `<path d="${predPath}" fill="none" stroke="var(--chart-green)" stroke-width="3.2" stroke-dasharray="10,6" filter="url(#aiGlow)" />`;
  data.prediction.forEach(p => svg.innerHTML += `<circle cx="${xScale(p.year)}" cy="${yScale(p.val)}" r="4.3" fill="var(--chart-green)"><title>${p.year} 最可能 ${p.val}mm；区间 ${p.low}~${p.high}mm</title></circle>`);
  for(const [key, color, label] of [['baseline','var(--chart-orange)','偏乐观情景'],['accelerated','var(--chart-red)','偏保守情景']]) {
    const points = data.prediction.filter(point => Number.isFinite(point[key]));
    if(points.length) svg.innerHTML += `<path d="M ${xScale(lastHist.year)} ${yScale(lastHist.val)} ${points.map(point => `L ${xScale(point.year)} ${yScale(point[key])}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2" stroke-dasharray="4 5"><title>${label}</title></path>`;
  }
  if(tCorr) {
    const tPts = tCorr.adjustedPrediction.filter(pt => Number.isFinite(pt.val));
    if(tPts.length) {
      const tPath = `M ${xScale(lastHist.year)} ${yScale(lastHist.val)} ` + tPts.map(pt => `L ${xScale(pt.year)} ${yScale(pt.val)}`).join(' ');
      svg.innerHTML += `<path d="${tPath}" fill="none" stroke="#e879f9" stroke-width="3" stroke-dasharray="7 4" filter="url(#aiGlow)"><title>超温修正预测轨（×${tCorr.factor.toFixed(3)}）</title></path>`;
      tPts.forEach(pt => svg.innerHTML += `<circle cx="${xScale(pt.year)}" cy="${yScale(pt.val)}" r="3.8" fill="#e879f9"><title>${pt.year} 超温修正预测 ${pt.val}mm（×${tCorr.factor.toFixed(3)}）</title></circle>`);
    }
  }
  const currentX = xScale(lastHist.year), currentY = yScale(lastHist.val);
  if(['replace','replace-soon'].includes(data.replacementWarning?.level)) svg.innerHTML += `<circle cx="${currentX}" cy="${currentY}" r="10" fill="none" stroke="var(--chart-red)" stroke-width="3"><title>${escapeHTML(data.replacementWarning.label)}</title></circle>`;
  svg.innerHTML += `<line x1="${currentX}" y1="${currentY}" x2="${currentX + 54}" y2="${currentY - 34}" stroke="var(--chart-accent)" stroke-opacity="0.48" /><rect x="${currentX + 56}" y="${currentY - 52}" width="126" height="34" rx="5" fill="var(--chart-tip-bg)" stroke="var(--chart-tip-stroke)" /><text x="${currentX + 66}" y="${currentY - 31}" fill="var(--chart-title)" font-size="11">当前 ${lastHist.val.toFixed(2)}mm</text>`;
  if(Number.isFinite(numericP50) && numericP50 <= maxYear) {
    const x = xScale(numericP50);
    svg.innerHTML += `<line x1="${x}" y1="${padding.top}" x2="${x}" y2="${plotBottom}" stroke="var(--chart-green)" stroke-opacity="0.38" stroke-width="1.5" stroke-dasharray="4,5" /><text x="${x+6}" y="${padding.top+16}" fill="var(--chart-green)" font-size="11">最可能 ${data.p50ThresholdYear}</text>`;
  }
  if(tCorr && Number.isFinite(numericThermalYear) && numericThermalYear <= maxYear) {
    const tx = xScale(numericThermalYear);
    svg.innerHTML += `<line x1="${tx}" y1="${padding.top}" x2="${tx}" y2="${plotBottom}" stroke="#e879f9" stroke-opacity="0.82" stroke-width="2" stroke-dasharray="6,4" /><text x="${Math.max(padding.left + 6, Math.min(tx + 6, plotRight - 135))}" y="${padding.top + 32}" fill="#e879f9" font-size="11" font-weight="700">超温修正触阈 ${tCorr.adjustedThresholdYear}</text>`;
  }
  if(Number.isFinite(numericP90) && numericP90 <= maxYear) {
    const x = xScale(numericP90);
    svg.innerHTML += `<line x1="${x}" y1="${padding.top}" x2="${x}" y2="${plotBottom}" stroke="var(--chart-orange)" stroke-opacity="0.68" stroke-width="2" stroke-dasharray="7,5" /><rect x="${Math.min(x + 8, plotRight - 150)}" y="${plotBottom - 36}" width="142" height="26" rx="5" fill="var(--chart-accent-soft)" stroke="var(--chart-orange)" stroke-opacity="0.48" /><text x="${Math.min(x + 16, plotRight - 142)}" y="${plotBottom - 18}" fill="var(--chart-orange)" font-size="11" font-weight="700">偏乐观触阈估算 ${data.thresholdYear}</text>`;
  }
  const panelX = plotRight + 22;
  const panelRows = [
    ['方法', 'Theil-Sen + MAD'],
    ['风险评级', data.status],
    ['减薄速率', data.rate],
    ...(tCorr ? [['超温修正', `×${tCorr.factor.toFixed(3)} (+${tCorr.deltaPct.toFixed(1)}%)`], ['修正速率', tCorr.adjustedRateText], ['修正触阈年', tCorr.adjustedThresholdYear]] : []),
    ['预警阈值', `${data.threshold.toFixed(2)} mm`],
    ['最可能触阈年', data.p50ThresholdYear],
    ['偏乐观触阈年', data.thresholdYear],
    ['置信度', `${data.conf}%`]
  ];
  const panelH = Math.max(204, 62 + panelRows.length * 19);
  svg.innerHTML += `<rect x="${panelX}" y="${padding.top}" width="184" height="${panelH}" rx="8" fill="url(#panelFill)" stroke="var(--chart-panel-stroke)" />`;
  svg.innerHTML += `<text x="${panelX + 14}" y="${padding.top + 26}" fill="var(--chart-title)" font-size="13" font-weight="700">预测模型参数</text>`;
  panelRows.forEach((row, index) => {
    const y = padding.top + 50 + index * 19;
    const isThermalRow = row[0].includes('修正');
    svg.innerHTML += `<text x="${panelX + 14}" y="${y}" fill="${isThermalRow ? '#e879f9' : 'var(--chart-label)'}" font-size="10">${row[0]}</text><text x="${panelX + 86}" y="${y}" fill="${isThermalRow ? '#f0abfc' : 'var(--chart-title)'}" font-size="10" font-weight="700">${escapeHTML(row[1])}</text>`;
  });
  const hoverPoints = [
    ...data.history.map(p => ({ year: p.year, val: p.val, label: `${p.dateStr} · 实测 ${p.val}mm` })),
    ...data.prediction.map(p => ({ year: p.year, val: p.val, label: `${p.year} · 最可能 ${p.val}mm` }))
  ];
  const tipW = 158, tipH = 30;
  svg.innerHTML += `<g id="aiChartHover" opacity="0" pointer-events="none">
    <line y1="${padding.top}" y2="${plotBottom}" stroke="var(--chart-hover-line)" stroke-width="1" stroke-dasharray="3 3" />
    <circle r="5" fill="var(--chart-dot-fill)" stroke="var(--chart-accent-2)" stroke-width="2" filter="url(#aiGlow)" />
    <rect rx="5" ry="5" width="${tipW}" height="${tipH}" fill="var(--chart-tip-bg)" stroke="var(--chart-tip-stroke)" />
    <text id="aiChartTipText" fill="var(--chart-tip-val)" font-size="11" font-weight="700" text-anchor="middle"></text>
  </g>
  <rect id="aiChartHit" x="${padding.left}" y="${padding.top}" width="${chartW}" height="${chartH}" fill="transparent" style="cursor:crosshair" />`;
  const hover = svg.querySelector('#aiChartHover');
  const hit = svg.querySelector('#aiChartHit');
  if(hover && hit) {
    const cross = hover.querySelector('line');
    const marker = hover.querySelector('circle');
    const tipRect = hover.querySelector('rect');
    const tipText = svg.querySelector('#aiChartTipText');
    const showAt = (point) => {
      const px = xScale(point.year), py = yScale(point.val);
      cross.setAttribute('x1', px); cross.setAttribute('x2', px);
      marker.setAttribute('cx', px); marker.setAttribute('cy', py);
      let tx = px - tipW / 2;
      tx = Math.max(padding.left, Math.min(plotRight - tipW, tx));
      const ty = Math.max(padding.top + 2, py - tipH - 10);
      tipRect.setAttribute('x', tx); tipRect.setAttribute('y', ty);
      tipText.setAttribute('x', tx + tipW / 2); tipText.setAttribute('y', ty + 19);
      tipText.textContent = point.label;
      hover.setAttribute('opacity', '1');
    };
    const nearestPoint = (evt) => {
      const rect = svg.getBoundingClientRect();
      const vx = ((evt.clientX - rect.left) / rect.width) * width;
      let best = hoverPoints[0], bestD = Infinity;
      hoverPoints.forEach(p => { const d = Math.abs(xScale(p.year) - vx); if(d < bestD) { bestD = d; best = p; } });
      return best;
    };
    hit.addEventListener('mousemove', evt => showAt(nearestPoint(evt)));
    hit.addEventListener('mouseleave', () => hover.setAttribute('opacity', '0'));
    hit.addEventListener('touchstart', evt => { if(evt.touches.length) showAt(nearestPoint(evt.touches[0])); }, { passive: true });
    hit.addEventListener('touchmove', evt => { if(evt.touches.length) showAt(nearestPoint(evt.touches[0])); evt.preventDefault(); }, { passive: false });
    hit.addEventListener('touchend', () => setTimeout(() => hover.setAttribute('opacity', '0'), 1600));
  }
}
function typeWriter(elementId, text, speed = 20) { const el = document.getElementById(elementId); el.innerHTML = ''; let i = 0; const cursor = '<span class="ai-cursor"></span>'; function type() { if (i < text.length) { el.innerHTML = text.substring(0, i + 1).replace(/\n/g, '<br>') + cursor; i++; setTimeout(type, speed); } else { el.innerHTML = text.replace(/\n/g, '<br>'); } } type(); }
function generateMockAIData(target, model) { if (model === 'thickness') { return { current: 7.1, threshold: 5.5, rate: '0.085 mm/y', rul: 18500, conf: 92, status: '关注', history: [{year:2018,val:8.0},{year:2020,val:7.8},{year:2023,val:7.4},{year:2025,val:7.1}], prediction: [{year:2026,val:6.9},{year:2028,val:6.5},{year:2030,val:6.1},{year:2032,val:5.7},{year:2033,val:5.5}], report: `【AI 壁厚减薄趋势分析报告】\n对象：${target}\n模型：LSTM 时序预测网络 + 物理约束\n\n1. 趋势分析：历史数据显示该管段壁厚呈非线性减薄趋势，近3年劣化速率从 0.05mm/y 加速至 0.085mm/y，表明内壁可能存在轻微的酸性腐蚀或外壁高温氧化加剧。\n2. 寿命预测：根据当前轨迹，预计将于 2032年底 触及设计最小壁厚阈值(5.5mm)。\n3. 剩余寿命(RUL)：折算运行小时数约 18,500 小时。\n4. AI 建议：建议在下次A级检修中对该管段及同屏相邻管进行超声波测厚(UT)复测，并检查烟气侧是否存在局部冲刷磨损。若减薄速率持续>0.1mm/y，请提前列入更换计划。` }; } else { return { current: 68, threshold: 90, rate: '1.2 %/y', rul: 22000, conf: 88, status: '预警', history: [{year:2018,val:10},{year:2020,val:25},{year:2023,val:45},{year:2025,val:68}], prediction: [{year:2026,val:75},{year:2028,val:82},{year:2030,val:88},{year:2031,val:90}], report: `【AI 蠕变损伤评估报告】\n对象：${target}\n模型：Larson-Miller 参数融合神经网络\n\n1. 损伤评估：当前蠕变损伤度已达 68%，进入加速蠕变阶段(第三阶段)。金相组织可能已出现明显的碳化物球化和晶界微裂纹。\n2. 趋势预测：预计在未来 5 年内损伤度将突破 90% 的安全红线。\n3. AI 建议：立即安排现场金相复型检验，重点关注热影响区(HAZ)。建议降低该区域管段的运行壁温控制设定值 5-10℃，以延缓蠕变进程。` }; } }

const ZONES = { qdp: {title:'全大屏过热器', sys:'DPGRQ', spec:'Φ51×7 12Cr1MoVG、Φ51×7 SA-213T91', count:'6片×4小屏', desc:'位于炉膛上方，全辐射式受热面。工作条件极为恶劣，屏底外圈采用 SA-213T91 耐热钢。', params:'吸收炉膛高温辐射热 | 烟气侧易结渣 | 需重点监控夹持管状态'}, hp: {title:'后屏/屏式过热器', sys:'PSGRQ', spec:'Φ60×8 12Cr1MoVG、Φ60×8 SA-213T91、Φ60×9 12Cr1MoVG、Φ60×9 SA-213TP347H、Φ54×8.5 12Cr1MoVG、Φ54×8.5 SA-213T91、Φ54×8.5 SA-213TP347H、Φ54×9 SA-213TP347H', count:'21屏', desc:'布置于炉膛出口处，辐射对流式受热面。回路1-3及包扎管（回路13）底弯采用 TP347H，回路7-12整根 12Cr1MoVG（148M215-0）。', params:'承受炉膛出口高温烟气冲刷 | 易发生高温腐蚀 | 节距 S1=685.8'}, gg: {title:'高温过热器 (高过)', sys:'GGRQ', spec:'Φ51×9 12Cr1MoVG、Φ51×8 SA-213T91、Φ51×8 SA-213TP304H、Φ51×11 SA-213T22、Φ54×7.5 SA-213TP347H、Φ54×9 SA-213T91、Φ54×11 SA-213T22、Φ54×9 12Cr1MoVG', count:'32片', desc:'悬吊于水平烟道内，顺列顺流布置。12管圈U形绕制，暴露在最外侧的管子采用 TP304H。', params:'蒸汽温度最高区 | 烟气流向转折区 | 需防范管排晃动磨损'}, gz: {title:'高温再热器 (高再)', sys:'GZRQ', spec:'Φ60×4 12Cr1MoVG、Φ51×4 12Cr1MoVG、Φ60×4 SA-213T91、Φ60×4 SA-213TP304H、Φ60×6 SA-213T91、Φ60×5 SA-213T22、Φ51×5 SA-213T22、Φ60×5 12Cr1MoVG', count:'64片', desc:'位于水平烟道后部，7根管圈绕制。入口设有喷水减温器，控制再热汽温。', params:'带喷水减温控制 | 烟气温度开始下降 | 管间由带状机械管夹定位'}, dwgr: {title:'低温过热器 (低过)', sys:'DGRQ', spec:'Φ57×6 15CrMoG、Φ60×8.5 15CrMoG、Φ57×6 12Cr1MoVG、Φ57×8 12Cr1MoVG', count:'112排', desc:'布置于尾部竖井前烟道，顺列逆流布置。水平段分4组，留有检修空间。', params:'入口烟温 876.6℃ | 出口烟温 382.7℃ | 压降 -0.3kPa | 易积灰'}, dwzr: {title:'低温再热器 (低再)', sys:'DZRQ', spec:'Φ63.5×4 SA-210C、Φ63.5×4 15CrMoG、Φ63.5×4 12Cr1MoVG、Φ63.5×6 SA-210C、Φ63.5×6 15CrMoG', count:'112片+56片', desc:'布置于尾部竖井后烟道，与低过并列。水平段5组，垂直段每2排并1排。', params:'入口烟温 840.3℃ | 出口烟温 349.4℃ | 压降 -0.2kPa | 支撑块承重'}, scr: {title:'SCR 脱硝反应器', sys:'SCR', spec:'氨注射栅格 + 催化剂', count:'A/B侧', desc:'位于尾部烟道下方，喷氨格栅将氨气与烟气均匀混合，通过催化剂还原 NOx。', params:'入口NOx ~278 mg/Nm³ | 出口NOx 25.1 mg/Nm³ | 脱硝效率 99.9% | 氨逃逸 <3ppm'}, smq: {title:'省煤器', sys:'SMQ', spec:'Φ51×6 SA-210C、Φ60×9 SA-210C、Φ159×18 20G', count:'124排×3圈+吊挂管112根', desc:'分上、下两级串联布置于烟气挡板之后的下行竖井内，利用尾部烟气余热加热锅炉给水，降低排烟温度。', params:'上/下两级分级串联 | 烟温 287.5℃ → 289.0℃ | 易发生低温腐蚀与飞灰磨损'} };
function showZone(z) { const info = ZONES[z]; const el = document.getElementById('zoneDetail'); el.style.display = 'block'; el.innerHTML = `<div class="card-title"><span class="badge badge-ww">${info.sys}</span> ${info.title}</div><div class="info-grid"><div class="info-item"><div class="k">规格/材质</div><div class="v">${info.spec}</div></div><div class="info-item"><div class="k">数量/规模</div><div class="v">${info.count}</div></div><div class="info-item" style="grid-column:span 2;"><div class="k">湛江#1机组 实时运行参数</div><div class="v" style="font-size:13px; color:var(--warn);">${info.params}</div></div><div class="info-item" style="grid-column:span 2;"><div class="k">工艺与防磨防爆描述</div><div class="v" style="font-size:12px;">${info.desc}</div></div></div>`; el.scrollIntoView({behavior:'smooth', block:'nearest'}); }

// ========== AI 数据助手桥接（assistant-v1.js 复用，不得改变既有行为） ==========
const ASSISTANT_EDIT_FIELDS = ['date', 'code', 'type', 'desc', 'thickness', 'hardness', 'spec', 'material'];
const ASSISTANT_EDIT_FIELD_LABELS = { date: '日期', code: '管段编码', type: '事件类型', desc: '描述', thickness: '厚度', hardness: '硬度', spec: '规格', material: '材质' };

function normalizeAssistantDateText(value) {
  const text = String(value ?? '').trim();
  if(!text) return null;
  const match = text.match(/^(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*日?$/);
  if(!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if(!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if(month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  if(date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function updateEventRecord(ts, field, value) {
  const key = String(field ?? '').trim();
  if(ASSISTANT_EDIT_FIELDS.indexOf(key) < 0) return { ok: false, error: `不支持的字段：${field || '空'}` };
  const target = userDB.events.find(record => Number(record.ts) === Number(ts));
  if(!target) return { ok: false, error: '没有找到这条记录，可能已被删除，请重新查询。' };
  let next = String(value ?? '').trim();
  if(key === 'date') {
    const normalized = normalizeAssistantDateText(next);
    if(!normalized) return { ok: false, error: '日期无法识别，请使用 YYYY-MM-DD 格式。' };
    next = normalized;
  } else if(key === 'thickness') {
    const num = Number(next);
    if(!Number.isFinite(num) || num < 0.1 || num > 100) return { ok: false, error: '厚度必须是 0.1 ~ 100 之间的数字（mm）。' };
    next = String(num);
  } else if(key === 'hardness') {
    const num = Number(next);
    if(!Number.isFinite(num) || num < 1 || num > 600) return { ok: false, error: '硬度必须是 1 ~ 600 之间的数字（HB）。' };
    next = String(num);
  } else if(key === 'code') {
    next = next.toUpperCase();
    if(!isValidTubeCodeStructure(next)) return { ok: false, error: '管段编码格式不正确，示例：2G-SLB-WB-F000-R025-Q。' };
    const boiler = getBoilerFromCode(next);
    if(boiler) target.boiler = boiler;
  } else if(!next) {
    return { ok: false, error: `${ASSISTANT_EDIT_FIELD_LABELS[key]}不能为空。` };
  }
  const before = String(target[key] ?? '');
  if(before === next) return { ok: true, unchanged: true, before, after: next, record: target };
  target[key] = next;
  saveDB();
  mlog('update', { record: target, field: key, before, after: next });
  return { ok: true, unchanged: false, before, after: next, record: target };
}

function collectAssistantSnapshot(options = {}) {
  const events = Array.isArray(userDB.events) ? userDB.events : [];
  const replacements = Array.isArray(userDB.replacements) ? userDB.replacements : [];
  let materialLibrary = [];
  try { materialLibrary = cachedTubeData('material-library', () => getMaterialLibrary()) || []; } catch (err) { materialLibrary = []; }
  let warnings = [];
  try { warnings = collectDashboardWarnings({ limit: 500 }) || []; } catch (err) { warnings = []; }
  let overdueRows = [];
  try {
    const year = Number(document.getElementById('maintenanceCycleStart')?.value) || new Date().getFullYear();
    overdueRows = buildMaintenanceOverdueRows(year, 'all') || [];
  } catch (err) { overdueRows = []; }
  let retiredCodes = [];
  try { retiredCodes = [...collectRetiredTubeCodes()]; } catch (err) { retiredCodes = []; }
  const snapshot = {
    events,
    replacements,
    materialLibrary,
    matrix: Array.isArray(matrix) ? matrix : [],
    retiredCodes,
    warnings,
    overdueRows,
    ledgerRows: [],
    role: getAssistantRole(),
    session: currentAuthSession || null,
    now: new Date().toISOString()
  };
  if(options.withLedger) {
    try { snapshot.ledgerRows = getGeneratedTubeLedgerRows(options.boiler || 'all') || []; } catch (err) { snapshot.ledgerRows = []; }
  }
  return snapshot;
}

function getAssistantRole() {
  try {
    const forced = new URLSearchParams(location.search || '').get('assistantRole');
    if(forced === 'viewer' || forced === 'editor' || forced === 'admin') return forced;
  } catch (err) { /* 非标准环境忽略 */ }
  const role = currentAuthSession && currentAuthSession.role;
  if(role === 'admin') return 'admin';
  if(role === 'viewer') return 'viewer';
  // 已登录的普通账号或本地离线模式：数据都在本机，按编辑权限处理
  return 'editor';
}

// ========== 受热面设计图纸 ==========
/* 元数据与内容分离：列表/云端同步只传元数据（不含 base64），图片/PDF 按需拉取。
   旧键 boiler_design_drawings（含 data）仅作一次性迁移来源，新代码不再写入。 */
const DESIGN_DRAWINGS_META_KEY = 'boiler_design_drawings_meta';
const DESIGN_DRAWINGS_KEY = 'boiler_design_drawings';
const DRAWING_CONTENT_PREFIX = 'boiler_drawing_content:';
/* 列表卡片只有 130px 高：上传时生成 480px 缩略图单独存一个键，
   跨设备打开图纸库时每张卡只下 30–60KB，而不是整份 4MB 原图。 */
const DRAWING_THUMB_PREFIX = 'boiler_drawing_thumb:';
const DRAWING_THUMB_MAX_SIDE = 480;
const DRAWING_THUMB_QUALITY = 0.72;
const DRAWING_THUMB_DATA_RE = /^data:image\/(?:jpeg|png|webp);base64,/;
const DRAWING_MAX_BYTES = 4 * 1024 * 1024;
const DRAWING_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DRAWING_DATA_RE = /^data:(image\/(?:png|jpeg|jpg|webp)|application\/pdf);base64,[A-Za-z0-9+/=\s]+$/;
// 高温过热器12回路材质分段基准（图纸148M211-0 + 用户确认2026-10-31）。
// 每回路=入口段F00k(向下)+底部弯头+出口段F(25-k)(向上)；frontSegs沿流程(顶→底)、rearSegs沿流程(底→顶)。
// W记录对应底弯件=frontSegs末段；与 scripts/clean_boiler_film_records.py 的 GGRQ_LOOP_SEGMENTS 保持一致。
const GGRQ_LOOP_BASELINE = [
  { loop: 1, frontSegs: [['Φ54×9', '12Cr1MoVG'], ['Φ54×9', 'SA-213T91'], ['Φ54×7.5', 'SA-213TP347H']], rearSegs: [['Φ54×11', 'SA-213T91'], ['Φ54×11', 'SA-213T22']] },
  { loop: 2, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213TP304H']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 3, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213TP304H']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 4, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213TP304H']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 5, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 6, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 7, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 8, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', '12Cr1MoVG']], rearSegs: [['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91'], ['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 9, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', '12Cr1MoVG']], rearSegs: [['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91'], ['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 10, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', '12Cr1MoVG']], rearSegs: [['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91'], ['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 11, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', '12Cr1MoVG']], rearSegs: [['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91'], ['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] },
  { loop: 12, frontSegs: [['Φ51×9', '12Cr1MoVG'], ['Φ51×9', 'SA-213T91'], ['Φ51×8', 'SA-213T91']], rearSegs: [['Φ51×11', 'SA-213T91'], ['Φ51×11', 'SA-213T22']] }
];
// 屏式过热器（后屏）13回路材质分段基准（图纸148M215-0 + 用户确认2026-11-01）。
// 统一回路编号：回路k = 入口段F00k↓ + 底弯W(F00k-W) + 出口段B00k↑，每回路即一根U形管。
// 回路1外圈Φ60；回路2-3底弯TP347H；回路4-6底弯T91；回路7-12整根12Cr1MoVG（含底弯）；回路13包扎管底弯Φ54×9 TP347H。
const PSGRQ_LOOP_BASELINE = [
  { loop: 1, frontSegs: [['Φ60×8', '12Cr1MoVG'], ['Φ60×8', 'SA-213T91'], ['Φ60×9', 'SA-213TP347H']], rearSegs: [['Φ60×8', 'SA-213T91'], ['Φ60×9', '12Cr1MoVG']] },
  { loop: 2, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', 'SA-213TP347H']], rearSegs: [['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 3, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', 'SA-213TP347H']], rearSegs: [['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 4, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', 'SA-213T91']], rearSegs: [['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 5, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', 'SA-213T91']], rearSegs: [['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 6, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', 'SA-213T91']], rearSegs: [['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 7, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', '12Cr1MoVG']], rearSegs: [['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 8, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', '12Cr1MoVG']], rearSegs: [['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 9, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', '12Cr1MoVG']], rearSegs: [['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 10, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', '12Cr1MoVG']], rearSegs: [['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 11, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', '12Cr1MoVG']], rearSegs: [['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 12, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', '12Cr1MoVG']], rearSegs: [['Φ54×8.5', '12Cr1MoVG']] },
  { loop: 13, frontSegs: [['Φ54×8.5', '12Cr1MoVG'], ['Φ54×8.5', 'SA-213T91'], ['Φ54×9', 'SA-213TP347H']], rearSegs: [['Φ54×8.5', 'SA-213T91'], ['Φ54×8.5', '12Cr1MoVG']] }
];
// 全大屏过热器 14回路材质分段基准（图纸148M216-0 + 用户确认2026-11-01）。
// 每片4小屏，每小屏14回路（14根U形管，全部Φ51×7）；外三圈（回路1-3）与最内圈（回路14，夹持管外套）
// 两腿下段+底弯为SA-213T91、顶部段12Cr1MoVG；中间回路（4-13）整根12Cr1MoVG（含底弯）。
const DPGRQ_LOOP_BASELINE = [
  { loop: 1, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', 'SA-213T91'], ['Φ51×7', 'SA-213T91']], rearSegs: [['Φ51×7', 'SA-213T91'], ['Φ51×7', '12Cr1MoVG']] },
  { loop: 2, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', 'SA-213T91'], ['Φ51×7', 'SA-213T91']], rearSegs: [['Φ51×7', 'SA-213T91'], ['Φ51×7', '12Cr1MoVG']] },
  { loop: 3, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', 'SA-213T91'], ['Φ51×7', 'SA-213T91']], rearSegs: [['Φ51×7', 'SA-213T91'], ['Φ51×7', '12Cr1MoVG']] },
  { loop: 4, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 5, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 6, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 7, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 8, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 9, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 10, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 11, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 12, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 13, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', '12Cr1MoVG']], rearSegs: [['Φ51×7', '12Cr1MoVG']] },
  { loop: 14, frontSegs: [['Φ51×7', '12Cr1MoVG'], ['Φ51×7', 'SA-213T91'], ['Φ51×7', 'SA-213T91']], rearSegs: [['Φ51×7', 'SA-213T91'], ['Φ51×7', '12Cr1MoVG']] }
];
// 低温再热器 6 回路材质分段基准（图纸148M221-0 + 用户确认2026-11-05）。
// 每回路 = 一根管圈（D001~D006，自下而上）；沿蒸汽流程：水平段1~3组 → 4组 → 5组 → 出口垂直段。
// D001/D006 为外圈支撑耳板管，水平段 Φ63.5×6；D002~D005 为 Φ63.5×4；垂直段全部 Φ63.5×4 12Cr1MoVG。
const DZRQ_LOOP_BASELINE = [
  { loop: 1, tube: 'D001', outer: true, segs: [['1~3组', 'Φ63.5×6', 'SA-210C'], ['4组', 'Φ63.5×6', 'SA-210C/15CrMoG'], ['5组', 'Φ63.5×6', '15CrMoG'], ['垂直段', 'Φ63.5×4', '12Cr1MoVG']] },
  { loop: 2, tube: 'D002', outer: false, segs: [['1~3组', 'Φ63.5×4', 'SA-210C'], ['4组', 'Φ63.5×4', 'SA-210C/15CrMoG'], ['5组', 'Φ63.5×4', '15CrMoG'], ['垂直段', 'Φ63.5×4', '12Cr1MoVG']] },
  { loop: 3, tube: 'D003', outer: false, segs: [['1~3组', 'Φ63.5×4', 'SA-210C'], ['4组', 'Φ63.5×4', 'SA-210C/15CrMoG'], ['5组', 'Φ63.5×4', '15CrMoG'], ['垂直段', 'Φ63.5×4', '12Cr1MoVG']] },
  { loop: 4, tube: 'D004', outer: false, segs: [['1~3组', 'Φ63.5×4', 'SA-210C'], ['4组', 'Φ63.5×4', 'SA-210C/15CrMoG'], ['5组', 'Φ63.5×4', '15CrMoG'], ['垂直段', 'Φ63.5×4', '12Cr1MoVG']] },
  { loop: 5, tube: 'D005', outer: false, segs: [['1~3组', 'Φ63.5×4', 'SA-210C'], ['4组', 'Φ63.5×4', 'SA-210C/15CrMoG'], ['5组', 'Φ63.5×4', '15CrMoG'], ['垂直段', 'Φ63.5×4', '12Cr1MoVG']] },
  { loop: 6, tube: 'D006', outer: true, segs: [['1~3组', 'Φ63.5×6', 'SA-210C'], ['4组', 'Φ63.5×6', 'SA-210C/15CrMoG'], ['5组', 'Φ63.5×6', '15CrMoG'], ['垂直段', 'Φ63.5×4', '12Cr1MoVG']] }
];
// 低温过热器 5 回路材质分段基准（图纸148M212-0 + 材料库序号11~14 + 用户确认2026-11-06）。
// 5根管圈自下而上 D001~D005，5个回路材质规格相同；沿蒸汽流程：入口段 → 水平1~3组 → 4组 → 出口垂直段。
const DGRQ_LOOP_BASELINE = [
  { loop: 1, tube: 'D001', segs: [['入口段', 'Φ60×8.5 15CrMoG/Φ57×6 15CrMoG'], ['1~3组', 'Φ57×6 15CrMoG'], ['4组', 'Φ57×6 12Cr1MoVG'], ['垂直段', 'Φ57×8 12Cr1MoVG']] },
  { loop: 2, tube: 'D002', segs: [['入口段', 'Φ60×8.5 15CrMoG/Φ57×6 15CrMoG'], ['1~3组', 'Φ57×6 15CrMoG'], ['4组', 'Φ57×6 12Cr1MoVG'], ['垂直段', 'Φ57×8 12Cr1MoVG']] },
  { loop: 3, tube: 'D003', segs: [['入口段', 'Φ60×8.5 15CrMoG/Φ57×6 15CrMoG'], ['1~3组', 'Φ57×6 15CrMoG'], ['4组', 'Φ57×6 12Cr1MoVG'], ['垂直段', 'Φ57×8 12Cr1MoVG']] },
  { loop: 4, tube: 'D004', segs: [['入口段', 'Φ60×8.5 15CrMoG/Φ57×6 15CrMoG'], ['1~3组', 'Φ57×6 15CrMoG'], ['4组', 'Φ57×6 12Cr1MoVG'], ['垂直段', 'Φ57×8 12Cr1MoVG']] },
  { loop: 5, tube: 'D005', segs: [['入口段', 'Φ60×8.5 15CrMoG/Φ57×6 15CrMoG'], ['1~3组', 'Φ57×6 15CrMoG'], ['4组', 'Φ57×6 12Cr1MoVG'], ['垂直段', 'Φ57×8 12Cr1MoVG']] }
];
// 高温再热器 7 回路材质分段基准（图纸148M223-0 材料分界图 + 用户确认2026-11-06）。
// 写法与高过/后屏/大屏对齐：frontSegs 沿流程（顶棚外入口→底弯），末段即底弯；rearSegs 沿流程（底弯→顶棚外出口）。
// F001 外圈底弯/热段 TP304H；F002~F004 底弯 T91；F005~F007 底弯 12Cr1MoVG；顶棚外出口段统一 T22。
const GZRQ_LOOP_BASELINE = [
  { loop: 1, frontSegs: [['Φ60×5', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', 'SA-213T91'], ['Φ60×4', 'SA-213TP304H']], rearSegs: [['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] },
  { loop: 2, frontSegs: [['Φ51×5', '12Cr1MoVG'], ['Φ51×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', 'SA-213T91']], rearSegs: [['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] },
  { loop: 3, frontSegs: [['Φ51×5', '12Cr1MoVG'], ['Φ51×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', 'SA-213T91']], rearSegs: [['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] },
  { loop: 4, frontSegs: [['Φ51×5', '12Cr1MoVG'], ['Φ51×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', 'SA-213T91']], rearSegs: [['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] },
  { loop: 5, frontSegs: [['Φ51×5', '12Cr1MoVG'], ['Φ51×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG']], rearSegs: [['Φ60×4', 'SA-213T91'], ['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] },
  { loop: 6, frontSegs: [['Φ51×5', '12Cr1MoVG'], ['Φ51×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG']], rearSegs: [['Φ60×4', 'SA-213T91'], ['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] },
  { loop: 7, frontSegs: [['Φ51×5', '12Cr1MoVG'], ['Φ51×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG'], ['Φ60×4', '12Cr1MoVG']], rearSegs: [['Φ60×6', 'SA-213T91'], ['Φ60×4', 'SA-213T91'], ['Φ60×5', 'SA-213T91'], ['Φ60×5', 'SA-213T22']] }
];
// 省煤器材质分段基准（图纸148M3-0 + 用户确认2026-11-08）。写法与低过/低再对齐：逐回路一行。
// 每排三管圈＝回路1~3：蛇形管方向字母即组别（U=上组、D=下组），数字位001~003=圈号；排号L001~L124沿炉左往右（R124~R001镜像）。
// 例 1G-SMQ-SG-L001-U001-Q=上组1排1圈、1G-SMQ-SG-L001-D001-Q=下组1排1圈。
// 沿水流程：下级水平段（下组）→ 上级水平段（上组）→ 吊挂管直段；蛇形管与吊挂管之间经中间集箱Ⅰ→12根连接管（Φ159×18 20G）→2只中间集箱Ⅱ过渡，集箱不属回路管段。
// 全部碳钢无合金分界：蛇形管/吊挂管 SA-210C，进口/中间集箱 SA-106C，出口集箱与连接管 20G。
// 吊挂管编码{机组}-SMQ-SG-L001~056-F001/F002-Q（F001=前排、F002=后排，B不用；L001~056为炉左往右56个位置，R056~R001镜像，两排各56根共112根），承受低温过热器载荷。旧U/D编码废弃不迁移（2026-11-08）。
const SMQ_LOOP_BASELINE = [
  { loop: 1, tube: 'U001=上组、D001=下组', segs: [['下级水平段（下组）', 'Φ51×6', 'SA-210C'], ['上级水平段（上组）', 'Φ51×6', 'SA-210C'], ['吊挂管直段', 'Φ60×9', 'SA-210C']] },
  { loop: 2, tube: 'U002=上组、D002=下组', segs: [['下级水平段（下组）', 'Φ51×6', 'SA-210C'], ['上级水平段（上组）', 'Φ51×6', 'SA-210C'], ['吊挂管直段', 'Φ60×9', 'SA-210C']] },
  { loop: 3, tube: 'U003=上组、D003=下组', segs: [['下级水平段（下组）', 'Φ51×6', 'SA-210C'], ['上级水平段（上组）', 'Φ51×6', 'SA-210C'], ['吊挂管直段', 'Φ60×9', 'SA-210C']] }
];
// 悬挂屏回路系统配置：统一回路编号——回路k = 入口段F00k + 底弯W(F00k-W) + 出口段B00k；历史腿号由归一自动迁移。
const PLATEN_LOOP_SYSTEMS = {
  GGRQ: { loops: 12, baseline: GGRQ_LOOP_BASELINE },
  PSGRQ: { loops: 13, baseline: PSGRQ_LOOP_BASELINE },
  DPGRQ: { loops: 14, baseline: DPGRQ_LOOP_BASELINE },
  GZRQ: { loops: 7, baseline: GZRQ_LOOP_BASELINE }
};
function platenLoopForTube(sys, loopNo) {
  const cfg = PLATEN_LOOP_SYSTEMS[sys];
  if (!cfg || !Number.isFinite(loopNo) || loopNo < 1 || loopNo > cfg.loops) return null;
  return cfg.baseline.find(l => l.loop === loopNo) || null;
}
function ggrqLoopForTube(loopNo) {
  return platenLoopForTube('GGRQ', loopNo);
}
function ggrqBottomBendAttrs(loopNo) {
  const loop = ggrqLoopForTube(loopNo);
  return loop ? loop.frontSegs[loop.frontSegs.length - 1] : null;
}
// 悬挂屏回路绑定：回路k = 入口段F00k-Q + 底弯W(F00k-W) + 出口段B00k-Q 三段共用一个回路身份。
// 返回 { loop, frontCode, bendCode, rearCode, current:{front,bend,rear} }；非悬挂屏系统/管号越界返回 null。
// 只在真实页面与完整测试沙箱调用（依赖 parseTubeCode/normalizedTubeCode，隔离切片仅定义不调用）。
function platenLoopBinding(code) {
  const normalized = normalizedTubeCode(code);
  const parsed = parseTubeCode(normalized);
  if (!parsed || !parsed.tube) return null;
  const cfg = PLATEN_LOOP_SYSTEMS[parsed.sys];
  if (!cfg || parsed.tube > cfg.loops) return null;
  const loop = platenLoopForTube(parsed.sys, parsed.tube);
  if (!loop) return null;
  const padF = n => 'F' + String(n).padStart(3, '0');
  const padB = n => 'B' + String(n).padStart(3, '0');
  const segs = normalized.split('-');
  const head = segs.slice(0, segs.length - 2);   // 去掉管号段与 Q/W 部位尾，保留机组/系统/部件/空间/片与屏号
  return {
    loop: loop.loop,
    frontCode: head.concat([padF(loop.loop), 'Q']).join('-'),
    bendCode: head.concat([padF(loop.loop), 'W']).join('-'),
    rearCode: head.concat([padB(loop.loop), 'Q']).join('-'),
    current: { front: parsed.partKind === 'Q' && parsed.dir === 'F', bend: parsed.partKind === 'W', rear: parsed.partKind === 'Q' && parsed.dir === 'B' }
  };
}
function ggrqLoopBinding(code) {
  return platenLoopBinding(code);
}
// 档案页「规格材质」取值：高过W=回路底弯件（分段基准确定值+全回路分段链）；
// 高过Q=所在腿沿流程分段链（入口段顶入口→底弯、出口段底弯→顶出口，邻底弯段打标，多种规格按顺序全部列出）；
// 其次用检测记录自带的规格/材质（多批次不一致时并列；与基准链都不一致时附在链后，Q 链只比对同部位记录）；都为空时返回''，调用方退回材料库分项兜底。
function tubeSpecMaterialSummary(code, events) {
  const parsed = parseTubeCode(code);
  const pairs = [];
  (events || []).forEach(e => {
    const s = String(e.spec || '').trim(), m = String(e.material || '').trim();
    if (!s && !m) return;
    const label = [s, m].filter(Boolean).join(' ');
    if (label && pairs.indexOf(label) < 0) pairs.push(label);
  });
  if (parsed && parsed.tube) {
    const loopCfg = PLATEN_LOOP_SYSTEMS[parsed.sys];
    if (loopCfg && parsed.tube <= loopCfg.loops) {
      const loop = platenLoopForTube(parsed.sys, parsed.tube);
      if (loop && parsed.partKind === 'W') {
        const bend = loop.frontSegs[loop.frontSegs.length - 1];
        const segLabel = (seg, isBend) => seg[0] + ' ' + seg[1] + (isBend ? '【底弯】' : '');
        const chain = (loop.frontSegs.length === 1 ? [segLabel(loop.frontSegs[0], false)] : [])
          .concat(loop.frontSegs.map((seg, i) => segLabel(seg, i === loop.frontSegs.length - 1)))
          .concat(loop.rearSegs.map(seg => segLabel(seg, false)));
        let summary = '回路' + loop.loop + ' 底弯段 ' + bend[0] + ' ' + bend[1];
        if (pairs.length && pairs.indexOf(bend[0] + ' ' + bend[1]) < 0) summary += '；检测记录：' + pairs.join('、');
        return summary + '（全回路：' + chain.join(' → ') + '）';
      }
      if (loop && parsed.partKind === 'Q') {
        const padNo = String(parsed.tube).padStart(3, '0');
        const isFront = parsed.dir === 'F';
        /* 入口直管独立展示；单段基准表示直管与底弯同材质，仍保留入口规格材质。 */
        const straightSegs = loop.frontSegs.slice(0, -1);
        const legSegs = isFront ? (straightSegs.length ? straightSegs : [loop.frontSegs[0]]) : loop.rearSegs;
        const soleWithBend = isFront && !straightSegs.length;
        const chain = legSegs.map((seg, i) => seg[0] + ' ' + seg[1]
          + (isFront && i === legSegs.length - 1 ? (soleWithBend ? '（直管与底弯同材质）' : '【底弯前】')
            : !isFront && i === 0 ? '【底弯后】' : ''))
          .join(' → ');
        const legLetter = isFront ? 'F' : 'B';
        let summary = '回路' + loop.loop + (isFront ? ' 入口段 ' + legLetter + padNo + '（顶入口→底弯）：' : ' 出口段 ' + legLetter + padNo + '（底弯→顶出口）：') + chain;
        /* 只有同部位（Q）记录的规格才与直管分段链比对；弯头(W)记录的规格属于底弯件，不混入直管链。
           部位字母直接取编码尾 [QW]，不依赖 parseTubeCode/normalizedTubeCode（本函数会被隔离切片加载） */
        const qPairs = [];
        (events || []).forEach(e => {
          const tail = String(e.code || '').trim().toUpperCase().match(/-([QW])(?:\d{1,3})?$/);
          if (tail && tail[1] !== 'Q') return;
          const s = String(e.spec || '').trim(), m = String(e.material || '').trim();
          if (!s && !m) return;
          const label = [s, m].filter(Boolean).join(' ');
          if (label && qPairs.indexOf(label) < 0) qPairs.push(label);
        });
        const chainLabels = legSegs.map(seg => seg[0] + ' ' + seg[1]);
        const unmatched = qPairs.filter(p => chainLabels.indexOf(p) < 0);
        if (unmatched.length) summary += '；检测记录：' + unmatched.join('、');
        return summary;
      }
    }
  }
  return pairs.join('、');
}
function platenLoopBaselineTable(baseline, caption, legLabel) {
  const chip = seg => '<span style="display:inline-block; background:var(--bg); border:1px solid var(--border); border-radius:4px; padding:2px 8px; font-size:11px; white-space:nowrap;">' + escapeHTML(seg[0] + ' ' + seg[1]) + '</span>';
  const bendChip = seg => '<span style="display:inline-block; background:var(--bg); border:1px solid var(--warn, #d97706); border-radius:4px; padding:2px 8px; font-size:11px; font-weight:700; white-space:nowrap;">' + escapeHTML(seg[0] + ' ' + seg[1]) + '【底弯】</span>';
  const arrow = '<span style="color:var(--text-dim); margin:0 2px;">→</span>';
  const rows = baseline.map(l => {
    // 单段基准也分别展示入口直管和底弯，不能因同材质而省略入口。
    const segs = (l.frontSegs.length === 1 ? [chip(l.frontSegs[0])] : [])
      .concat(l.frontSegs.map((seg, idx) => (idx === l.frontSegs.length - 1 ? bendChip(seg) : chip(seg))));
    l.rearSegs.forEach(seg => segs.push(chip(seg)));
    return '<tr>' +
      '<td style="padding:6px 10px; white-space:nowrap; font-weight:700;">回路' + l.loop + '</td>' +
      '<td style="padding:6px 10px; white-space:nowrap;">' + escapeHTML(legLabel ? legLabel(l) : 'F' + String(l.loop).padStart(3, '0') + '↓ + B' + String(l.loop).padStart(3, '0') + '↑') + '</td>' +
      '<td style="padding:6px 10px;">' + segs.join(arrow) + '</td>' +
      '</tr>';
  }).join('');
  return '<div style="font-weight:700; font-size:12px; margin:12px 0 6px;">' + escapeHTML(caption) + '</div>' +
    '<table style="width:100%; border-collapse:collapse; font-size:12px;">' +
    '<thead><tr style="color:var(--text-dim); text-align:left; border-bottom:1px solid var(--border);">' +
    '<th style="padding:6px 10px; font-weight:600;">回路</th><th style="padding:6px 10px; font-weight:600;">管组</th>' +
    '<th style="padding:6px 10px; font-weight:600;">沿蒸汽流程分段（入口联箱 → 底弯 → 出口联箱）</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table>';
}
function renderGGRQLoopBaseline() {
  const host = document.getElementById('ggrqLoopBaseline');
  if (!host) return;
  host.innerHTML = platenLoopBaselineTable(GGRQ_LOOP_BASELINE, '高温过热器 12 回路材质分段基准（图纸 148M211-0）') +
    platenLoopBaselineTable(PSGRQ_LOOP_BASELINE, '屏式过热器 13 回路材质分段基准（图纸 148M215-0）') +
    platenLoopBaselineTable(DPGRQ_LOOP_BASELINE, '全大屏过热器 14 回路材质分段基准（图纸 148M216-0）');
}
function tubeLoopBaselineTable(baseline, caption, flowLabel) {
  const chip = seg => '<span style="display:inline-block; background:var(--bg); border:1px solid var(--border); border-radius:4px; padding:2px 8px; font-size:11px; white-space:nowrap;">' + escapeHTML(seg.filter(Boolean).join(' ')) + '</span>';
  const arrow = '<span style="color:var(--text-dim); margin:0 2px;">→</span>';
  const rows = baseline.map(l => '<tr>' +
    '<td style="padding:6px 10px; white-space:nowrap; font-weight:700;">回路' + l.loop + '</td>' +
    '<td style="padding:6px 10px; white-space:nowrap;">' + escapeHTML(l.tube + (l.outer ? '（外圈/支撑耳板管）' : '')) + '</td>' +
    '<td style="padding:6px 10px;">' + l.segs.map(chip).join(arrow) + '</td>' +
    '</tr>').join('');
  return '<div style="font-weight:700; font-size:12px; margin:12px 0 6px;">' + escapeHTML(caption) + '</div>' +
    '<table style="width:100%; border-collapse:collapse; font-size:12px;">' +
    '<thead><tr style="color:var(--text-dim); text-align:left; border-bottom:1px solid var(--border);">' +
    '<th style="padding:6px 10px; font-weight:600;">回路</th><th style="padding:6px 10px; font-weight:600;">管组</th>' +
    '<th style="padding:6px 10px; font-weight:600;">' + escapeHTML(flowLabel || '沿蒸汽流程分段（入口联箱 → 出口垂直段）') + '</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table>';
}
function renderDZRQLoopBaseline() {
  const host = document.getElementById('dzrqLoopBaseline');
  if (!host) return;
  host.innerHTML = tubeLoopBaselineTable(DZRQ_LOOP_BASELINE, '低温再热器 6 回路材质分段基准（图纸 148M221-0）');
}
function renderDGRQLoopBaseline() {
  const host = document.getElementById('dgrqLoopBaseline');
  if (!host) return;
  host.innerHTML = tubeLoopBaselineTable(DGRQ_LOOP_BASELINE, '低温过热器 5 回路材质分段基准（图纸 148M212-0）');
}
function renderGZRQLoopBaseline() {
  const host = document.getElementById('gzrqLoopBaseline');
  if (!host) return;
  host.innerHTML = platenLoopBaselineTable(GZRQ_LOOP_BASELINE, '高温再热器 7 回路材质分段基准（图纸 148M223-0）');
}
function renderSMQLoopBaseline() {
  const host = document.getElementById('smqLoopBaseline');
  if (!host) return;
  host.innerHTML = tubeLoopBaselineTable(SMQ_LOOP_BASELINE, '省煤器材质分段基准（每排三管圈，图纸 148M3-0）', '沿水流程分段（进口集箱 → 吊挂管直段）');
}
let designDrawings = [];
let legacyLocalDrawings = null;
let legacyContentLoaded = false;
let drawingMetaCacheUsable = false;
try {
  const storedMeta = JSON.parse(localStorage.getItem(DESIGN_DRAWINGS_META_KEY) || 'null');
  if (Array.isArray(storedMeta)) {
    const normalized = storedMeta.map(normalizeDrawingMeta);
    drawingMetaCacheUsable = normalized.every(Boolean);
    designDrawings = normalized.filter(Boolean);
  }
} catch (err) { designDrawings = []; }
if (!drawingMetaCacheUsable) {
  // 缓存恢复/过滤产生的空列表不是删除操作；原始缓存保留，旧基线必须失效。
  cloudBaselines.delete(DESIGN_DRAWINGS_META_KEY);
  try { localStorage.removeItem('boiler_cloud_baseline:' + DESIGN_DRAWINGS_META_KEY); } catch (err) {}
}
if (!drawingMetaCacheUsable && !designDrawings.length) {
  /* 仅元数据缺失时才在启动阶段解析旧数组：旧数组可能是数 MB base64，
     每次启动都解析会阻塞主线程。其余情况由 legacyDrawingData() 在内容确实缺失时惰性解析。 */
  try {
    const legacy = JSON.parse(localStorage.getItem(DESIGN_DRAWINGS_KEY) || '[]');
    if (Array.isArray(legacy)) {
      legacyLocalDrawings = legacy.filter(d => d && typeof d === 'object' && typeof d.data === 'string');
      designDrawings = legacy.map(normalizeDrawingMeta).filter(Boolean);
    }
  } catch (err) { legacyLocalDrawings = null; }
  legacyContentLoaded = true;
}

const drawingContentCache = new Map();
const drawingContentInflight = new Map();
const drawingThumbCache = new Map();
const drawingThumbInflight = new Map();
/* 云端确认没有缩略图的历史图纸：本会话内不再重复问同一个 404 */
const drawingThumbMissing = new Set();
const drawingCloudVerified = new Set();
let drawingSyncInProgress = false;
/* 图纸内容本地持久缓存（IndexedDB）：到 Cloudflare 的跨洋 RTT 通常 0.5–3s，
   每张图纸首次下载后落到本机，刷新页面或二次打开直接命中，省掉重复往返。 */
const DRAWING_IDB_NAME = 'boiler_drawings';
const DRAWING_IDB_STORE = 'content';
let drawingIdbPromise = null;
function drawingContentDB() {
  if (drawingIdbPromise) return drawingIdbPromise;
  drawingIdbPromise = new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      const request = indexedDB.open(DRAWING_IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DRAWING_IDB_STORE)) db.createObjectStore(DRAWING_IDB_STORE, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch (err) { resolve(null); }
  });
  return drawingIdbPromise;
}
/* 同一个 IndexedDB 仓库存两类数据：原图用 id，缩略图用 'thumb:<id>' 前缀。 */
function drawingThumbCacheKey(id) { return 'thumb:' + id; }
async function readCachedDrawingValue(key) {
  const db = await drawingContentDB();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const request = db.transaction(DRAWING_IDB_STORE, 'readonly').objectStore(DRAWING_IDB_STORE).get(key);
      request.onsuccess = () => resolve(request.result && typeof request.result.data === 'string' ? request.result.data : null);
      request.onerror = () => resolve(null);
    } catch (err) { resolve(null); }
  });
}
async function writeCachedDrawingValue(key, data) {
  const db = await drawingContentDB();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(DRAWING_IDB_STORE, 'readwrite');
      tx.objectStore(DRAWING_IDB_STORE).put({ id: key, data, savedAt: Date.now() });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch (err) { resolve(false); }
  });
}
async function removeCachedDrawingValue(key) {
  const db = await drawingContentDB();
  if (!db) return;
  try { db.transaction(DRAWING_IDB_STORE, 'readwrite').objectStore(DRAWING_IDB_STORE).delete(key); }
  catch (err) { /* 缓存清理失败不影响主流程 */ }
}
async function readCachedDrawingContent(id) { return readCachedDrawingValue(id); }
async function writeCachedDrawingContent(id, data) { return writeCachedDrawingValue(id, data); }
async function removeCachedDrawingContent(id) { return removeCachedDrawingValue(id); }
async function readCachedDrawingThumbnail(id) { return readCachedDrawingValue(drawingThumbCacheKey(id)); }
async function writeCachedDrawingThumbnail(id, data) { return writeCachedDrawingValue(drawingThumbCacheKey(id), data); }
async function removeCachedDrawingThumbnail(id) { return removeCachedDrawingValue(drawingThumbCacheKey(id)); }
/* 汇总本机所有可用的图纸内容来源：内存 → IndexedDB → 旧格式数组 */
async function readAnyLocalDrawingContent(id) {
  const entry = drawingContentCache.get(id);
  if (entry && typeof entry.data === 'string' && DRAWING_DATA_RE.test(entry.data)) return entry.data;
  const cached = await readCachedDrawingContent(id);
  if (cached && DRAWING_DATA_RE.test(cached)) return cached;
  const legacy = legacyDrawingData(id);
  if (legacy && DRAWING_DATA_RE.test(legacy)) return legacy;
  return null;
}
/* 后台补传需要确认当前会话可写（避免只读账号/未登录发起无效 PUT）；测试未注入会话时由显式调用方控制。 */
function canRepairCloudDrawings() {
  if (!cloudStorageEnabled() || !canManageTubeData()) return false;
  if (!currentAuthSession || !currentAuthSession.username) return false;
  return ['user', 'editor', 'admin'].includes(String(currentAuthSession.role || 'user'));
}
/* 仅在确认缺失时用 baseUpdatedAt:null 写入；409 表示并发方刚写入。 */
async function ensureCloudDrawingAsset(key, value, probe = undefined) {
  if (probe === undefined) probe = await cloudStorageProbe(key);
  if (probe.found === true) return { ok: true, existed: true, status: probe.status };
  if (probe.found !== false) return { ok: false, probeFailed: true, status: probe.status };
  const stored = await cloudStorageWrite(key, value, { baseUpdatedAt: null });
  if (stored && stored.ok) return { ok: true, uploaded: true, status: stored.status };
  if (stored && stored.conflict) return { ok: true, existed: true, conflict: true, status: 409 };
  return { ok: false, result: stored, status: stored ? stored.status : null };
}
/* 云端内容键缺失时用本机内容条件补传；每张图纸仅在确认存在或补传成功后才记为已核对。 */
async function verifyCloudDrawingContent(id, data) {
  const outcome = await ensureCloudDrawingAsset(drawingContentKey(id), data);
  if (outcome.ok) {
    drawingCloudVerified.add(id);
    if (outcome.uploaded) console.info('[图纸] 已补传云端内容：' + id);
    return true;
  }
  return false;
}
/* 每批最多 40 张图、80 个键。只有完整且逐键匹配的响应才能确认缺失，接口 404 也属未知。 */
async function probeDrawingKeys(keys) {
  const unknown = status => new Map(keys.map(key => [key, { found: null, status }]));
  if (!keys.length) return new Map();
  try {
    const response = await fetch('/api/drawing-probes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys })
    });
    if (!response.ok) return unknown(response.status);
    const payload = await response.json();
    const pending = new Set(keys);
    const probes = new Map();
    if (payload?.error || payload?.ok === false || !Array.isArray(payload?.results) || payload.results.length !== keys.length) return unknown(null);
    for (const row of payload.results) {
      if (!row || row.error || row.ok === false || row.status !== undefined || !pending.delete(row.key)) return unknown(null);
      if (row.found === true && typeof row.updatedAt === 'string' && row.updatedAt) {
        probes.set(row.key, { found: true, updatedAt: row.updatedAt, status: 200 });
      } else if (row.found === false && row.updatedAt === null) {
        probes.set(row.key, { found: false, status: 404 });
      } else return unknown(null);
    }
    return probes;
  } catch { return unknown(null); }
}
async function* probeDrawingAssets(list, background) {
  for (let start = 0; start < list.length; start += 40) {
    const batch = [];
    const keys = new Set();
    for (const item of list.slice(start, start + 40)) {
      const id = item && item.id;
      if (!id) continue;
      const content = !background || !drawingCloudVerified.has(id);
      const thumb = item.fileType !== 'pdf' && !(background ? drawingThumbMissing : drawingThumbCache).has(id);
      if (!content && !thumb) continue;
      // 后台只核对本机有原图的条目。等待网络时不保留一批大图，确认缺失后再取。
      if (background && !await readAnyLocalDrawingContent(id)) continue;
      if (content) keys.add(drawingContentKey(id));
      if (thumb) keys.add(drawingThumbKey(id));
      batch.push({ id, content, thumb });
    }
    const probes = await probeDrawingKeys([...keys]);
    for (const { id, content, thumb } of batch) {
      if (!designDrawings.some(d => d && d.id === id)) continue;
      yield { id, probe: content ? probes.get(drawingContentKey(id)) : null,
        thumbProbe: thumb ? probes.get(drawingThumbKey(id)) : null };
    }
  }
}
/* 启动后只补传明确缺失的本机图纸，不下载云端原图。 */
let drawingRepairInProgress = false;
async function repairLocalDrawingAssets() {
  if (drawingRepairInProgress || drawingSyncInProgress) return { uploaded: 0, thumbs: 0, failed: 0 };
  if (!canRepairCloudDrawings()) return { uploaded: 0, thumbs: 0, failed: 0 };
  const list = Array.isArray(designDrawings) ? designDrawings.slice() : [];
  if (!list.length) return { uploaded: 0, thumbs: 0, failed: 0 };
  drawingRepairInProgress = true;
  let uploaded = 0;
  let thumbs = 0;
  let failed = 0;
  try {
    for await (const { id, probe, thumbProbe } of probeDrawingAssets(list, true)) {
      const error = [probe, thumbProbe].find(p => p && p.found === null);
      if (error) {
        failed += 1;
        if (error.status === 401 || error.status === 403) break;
        continue;
      }
      let localContent = null;
      if (probe?.found === false || thumbProbe?.found === false) {
        localContent = await readAnyLocalDrawingContent(id);
        if (!localContent || !designDrawings.some(d => d && d.id === id)) continue;
      }
      if (probe) {
        const res = await ensureCloudDrawingAsset(drawingContentKey(id), localContent, probe);
        if (!res.ok) {
          failed += 1;
          if (res.status === 401 || res.status === 403) break;
          continue;
        }
        drawingCloudVerified.add(id);
        if (res.uploaded) uploaded += 1;
      }
      if (thumbProbe?.found === false) {
        const cachedThumb = await readCachedDrawingThumbnail(id);
        const thumb = cachedThumb && DRAWING_THUMB_DATA_RE.test(cachedThumb)
          ? cachedThumb
          : await buildDrawingThumbnail(localContent);
        if (thumb && designDrawings.some(d => d && d.id === id)) {
          const thumbRes = await cloudStorageWrite(drawingThumbKey(id), thumb, { baseUpdatedAt: null });
          if (thumbRes && (thumbRes.ok || thumbRes.conflict)) {
            rememberDrawingThumb(id, thumb);
            writeCachedDrawingThumbnail(id, thumb).catch(() => null);
            if (thumbRes.ok) thumbs += 1;
          }
        }
      }
    }
    if (uploaded) {
      showToast('已后台补传 ' + uploaded + ' 张图纸原图到云端，其他电脑现可正常查看。', 'ok', 8000);
    }
  } finally {
    drawingRepairInProgress = false;
  }
  return { uploaded, thumbs, failed };
}
function dataUrlToObjectUrl(data, isPdf) {
  const match = String(data || '').match(/^data:([^;,]+);base64,([\s\S]+)$/);
  if (!match) return null;
  let binary;
  try { binary = atob(match[2].replace(/\s+/g, '')); } catch (err) { return null; }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const mime = isPdf ? 'application/pdf' : match[1];
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}
function normalizeDrawingMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!DRAWING_ID_RE.test(id)) return null;
  const fileType = raw.fileType === 'pdf' ? 'pdf' : raw.fileType === 'image' ? 'image' : null;
  if (!fileType) return null;
  const text = (value, max) => String(value === null || value === undefined ? '' : value).trim().slice(0, max);
  const size = Number(raw.size);
  return {
    id,
    name: text(raw.name || raw.fileName, 200),
    drawingNo: text(raw.drawingNo, 80),
    sys: text(raw.sys, 16),
    fileName: text(raw.fileName, 260),
    fileType,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    uploadedAt: text(raw.uploadedAt, 40)
  };
}
function drawingContentKey(id) { return DRAWING_CONTENT_PREFIX + id; }
let drawingContentError = '';
/* 旧格式内容兜底：本机 localStorage → 云端旧数组。仅在云端内容键不可用/损坏时触发。 */
function legacyDrawingData(id) {
  if (!legacyContentLoaded) {
    legacyContentLoaded = true;
    try {
      const legacy = JSON.parse(localStorage.getItem(DESIGN_DRAWINGS_KEY) || 'null');
      if (Array.isArray(legacy)) {
        legacyLocalDrawings = legacy.filter(d => d && typeof d === 'object' && typeof d.data === 'string');
      }
    } catch (err) { legacyLocalDrawings = null; }
  }
  if (!Array.isArray(legacyLocalDrawings)) return null;
  const item = legacyLocalDrawings.find(d => d && String(d.id || '') === String(id) && typeof d.data === 'string');
  return item ? item.data : null;
}
let remoteLegacyDrawingPromise = null;
async function remoteLegacyDrawingData(id) {
  if (!remoteLegacyDrawingPromise) {
    remoteLegacyDrawingPromise = cloudStorageRequest(DESIGN_DRAWINGS_KEY).then(response => (
      response && response.found === true && Array.isArray(response.value) ? response.value : []
    )).catch(() => []);
  }
  const list = await remoteLegacyDrawingPromise;
  const item = list.find(d => d && String(d.id || '') === String(id) && typeof d.data === 'string');
  return item ? item.data : null;
}
function dropLocalLegacyDrawing(id) {
  if (!Array.isArray(legacyLocalDrawings)) return;
  const next = legacyLocalDrawings.filter(d => !d || String(d.id || '') !== String(id));
  if (next.length === legacyLocalDrawings.length) return;
  legacyLocalDrawings = next.length ? next : null;
  try {
    if (next.length) localStorage.setItem(DESIGN_DRAWINGS_KEY, JSON.stringify(next));
    else localStorage.removeItem(DESIGN_DRAWINGS_KEY);
  } catch (err) { /* 清理失败不影响查看，下次启动继续重试 */ }
}
async function reuploadLegacyDrawingContent(id, data) {
  const outcome = await ensureCloudDrawingAsset(drawingContentKey(id), data);
  if (outcome.ok) dropLocalLegacyDrawing(id);
  return outcome.ok;
}
async function ensureDrawingContent(id, options = {}) {
  if (drawingContentCache.has(id)) return drawingContentCache.get(id);
  /* 缩略图与预载可能同时请求同一张图纸，合并为一次下载 */
  if (!options.remoteLegacy && drawingContentInflight.has(id)) return drawingContentInflight.get(id);
  const task = loadDrawingContent(id, options).finally(() => {
    if (drawingContentInflight.get(id) === task) drawingContentInflight.delete(id);
  });
  if (!options.remoteLegacy) drawingContentInflight.set(id, task);
  return task;
}
async function loadDrawingContent(id, options = {}) {
  drawingContentError = '';
  let data = null;
  let fromLegacy = false;
  let fromLocalCache = false;
  const cachedData = await readCachedDrawingContent(id);
  if (cachedData && DRAWING_DATA_RE.test(cachedData)) { data = cachedData; fromLocalCache = true; }
  if (!data) {
    const response = await cloudStorageRequest(drawingContentKey(id));
    if (response && response.found === true && typeof response.value === 'string') data = response.value;
    else if (response === null) drawingContentError = '云端内容读取失败（网络中断或服务异常）';
    else drawingContentError = '云端缺少该图纸内容';
  }
  if (!data || !DRAWING_DATA_RE.test(data)) {
    const local = legacyDrawingData(id);
    if (local && DRAWING_DATA_RE.test(local)) { data = local; fromLegacy = true; }
  }
  /* 云端旧数组可能包含全部图纸 base64（数十 MB），只在用户显式要求恢复时才下载 */
  if (options.remoteLegacy && !fromLegacy && (!data || !DRAWING_DATA_RE.test(data))) {
    const remote = await remoteLegacyDrawingData(id);
    if (remote && DRAWING_DATA_RE.test(remote)) { data = remote; fromLegacy = true; }
  }
  if (!data || !DRAWING_DATA_RE.test(data)) {
    if (!drawingContentError) drawingContentError = '内容格式不受信任';
    console.warn('[图纸] 内容无法载入：' + id + '（' + drawingContentError + '）');
    return null;
  }
  const meta = designDrawings.find(d => d.id === id);
  const isPdf = /^data:application\/pdf;base64,/i.test(data);
  /* 内容类型以实际内容为准：修复历史上传把 PDF 记成 image 的元数据，避免永久打不开 */
  if (meta && meta.fileType !== (isPdf ? 'pdf' : 'image')) {
    console.warn('[图纸] 元数据文件类型与内容不一致，已按内容修正：' + id);
    meta.fileType = isPdf ? 'pdf' : 'image';
    try { localStorage.setItem(DESIGN_DRAWINGS_META_KEY, JSON.stringify(designDrawings)); } catch (err) { /* 配额不足时仅内存生效 */ }
  }
  const entry = { data, url: dataUrlToObjectUrl(data, isPdf) };
  if (!entry.url) { drawingContentError = '内容解码失败'; return null; }
  drawingContentCache.set(id, entry);
  drawingContentError = '';
  if (!fromLocalCache) writeCachedDrawingContent(id, data).catch(() => null);
  /* 本机缓存命中也顺手核对一次云端：内容键缺失时补传，保证其他电脑能看到；失败不锁死，留给下次重试 */
  if (fromLocalCache && cloudStorageEnabled() && !drawingSyncInProgress && !drawingCloudVerified.has(id)) {
    verifyCloudDrawingContent(id, data).catch(() => null);
  }
  if (fromLegacy) {
    console.warn('[图纸] 已从旧格式缓存恢复内容，正在补传云端：' + id);
    reuploadLegacyDrawingContent(id, data).catch(() => null);
  }
  return entry;
}
function releaseDrawingContent(id) {
  const entry = drawingContentCache.get(id);
  if (entry) {
    if (entry.url) URL.revokeObjectURL(entry.url);
    drawingContentCache.delete(id);
  }
  removeCachedDrawingContent(id).catch(() => null);
}
/* ===== 缩略图链路：列表只拉小图，原图只在查看器里按需拉 ===== */
function drawingThumbKey(id) { return DRAWING_THUMB_PREFIX + id; }
/* 用 canvas 把原图缩到 480px、JPEG 0.72；一张 3MB 的图通常落到 30–60KB。
   失败（旧内核无 canvas、图片损坏、PDF）返回 null，调用方退回占位。 */
function buildDrawingThumbnail(data) {
  return new Promise(resolve => {
    if (!/^data:image\//i.test(String(data || ''))) { resolve(null); return; }
    if (typeof document === 'undefined' || typeof Image !== 'function') { resolve(null); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) { resolve(null); return; }
        const scale = Math.min(1, DRAWING_THUMB_MAX_SIDE / Math.max(width, height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const ctx = canvas.getContext && canvas.getContext('2d');
        if (!ctx) { resolve(null); return; }
        /* JPEG 没有透明通道：先铺白底，避免 PNG 透明区域发黑 */
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const thumb = canvas.toDataURL('image/jpeg', DRAWING_THUMB_QUALITY);
        resolve(DRAWING_THUMB_DATA_RE.test(thumb) ? thumb : null);
      } catch (err) { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = data;
  });
}
function rememberDrawingThumb(id, data) {
  const entry = { data, url: data };
  drawingThumbCache.set(id, entry);
  return entry;
}
async function ensureDrawingThumbnail(id) {
  if (drawingThumbCache.has(id)) return drawingThumbCache.get(id);
  if (drawingThumbMissing.has(id)) return null;
  /* 卡片渲染与预载可能同时要同一张缩略图，合并成一次请求 */
  if (drawingThumbInflight.has(id)) return drawingThumbInflight.get(id);
  const task = loadDrawingThumbnail(id).finally(() => {
    if (drawingThumbInflight.get(id) === task) drawingThumbInflight.delete(id);
  });
  drawingThumbInflight.set(id, task);
  return task;
}
async function loadDrawingThumbnail(id) {
  /* PDF 没有缩略图键：不要为此白跑一次请求 */
  const meta = designDrawings.find(d => d && d.id === id);
  if (meta && meta.fileType === 'pdf') return null;
  const cached = await readCachedDrawingThumbnail(id);
  if (cached && DRAWING_THUMB_DATA_RE.test(cached)) return rememberDrawingThumb(id, cached);
  if (!cloudStorageEnabled()) return null;
  const response = await cloudStorageRequest(drawingThumbKey(id));
  if (response && response.found === true && typeof response.value === 'string' && DRAWING_THUMB_DATA_RE.test(response.value)) {
    writeCachedDrawingThumbnail(id, response.value).catch(() => null);
    return rememberDrawingThumb(id, response.value);
  }
  /* 只有明确 404 才记下来，网络异常留给下次重试 */
  if (response && response.found === false) {
    drawingThumbMissing.add(id);
    /* 上线前的老图纸没有缩略图键：本机若已缓存原图，就地生成一张并后台回传云端（不产生下载） */
    try {
      const local = await readCachedDrawingContent(id);
      const thumb = local && DRAWING_DATA_RE.test(local) ? await buildDrawingThumbnail(local) : null;
      if (thumb) {
        drawingThumbMissing.delete(id);
        rememberDrawingThumb(id, thumb);
        writeCachedDrawingThumbnail(id, thumb).catch(() => null);
        cloudStorageWrite(drawingThumbKey(id), thumb, { baseUpdatedAt: null }).catch(() => null);
        return drawingThumbCache.get(id) || null;
      }
    } catch (err) { /* 生成失败就保持占位 */ }
  }
  return null;
}
/* 原图已经在手时（上传后、查看器载入后、手动同步时）生成并回传缩略图。 */
async function storeDrawingThumbnail(id, data) {
  const thumb = await buildDrawingThumbnail(data);
  if (!thumb) return false;
  drawingThumbMissing.delete(id);
  rememberDrawingThumb(id, thumb);
  writeCachedDrawingThumbnail(id, thumb).catch(() => null);
  if (!cloudStorageEnabled()) return false;
  const stored = await cloudStorageWrite(drawingThumbKey(id), thumb, { baseUpdatedAt: null });
  return Boolean(stored && (stored.ok || stored.conflict));
}
function releaseDrawingThumbnail(id) {
  drawingThumbCache.delete(id);
  drawingThumbMissing.delete(id);
  removeCachedDrawingThumbnail(id).catch(() => null);
}
/* 元数据落盘：本地缓存 + 云端（可等待确认）。只有云端确认成功才算“已保存到云端”。 */
async function persistDrawingMeta(options = {}) {
  const serialized = JSON.stringify(designDrawings);
  let localOk = true;
  try { localStorage.setItem(DESIGN_DRAWINGS_META_KEY, serialized); }
  catch (err) { localOk = false; }
  if (!cloudStorageEnabled()) return { ok: localOk, localOnly: true, localOk };
  if (options.defer) {
    queueCloudStorageSave(DESIGN_DRAWINGS_META_KEY, designDrawings);
    return { ok: true, localOk, deferred: true };
  }
  const result = await saveCloudValueWithMerge(DESIGN_DRAWINGS_META_KEY, designDrawings);
  return { ok: Boolean(result && result.ok), localOk, result };
}
function saveDesignDrawings() {
  persistDrawingMeta({ defer: true }).then(result => {
    if (!result.localOk) showToast('本机浏览器存储空间不足，图纸元数据已排队同步云端。', 'warn', 8000);
  }).catch(() => null);
  renderDesignDrawings();
}
function drawingThumbPlaceholder(id, label) {
  return '<div data-drawing-thumb="' + escapeHTML(id) + '" style="width:100%; height:130px; border-radius:6px 6px 0 0; display:flex; align-items:center; justify-content:center; background:var(--bg); color:var(--text-dim); font-size:12px;">' + escapeHTML(label) + '</div>';
}
function drawingThumbFallback(host, id, label) {
  const box = document.createElement('div');
  box.style.cssText = 'width:100%; height:130px; border-radius:6px 6px 0 0; display:flex; align-items:center; justify-content:center; background:var(--bg); color:var(--text-dim); font-size:12px; cursor:pointer;';
  box.textContent = label;
  box.setAttribute('data-drawing-action', 'view');
  box.setAttribute('data-drawing-id', id);
  host.replaceWith(box);
}
function renderDrawingThumbnail(host, id) {
  const meta = designDrawings.find(d => d && d.id === id);
  /* PDF 卡片只给图标：为了 130px 的缩略图去下载整份 PDF 是纯粹的带宽浪费 */
  if (meta && meta.fileType === 'pdf') { drawingThumbFallback(host, id, '<svg class="btn-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/></svg> 点击查看'); return; }
  ensureDrawingThumbnail(id).then(thumb => {
    if (!host.isConnected) return;
    /* 上线前上传的历史图纸还没有缩略图：先给占位，等用户点开查看器时再从原图补生成 */
    if (!thumb) { drawingThumbFallback(host, id, '点击查看'); return; }
    const img = document.createElement('img');
    img.src = thumb.url;
    img.alt = '';
    img.style.cssText = 'width:100%; height:130px; object-fit:cover; border-radius:6px 6px 0 0; cursor:pointer; display:block;';
    img.setAttribute('data-drawing-action', 'view');
    img.setAttribute('data-drawing-id', id);
    host.replaceWith(img);
  }).catch(() => null);
}
function bindDrawingGrid(grid) {
  if (grid.dataset.drawingBound === '1') return;
  grid.dataset.drawingBound = '1';
  grid.addEventListener('click', event => {
    const target = event.target && event.target.closest ? event.target.closest('[data-drawing-action]') : null;
    if (!target) return;
    const id = target.getAttribute('data-drawing-id');
    const action = target.getAttribute('data-drawing-action');
    if (!id) return;
    if (action === 'view') openDrawingViewer(id);
    else if (action === 'rename') renameDesignDrawing(id);
    else if (action === 'delete') deleteDesignDrawing(id);
  });
}
function observeDrawingThumbs(grid) {
  const nodes = Array.from(grid.querySelectorAll('[data-drawing-thumb]'));
  if (!nodes.length) return;
  if (typeof IntersectionObserver !== 'function') {
    nodes.forEach(node => renderDrawingThumbnail(node, node.getAttribute('data-drawing-thumb')));
    return;
  }
  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      renderDrawingThumbnail(entry.target, entry.target.getAttribute('data-drawing-thumb'));
    });
  }, { rootMargin: '200px' });
  nodes.forEach(node => observer.observe(node));
}
function designDrawingsForSys(sys) {
  return designDrawings.filter(d => !sys || d.sys === sys || !d.sys);
}
function fmtDrawingSize(bytes) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}
function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(String(e.target.result || ''));
    reader.onerror = () => reject(new Error('读取失败'));
    reader.readAsDataURL(file);
  });
}
function newDrawingId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'dw' + crypto.randomUUID().replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
  }
  /* 兼容无 randomUUID 的旧内核：仍用 CSPRNG 生成，不使用 Math.random */
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return 'dw' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
async function handleDrawingUpload(event) {
  const input = event && event.target;
  if (!canManageTubeData()) {
    showToast('当前权限为只读，不能上传图纸。', 'warn');
    if (input) input.value = '';
    return;
  }
  if (!cloudStorageEnabled()) {
    showToast('图纸内容需要云端存储；当前未连接云端，请登录后上传。', 'warn', 8000);
    if (input) input.value = '';
    return;
  }
  const files = input && input.files ? Array.from(input.files) : [];
  if (input) input.value = '';
  if (!files.length) return;
  const sys = document.getElementById('drawingSysFilter')?.value || '';
  let saved = 0;
  const failures = [];
  for (const file of files) {
    if (file.size > DRAWING_MAX_BYTES) { failures.push('「' + file.name + '」超过 4MB'); continue; }
    try {
      const data = await readFileAsDataURL(file);
      if (!DRAWING_DATA_RE.test(data)) { failures.push('「' + file.name + '」格式不受支持'); continue; }
      const fileType = /^data:application\/pdf;/i.test(data) ? 'pdf' : 'image';
      const id = newDrawingId();
      if (cloudStorageEnabled()) {
        const stored = await cloudStorageWrite(drawingContentKey(id), data, { baseUpdatedAt: null });
        if (!stored.ok) { failures.push('「' + file.name + '」内容保存失败（' + describeCloudFailure(stored) + '）'); continue; }
        /* 本地 IndexedDB 也写一份，刷新或离线查看更快 */
        writeCachedDrawingContent(id, data).catch(() => null);
        drawingCloudVerified.add(id);
        /* 缩略图失败不阻塞上传：列表会退回占位，查看器载入原图时再补一次 */
        try { await storeDrawingThumbnail(id, data); } catch (err) { /* 忽略 */ }
      }
      const meta = normalizeDrawingMeta({
        id, name: file.name.replace(/\.[^.]+$/, ''), drawingNo: '', sys,
        fileName: file.name, fileType, size: file.size,
        uploadedAt: new Date().toISOString().slice(0, 10)
      });
      if (!meta) { failures.push('「' + file.name + '」元数据不合法'); continue; }
      designDrawings.push(meta);
      const persisted = await persistDrawingMeta();
      if (!persisted.ok) {
        designDrawings = designDrawings.filter(d => d.id !== id);
        await persistDrawingMeta({ defer: true });
        failures.push('「' + file.name + '」云端保存未确认（' + describeCloudFailure(persisted.result) + '）');
        continue;
      }
      saved += 1;
    } catch (err) {
      failures.push('「' + file.name + '」' + (err && err.message ? err.message : '读取失败'));
    }
  }
  renderDesignDrawings();
  if (saved && !failures.length) showToast('已上传 ' + saved + ' 个图纸文件，内容与列表均已保存。', 'ok');
  else if (saved) showToast('已保存 ' + saved + ' 个图纸；' + failures.join('；'), 'warn', 9000);
  else if (failures.length) showToast(failures.join('；'), 'error', 9000);
}
async function deleteDesignDrawing(id) {
  if (!canManageTubeData()) { showToast('当前权限为只读，不能删除图纸。', 'warn'); return; }
  const drawing = designDrawings.find(d => d.id === id);
  if (!drawing) return;
  if (!confirm('确定删除图纸「' + (drawing.name || drawing.fileName) + '」？')) return;
  const previous = designDrawings;
  designDrawings = designDrawings.filter(d => d.id !== id);
  const persisted = await persistDrawingMeta();
  if (!persisted.ok) {
    designDrawings = previous;
    renderDesignDrawings();
    showToast('删除未同步到云端，已保留该图纸；请检查网络后重试。', 'error', 8000);
    return;
  }
  releaseDrawingContent(id);
  releaseDrawingThumbnail(id);
  cloudStorageRequest(drawingContentKey(id), 'DELETE').catch(() => null);
  cloudStorageRequest(drawingThumbKey(id), 'DELETE').catch(() => null);
  renderDesignDrawings();
  mlog('delete', { record: { id: id, name: drawing.name }, source: 'manual' });
}
function drawingSurfaceLabel(sys) {
  const rule = CODE_SYSTEMS.find(item => item.sys === sys);
  return rule ? rule.sys + ' · ' + rule.label : (sys || '通用');
}
function renderDesignDrawings() {
  if(deferViewRender('drawings')) return;
  renderGGRQLoopBaseline();
  renderDZRQLoopBaseline();
  renderDGRQLoopBaseline();
  renderGZRQLoopBaseline();
  renderSMQLoopBaseline();
  const grid = document.getElementById('drawingsGrid');
  if (!grid) return;
  const filter = document.getElementById('drawingSysFilter');
  if (filter && !filter.options.length) {
    filter.innerHTML = '<option value="">全部受热面</option>' + CODE_SYSTEMS.map(item => '<option value="' + escapeHTML(item.sys) + '">' + escapeHTML(item.sys) + ' · ' + escapeHTML(item.label) + '</option>').join('');
    filter.value = localStorage.getItem('boiler_drawings_filter') || '';
  }
  const sys = filter ? filter.value : '';
  const list = designDrawingsForSys(sys).sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  grid.innerHTML = list.length ? list.map(d => {
    const idAttr = escapeHTML(d.id);
    const thumb = d.fileType === 'image'
      ? drawingThumbPlaceholder(d.id, '加载预览…')
      : '<div style="width:100%; height:130px; border-radius:6px 6px 0 0; display:flex; align-items:center; justify-content:center; background:var(--bg); cursor:pointer; font-size:44px;" data-drawing-action="view" data-drawing-id="' + idAttr + '">📄</div>';
    return '<div class="card" style="margin:0; padding:0; overflow:hidden;">' +
      thumb +
      '<div style="padding:10px 12px;">' +
      '<div style="font-weight:700; cursor:pointer;" data-drawing-action="view" data-drawing-id="' + idAttr + '">' + escapeHTML(d.name || d.fileName) + '</div>' +
      '<div style="font-size:11px; color:var(--text-dim); margin:4px 0;">' + escapeHTML(drawingSurfaceLabel(d.sys)) + ' · ' + escapeHTML(d.drawingNo || '未填图号') + ' · ' + fmtDrawingSize(d.size) + ' · ' + escapeHTML(d.uploadedAt) + '</div>' +
      '<div style="display:flex; gap:8px; margin-top:8px;">' +
      '<button class="btn btn-outline" style="padding:3px 10px; font-size:11px;" data-drawing-action="view" data-drawing-id="' + idAttr + '">查看</button>' +
      '<button class="btn btn-outline" style="padding:3px 10px; font-size:11px;" data-drawing-action="rename" data-drawing-id="' + idAttr + '">改名/图号</button>' +
      '<button class="btn btn-outline" style="padding:3px 10px; font-size:11px; border-color:var(--danger); color:var(--danger);" data-drawing-action="delete" data-drawing-id="' + idAttr + '">删除</button>' +
      '</div></div></div>';
  }).join('') : '<div style="color:var(--text-dim); padding:20px; text-align:center;">暂无图纸。点击上方「上传图纸」导入材料分界图/总图（图片或 PDF，如 148M211-0 高温过热器材料分界图）。</div>';
  bindDrawingGrid(grid);
  observeDrawingThumbs(grid);
  setTimeout(() => prefetchDrawingThumbnails(list), 0);
}

/* 进入图纸视图后只后台预载缩略图（每张 30–60KB），把等待提前到点击之前。
   原图不再随视图预载：一个系统二三十张图就是上百 MB，改由查看器按需拉取。
   ensureDrawingThumbnail 命中 IndexedDB 时不会产生网络请求；最多 3 路并发避免抢占带宽。 */
let drawingPrefetchRun = 0;
function prefetchDrawingThumbnails(list) {
  if (!Array.isArray(list) || !list.length) return;
  const run = ++drawingPrefetchRun;
  const queue = list.map(d => d && d.id).filter(id => id && !drawingThumbCache.has(id));
  if (!queue.length) return;
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length && run === drawingPrefetchRun) {
      const id = queue[cursor++];
      try { await ensureDrawingThumbnail(id); } catch (err) { /* 预载失败不影响手动打开 */ }
    }
  };
  const workers = Math.min(3, queue.length);
  for (let i = 0; i < workers; i += 1) worker();
}
/* 手动同步：把本机图纸列表写回云端，并补齐云端缺失的内容键与缩略图键。
   明确区分「本机缺少原图」与「云端探测/写入失败（含 HTTP 状态码）」，避免掩盖真实错误。 */
async function syncDrawingsToCloud() {
  const button = document.getElementById('drawingSyncBtn');
  const statusEl = document.getElementById('drawingSyncStatus');
  const setStatus = text => { if (statusEl) statusEl.textContent = text; };
  if (!cloudStorageEnabled()) { showToast('当前是本地预览，无法同步云端。', 'warn'); return; }
  if (!canManageTubeData()) { showToast('当前权限为只读，不能同步图纸。', 'warn'); return; }
  const list = designDrawings.filter(d => d && d.id);
  if (!list.length) { showToast('本机没有图纸可同步。', 'info'); return; }
  if (button) button.disabled = true;
  drawingSyncInProgress = true;
  setStatus('正在同步图纸列表…');
  let persisted = null;
  try { persisted = await persistDrawingMeta(); } catch (err) { persisted = { ok: false }; }
  if (!persisted || !persisted.ok) {
    const detail = describeCloudFailure(persisted && persisted.result);
    setStatus('图纸列表同步失败（' + detail + '），请确认已登录且网络正常后重试。');
    showToast('图纸列表同步失败（' + detail + '）。', 'error', 9000);
    drawingSyncInProgress = false;
    if (button) button.disabled = false;
    return;
  }
  let done = 0;
  let uploaded = 0;
  let existed = 0;
  let thumbs = 0;
  const localMissing = [];
  const cloudErrors = [];
  for await (const { id, probe, thumbProbe } of probeDrawingAssets(list, false)) {
    let localContent = null;
    let contentReady = probe.found === true;
    if (contentReady) {
      existed += 1;
      drawingCloudVerified.add(id);
    } else if (probe.found === false) {
      localContent = await readAnyLocalDrawingContent(id);
      if (!designDrawings.some(d => d && d.id === id)) continue;
      if (!localContent) {
        localMissing.push(id);
      } else {
        const stored = await cloudStorageWrite(drawingContentKey(id), localContent, { baseUpdatedAt: null });
        contentReady = stored && (stored.ok || stored.conflict);
        if (contentReady) {
          if (stored.ok) uploaded += 1;
          else existed += 1;
          drawingCloudVerified.add(id);
        } else {
          cloudErrors.push(describeCloudFailure(stored));
        }
      }
    } else {
      cloudErrors.push(probe.status ? '探测失败 HTTP ' + probe.status : '探测失败（网络或响应异常）');
    }
    /* 顺手补齐缩略图：仅在云端缺失且手头有本机原图时条件写入，不为缩略图下载云端原图 */
    if (contentReady && thumbProbe?.found === false && !drawingThumbCache.has(id)) {
      const source = localContent || await readAnyLocalDrawingContent(id);
      if (source && designDrawings.some(d => d && d.id === id)) {
        try { if (await storeDrawingThumbnail(id, source)) thumbs += 1; } catch (err) { /* 忽略 */ }
      }
    }
    done += 1;
    setStatus('正在同步内容 ' + done + '/' + list.length + '…');
  }
  const errorSummary = cloudErrors.length
    ? '，云端失败 ' + cloudErrors.length + ' 张（' + [...new Set(cloudErrors)].slice(0, 2).join(' / ') + '）'
    : '';
  const summary = '同步完成：列表已保存；内容新增 ' + uploaded + ' 张，云端已存在 ' + existed + ' 张' +
    (thumbs ? '，缩略图新增 ' + thumbs + ' 张' : '') +
    (localMissing.length ? '，本机缺少内容 ' + localMissing.length + ' 张' : '') +
    errorSummary + '。';
  setStatus(summary);
  showToast(summary, cloudErrors.length ? 'error' : (localMissing.length ? 'warn' : 'ok'), 10000);
  drawingSyncInProgress = false;
  if (button) button.disabled = false;
}
function openDrawingsForSys(sys) {
  const filter = document.getElementById('drawingSysFilter');
  if (filter && sys) { filter.value = sys; localStorage.setItem('boiler_drawings_filter', sys); }
  switchView('drawings');
  renderDesignDrawings();
}
async function renameDesignDrawing(id) {
  if (!canManageTubeData()) { showToast('当前权限为只读。', 'warn'); return; }
  const drawing = designDrawings.find(d => d.id === id);
  if (!drawing) return;
  const name = prompt('图纸名称：', drawing.name || '');
  if (name === null) return;
  const drawingNo = prompt('图号（如 148M211-0）：', drawing.drawingNo || '');
  if (drawingNo === null) return;
  const before = { name: drawing.name, drawingNo: drawing.drawingNo };
  drawing.name = name.trim().slice(0, 200) || drawing.name;
  drawing.drawingNo = drawingNo.trim().slice(0, 80);
  const persisted = await persistDrawingMeta();
  if (!persisted.ok) {
    drawing.name = before.name;
    drawing.drawingNo = before.drawingNo;
    renderDesignDrawings();
    showToast('改名未同步到云端，已回滚；请检查网络后重试。', 'error', 8000);
    return;
  }
  renderDesignDrawings();
}
const DRAWING_ZOOM_MIN = 0.08;
const DRAWING_ZOOM_MAX = 8;
const DRAWING_ZOOM_STEP = 1.25;

function drawingZoomPercent() { return Math.round(drawingViewer.scale * 100) + '%'; }

function updateDrawingZoomLabel() {
  const label = document.getElementById('drawingZoomValue');
  if (label) label.textContent = drawingZoomPercent();
}

/* 按目标比例缩放；keepCenter 时保持视口中心对应的图像位置不跳动。 */
function setDrawingViewerScale(next, keepCenter = true) {
  const img = document.getElementById('drawingViewerImage');
  const stage = document.getElementById('drawingViewerStage');
  if (!img || !stage || !drawingViewer.naturalW) return;
  const scale = Math.min(DRAWING_ZOOM_MAX, Math.max(DRAWING_ZOOM_MIN, next));
  const prevW = img.offsetWidth || drawingViewer.naturalW;
  const prevH = img.offsetHeight || drawingViewer.naturalH;
  const centerX = stage.scrollLeft + stage.clientWidth / 2;
  const centerY = stage.scrollTop + stage.clientHeight / 2;
  const ratioX = prevW ? centerX / prevW : 0.5;
  const ratioY = prevH ? centerY / prevH : 0.5;
  drawingViewer.scale = scale;
  img.style.width = Math.max(1, Math.round(drawingViewer.naturalW * scale)) + 'px';
  img.style.height = 'auto';
  updateDrawingZoomLabel();
  if (!keepCenter) return;
  const nextW = img.offsetWidth || 1;
  const nextH = img.offsetHeight || 1;
  stage.scrollLeft = Math.max(0, ratioX * nextW - stage.clientWidth / 2);
  stage.scrollTop = Math.max(0, ratioY * nextH - stage.clientHeight / 2);
}

/* 适应窗口：整张图纸缩放到可视区域内并居中（小图不放大，避免糊）。 */
function fitDrawingViewer() {
  const img = document.getElementById('drawingViewerImage');
  const stage = document.getElementById('drawingViewerStage');
  if (!img || !stage) return;
  const naturalW = img.naturalWidth || drawingViewer.naturalW;
  const naturalH = img.naturalHeight || drawingViewer.naturalH;
  if (!naturalW || !naturalH) return;
  drawingViewer.naturalW = naturalW;
  drawingViewer.naturalH = naturalH;
  const availW = Math.max(120, stage.clientWidth - 16);
  const availH = Math.max(120, stage.clientHeight - 16);
  drawingViewer.fitScale = Math.min(1, availW / naturalW, availH / naturalH);
  setDrawingViewerScale(drawingViewer.fitScale, false);
  stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2);
  stage.scrollTop = Math.max(0, (stage.scrollHeight - stage.clientHeight) / 2);
}

function applyDrawingZoomAction(action) {
  if (!drawingViewer.naturalW) return;
  if (action === 'in') setDrawingViewerScale(drawingViewer.scale * DRAWING_ZOOM_STEP);
  else if (action === 'out') setDrawingViewerScale(drawingViewer.scale / DRAWING_ZOOM_STEP);
  else if (action === 'fit') fitDrawingViewer();
  else if (action === 'actual') setDrawingViewerScale(1);
}

function bindDrawingViewerStage(stage, img) {
  if (!stage || !img) return;
  stage.addEventListener('wheel', event => {
    if (!drawingViewer.naturalW) return;
    event.preventDefault();
    setDrawingViewerScale(drawingViewer.scale * (event.deltaY < 0 ? 1.12 : 1 / 1.12));
  }, { passive: false });
  stage.addEventListener('dblclick', event => {
    if (event.target !== img || !drawingViewer.naturalW) return;
    if (drawingViewer.scale > drawingViewer.fitScale * 1.05) fitDrawingViewer();
    else setDrawingViewerScale(1);
  });
  let drag = null;
  stage.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !drawingViewer.naturalW) return;
    if (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop };
    stage.classList.add('is-panning');
    try { stage.setPointerCapture(event.pointerId); } catch (err) { /* 忽略不支持指针捕获的浏览器 */ }
  });
  stage.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    stage.scrollLeft = drag.left - (event.clientX - drag.x);
    stage.scrollTop = drag.top - (event.clientY - drag.y);
  });
  const endDrag = event => {
    if (!drag || drag.id !== event.pointerId) return;
    drag = null;
    stage.classList.remove('is-panning');
    try { stage.releasePointerCapture(event.pointerId); } catch (err) { /* 同上 */ }
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
}

function drawingViewerPanel() { return document.querySelector('#dataEditModal .drawing-viewer-panel'); }
function updateDrawingFullscreenLabel() {
  const btn = document.getElementById('drawingFullscreenBtn');
  if (!btn) return;
  const panel = drawingViewerPanel();
  const active = Boolean(document.fullscreenElement) || Boolean(panel && panel.classList.contains('is-maximized'));
  btn.textContent = active ? '退出全屏' : '全屏';
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
}
function exitDrawingFullscreen() {
  const panel = drawingViewerPanel();
  if (panel) panel.classList.remove('is-maximized');
  if (document.fullscreenElement && document.exitFullscreen) {
    try { document.exitFullscreen().catch(() => {}); } catch (err) { /* 忽略 */ }
  }
}
function toggleDrawingFullscreen() {
  const panel = drawingViewerPanel();
  if (!panel) return;
  if (document.fullscreenElement || panel.classList.contains('is-maximized')) {
    exitDrawingFullscreen();
    updateDrawingFullscreenLabel();
    return;
  }
  const enterMaximized = () => {
    panel.classList.add('is-maximized');
    updateDrawingFullscreenLabel();
    requestAnimationFrame(fitDrawingViewer);
  };
  const request = panel.requestFullscreen || panel.webkitRequestFullscreen;
  if (!request) { enterMaximized(); return; }
  try {
    const result = request.call(panel);
    if (result && typeof result.then === 'function') result.then(() => {
      updateDrawingFullscreenLabel();
      requestAnimationFrame(fitDrawingViewer);
    }).catch(enterMaximized);
    else setTimeout(() => { updateDrawingFullscreenLabel(); fitDrawingViewer(); }, 0);
  } catch (err) {
    enterMaximized();
  }
}
document.addEventListener('fullscreenchange', () => {
  updateDrawingFullscreenLabel();
  if (document.getElementById('drawingViewerImage')) requestAnimationFrame(fitDrawingViewer);
});

function closeDrawingViewer() {
  closeDataEditModal();
}
async function openDrawingViewer(id, options = {}) {
  const drawing = designDrawings.find(d => d.id === id);
  if (!drawing) { showToast('未找到图纸记录。', 'warn'); return; }
  releaseDrawingViewer();
  drawingViewer.id = id;
  let isPdf = drawing.fileType === 'pdf';
  drawingViewer.isPdf = isPdf;
  const drawingZoomTools = () => isPdf ? '' :
    '<button type="button" class="drawing-viewer-tool" data-drawing-zoom="out" title="缩小" aria-label="缩小">−</button>' +
    '<span class="drawing-zoom-value" id="drawingZoomValue" aria-live="polite">100%</span>' +
    '<button type="button" class="drawing-viewer-tool" data-drawing-zoom="in" title="放大" aria-label="放大">＋</button>' +
    '<button type="button" class="drawing-viewer-tool" data-drawing-zoom="fit" title="适应窗口">适应</button>' +
    '<button type="button" class="drawing-viewer-tool" data-drawing-zoom="actual" title="原始大小">1:1</button>';
  const shell = body => openDataEditModal(
    '<div class="data-edit-panel drawing-viewer-panel" role="dialog" aria-modal="true">' +
    '<div class="data-edit-head drawing-viewer-head">' +
    '<h3 id="dataEditTitle">' + escapeHTML(drawing.name || drawing.fileName) + (drawing.drawingNo ? ' · ' + escapeHTML(drawing.drawingNo) : '') + '</h3>' +
    '<div class="drawing-viewer-tools">' + drawingZoomTools() +
    '<button type="button" class="drawing-viewer-tool" id="drawingFullscreenBtn" data-drawing-fullscreen title="全屏查看（Esc 退出）" aria-pressed="false">全屏</button>' +
    '<button type="button" class="data-edit-close" onclick="closeDrawingViewer()" aria-label="关闭">×</button>' +
    '</div>' +
    '</div>' +
    '<p class="data-edit-sub">' + escapeHTML(drawingSurfaceLabel(drawing.sys)) + ' · ' + fmtDrawingSize(drawing.size) + (isPdf ? '' : ' · 滚轮缩放 / 拖动平移 / 双击切换') + '</p>' +
    body +
    '</div>');
  shell('<p style="padding:24px; color:var(--text-dim);">正在从云端载入图纸…</p>');
  /* 原图可能有好几 MB：先用缩略图占位，缩略图本身只有几十 KB，通常一个 RTT 就到 */
  ensureDrawingThumbnail(id).then(thumb => {
    if (!thumb || drawingContentCache.has(id)) return;
    if (!document.getElementById('dataEditTitle') || document.getElementById('drawingViewerStage')) return;
    shell('<div class="drawing-viewer-stage" id="drawingViewerStage">' +
      '<img src="' + thumb.url + '" alt="" style="max-width:100%; max-height:100%; object-fit:contain; opacity:.85;">' +
      '</div>' +
      '<p style="margin:0; padding:0 24px 12px; color:var(--text-dim); font-size:12px;">正在载入原图（先看缩略图）…</p>');
  }).catch(() => null);
  const entry = await ensureDrawingContent(id, options);
  if (!entry) {
    const reason = drawingContentError ? '：' + escapeHTML(drawingContentError) : '';
    shell('<p style="padding:24px; color:var(--danger);">图纸内容无法载入' + reason + '。已尝试云端内容与本机旧格式缓存；若仍失败，请重新上传该图纸。</p>' +
      (options.remoteLegacy ? '' : '<p style="padding:0 24px 24px;"><button type="button" class="btn btn-outline" data-drawing-recover="' + escapeHTML(id) + '">尝试从云端旧格式缓存恢复（可能较慢）</button></p>'));
    return;
  }
  if (!document.getElementById('dataEditTitle')) return; /* 用户已关闭弹窗 */
  /* 文件类型以实际内容为准：兼容历史上传把 PDF 记成 image 的元数据 */
  isPdf = /^data:application\/pdf;base64,/i.test(entry.data);
  drawingViewer.isPdf = isPdf;
  /* 复用内容缓存里的 Blob URL，避免再次 atob 解码整份 base64；缓存条目由删除操作统一释放 */
  drawingViewer.url = entry.url;
  drawingViewer.ownsUrl = false;
  /* 上线前上传的图纸没有缩略图：原图既然已经在手，顺手补一张，下次进列表就快了 */
  if (!isPdf && !drawingThumbCache.has(id)) storeDrawingThumbnail(id, entry.data).catch(() => null);
  if (isPdf) {
    shell('<div class="drawing-viewer-stage drawing-viewer-stage-pdf">' +
      '<iframe src="' + entry.url + '" style="width:100%; height:100%; border:0;" title="' + escapeHTML(drawing.name) + '"></iframe>' +
      '</div>');
    return;
  }
  shell('<div class="drawing-viewer-stage" id="drawingViewerStage">' +
    '<img id="drawingViewerImage" src="' + drawingViewer.url + '" draggable="false" alt="' + escapeHTML(drawing.name) + '">' +
    '</div>');
  const stage = document.getElementById('drawingViewerStage');
  const img = document.getElementById('drawingViewerImage');
  bindDrawingViewerStage(stage, img);
  const ready = () => {
    drawingViewer.naturalW = img.naturalWidth;
    drawingViewer.naturalH = img.naturalHeight;
    requestAnimationFrame(() => { fitDrawingViewer(); img.classList.add('is-ready'); });
  };
  if (img.complete && img.naturalWidth) ready();
  else img.addEventListener('load', ready, { once: true });
}

// ========== INIT ==========
{
  const startup = prepareCloudStartup();
  bootstrapCloudStorage(startup);
  loadAuthSession(startup);
}
loadLLMConfigToForm();
initNav();
applyDemoDataToggle();
const loadModelStatus = () => { refreshLLMServerStatus(); };
if(window.requestIdleCallback) window.requestIdleCallback(loadModelStatus, { timeout: 2500 });
else window.setTimeout?.(loadModelStatus, 500);
/* 可选模块只由实际使用入口加载；保留各模块就绪后的视图刷新订阅。 */
