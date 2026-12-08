import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const startup = app.slice(0, app.indexOf('/* 所有写入'));
function load(raw) {
  let writes = 0;
  const ctx = vm.createContext({
    console: { warn() {} },
    localStorage: { getItem: () => raw, setItem() { writes++; } }
  });
  vm.runInContext(startup, ctx);
  return { db: JSON.parse(vm.runInContext('JSON.stringify(userDB)', ctx)), writes };
}

test('损坏的本机JSON不阻断主应用启动，并保留原缓存供恢复', () => {
  const result = load('{"events":[');
  assert.deepEqual(result.db, { events: [], replacements: [] });
  assert.equal(result.writes, 0, '读取失败不得把原缓存直接覆盖为空库');
});

test('合法JSON但结构错误时提供有效数组，同时保留可用记录和扩展字段', () => {
  for(const raw of ['null', '[]', '"invalid"', '42', '{"events":{},"replacements":null}']) {
    const { db } = load(raw);
    assert.ok(Array.isArray(db.events));
    assert.ok(Array.isArray(db.replacements));
  }
  const { db } = load(JSON.stringify({ events: [null, false, 'invalid', [], { code: 'SYNTHETIC' }], note: '保留字段' }));
  assert.deepEqual(db.events, [{ code: 'SYNTHETIC' }]);
  assert.deepEqual(db.replacements, []);
  assert.equal(db.note, '保留字段');
});

function functionSource(name) {
  const start = app.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  const rest = app.slice(start);
  if(rest.split('\n')[0].trimEnd().endsWith('}')) return rest.split('\n')[0];
  return rest.slice(0, /^}/m.exec(rest).index + 1);
}

function recoveryHarness(raw) {
  const store = new Map([
    ['boiler_user_db', raw], ['boiler_user_db_local_at', '2099-01-01T00:00:00Z']
  ]);
  const queued = [];
  const remote = { events: [{ ts: 1, code: 'SYNTHETIC-CLOUD-RECORD' }], replacements: [] };
  const ctx = vm.createContext({
    console: { warn() {} }, Date, Map,
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value))
    },
    LOCAL_DB_AT_KEY: 'boiler_user_db_local_at', DB_BACKUP_KEY: 'boiler_user_db_backup',
    MATERIAL_BACKUP_KEY: 'boiler_material_library_backup', DESIGN_DRAWINGS_META_KEY: 'boiler_design_drawings_meta',
    DESIGN_DRAWINGS_KEY: 'boiler_design_drawings', cloudRevisions: new Map(), cloudBaselines: new Map(), cloudMergeConflicts: new Map(),
    CLOUD_CONFLICT_KEYS: new Set(['boiler_user_db', 'boiler_material_library', 'boiler_design_drawings_meta']),
    cloudStorageEnabled: () => true,
    cloudStorageRequest: async key => key === 'boiler_user_db'
      ? { found: true, updatedAt: '2026-01-01T00:00:00Z', value: remote } : null,
    queueCloudStorageSave: (key, value) => queued.push({ key, value }),
    syncDesignDrawingsFromCloud: async () => {}, invalidateTubeViews() {}, showToast() {}, window: {}
  });
  vm.runInContext(startup + '\n' + ['parseCloudTime', 'safeParseJson', 'bootstrapCloudStorage',
    'cloudValuesEqual', 'validCloudValue', 'readCloudBaseline', 'rememberCloudBaseline', 'mergeCloudSnapshots',
    'recordCloudMergeConflict', 'readCurrentCloudSnapshot', 'cloudEventKey', 'cloudEventContentKey', 'cloudReplacementKey'].map(functionSource).join('\n'), ctx);
  return { ctx, store, queued, remote };
}

test('损坏缓存即使时间戳较新也从云端恢复，不能上传空库覆盖云端', async () => {
  for(const raw of ['{"events":[', 'null', '{"events":{},"replacements":null}',
    '{"events":[null],"replacements":[]}', '{"events":[],"replacements":[]}bad']) {
    const h = recoveryHarness(raw);
    await h.ctx.bootstrapCloudStorage();
    assert.equal(h.queued.length, 0, '损坏本机缓存不得视为较新的有效版本上传');
    assert.deepEqual(JSON.parse(h.store.get('boiler_user_db')), h.remote);
    const backup = JSON.parse(h.store.get('boiler_user_db_backup'));
    assert.equal(backup.raw, raw, '云端恢复前备份损坏缓存的原始内容');
  }
});

test('有效本机独立记录与云端记录合并后排队上传', async () => {
  const local = { events: [{ ts: 2, code: 'SYNTHETIC-LOCAL-RECORD' }], replacements: [] };
  const h = recoveryHarness(JSON.stringify(local));
  await h.ctx.bootstrapCloudStorage();
  assert.equal(h.queued.length, 1);
  const merged = { events: [...local.events, ...h.remote.events], replacements: [] };
  assert.deepEqual(JSON.parse(JSON.stringify(h.queued[0].value)), merged);
  assert.deepEqual(JSON.parse(h.store.get('boiler_user_db')), merged);
});
