import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
const event = (id, extra = {}) => ({ sourceId: id, ts: id.length, code: 'SYNTHETIC-' + id,
  date: '2026-01-01', desc: '合成验收记录', ...extra });
const db = events => ({ events, replacements: [] });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function harness({ local = db([]), remote = db([]), localAt = '2099-01-01T00:00:00Z', store } = {}) {
  store = store || new Map();
  store.set('boiler_user_db', JSON.stringify(local));
  store.set('boiler_user_db_local_at', localAt);
  let shared = copy(remote), revision = 'v1';
  const writes = [], toasts = [];
  const clock = { textContent: '' };
  const ctx = vm.createContext({
    console, URLSearchParams, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) },
    location: { protocol: 'https:', host: 'synthetic.example', origin: 'https://synthetic.example', hash: '', search: '' },
    document: { getElementById: id => id === 'clock' ? clock : null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
    window: {}, alert() {}, confirm: () => true,
    fetch: async (url, init = {}) => {
      const key = decodeURIComponent(String(url).split('/').at(-1));
      if(!init.method || init.method === 'GET') return new Response(JSON.stringify(key === 'boiler_user_db'
        ? { found: true, value: copy(shared), updatedAt: revision } : { found: false }));
      const body = JSON.parse(init.body);
      if(key !== 'boiler_user_db') return new Response(JSON.stringify({ ok: true, updatedAt: 'other-v1' }));
      writes.push(copy(body));
      if(body.baseUpdatedAt !== revision) return new Response(JSON.stringify({ error: 'conflict', updatedAt: revision }), { status: 409 });
      shared = copy(body.value); revision = 'v' + (Number(revision.slice(1)) + 1);
      return new Response(JSON.stringify({ ok: true, updatedAt: revision }));
    }
  });
  vm.runInContext(app.slice(0, app.indexOf('// ========== INIT ==========')), ctx);
  ctx.invalidateTubeViews = () => {};
  ctx.invalidateViews = () => {};
  ctx.renderDesignDrawings = () => {};
  ctx.showToast = (message, tone) => toasts.push({ message, tone });
  const run = code => vm.runInContext(code, ctx);
  return { ctx, store, writes, toasts, run, local: () => copy(run('userDB')), remote: () => copy(shared),
    editLocal(value) { ctx.__nextDB = copy(value); run('userDB = __nextDB'); store.set('boiler_user_db', JSON.stringify(value)); },
    editRemote(value) { shared = copy(value); revision = 'v' + (Number(revision.slice(1)) + 1); }
  };
}

const userKey = 'boiler_user_db';
const materialKey = 'boiler_material_library';
const drawingKey = 'boiler_design_drawings_meta';
const v1 = '2026-11-05T00:00:00.001Z', v2 = '2026-11-05T00:00:00.002Z';
const unchanged = (key, updatedAt = v1) => ({ found: true, key, updatedAt, notModified: true });
const tick = () => new Promise(setImmediate);

function returningClient() {
  const local = db([event('BASE')]);
  const store = new Map();
  const versions = { boiler_design_drawings: null };
  for(const [key, value] of [[userKey, local], [materialKey, []], [drawingKey, []]]) {
    const updatedAt = key === drawingKey ? null : v1;
    versions[key] = updatedAt;
    store.set(key, JSON.stringify(value));
    store.set('boiler_cloud_baseline:' + key, JSON.stringify({ version: 1, value, updatedAt }));
  }
  const h = harness({ local, store });
  const calls = [];
  const body = { session: { authenticated: true, username: 'reader', role: 'viewer' }, versions };
  h.ctx.fetch = async url => {
    calls.push(url);
    if(url === '/api/bootstrap') return Response.json(body);
    if(url === '/api/auth/session') return Response.json(body.session);
    if(url.startsWith('/api/storage/' + userKey)) return Response.json({ found: true, key: userKey, updatedAt: v2, value: db([event('NEW')]) });
    return Response.json({ found: false });
  };
  const start = () => {
    const startup = h.ctx.prepareCloudStartup();
    return Promise.all([h.ctx.bootstrapCloudStorage(startup), h.ctx.loadAuthSession(startup)]);
  };
  return { ...h, calls, body, start };
}

test('回访三份数据未变时只读一次，不重复写盘或读取缺失的旧图纸', async () => {
  const h = returningClient();
  const writes = [];
  h.ctx.localStorage.setItem = key => writes.push(key);
  await h.start();
  assert.deepEqual(h.calls, ['/api/bootstrap']);
  assert.deepEqual(writes, []);
  assert.equal(h.run('currentAuthSession.username'), 'reader');
  assert.equal(h.run('cloudRevisions.get("boiler_user_db")'), v1);
});

test('回访仅重读变更项，同版本离线编辑仍保留并排队', async () => {
  const h = returningClient();
  h.body.versions[userKey] = v2;
  await h.start();
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1], /storage\/boiler_user_db\?/);
  assert.equal(h.local().events[0].sourceId, 'NEW');
  const offline = returningClient();
  offline.editLocal(db([event('BASE'), event('OFFLINE')]));
  await offline.start();
  assert.equal(offline.local().events.length, 2);
  assert.equal(offline.run('cloudPendingValues.has("boiler_user_db")'), true);
});

test('合并校验期间清本机缓存，迟到版本不能恢复基线或触发删除', async () => {
  const h = returningClient(), delayed = deferred();
  h.ctx.fetch = () => delayed.promise;
  h.ctx.downloadBlob = () => {};
  const waiting = h.start();
  h.ctx.clearLocalData();
  delayed.resolve(Response.json(h.body));
  await waiting;
  assert.equal(h.run('readCloudBaseline("boiler_user_db")'), null);
  assert.equal(h.run('cloudPendingValues.has("boiler_user_db")'), false);
});

test('版本响应不全回退旧接口，401停止读取并回登录页', async () => {
  const h = returningClient();
  delete h.body.versions[userKey];
  await h.start();
  assert.ok(h.calls.includes('/api/auth/session'));
  assert.equal(h.local().events[0].sourceId, 'NEW');
  const denied = returningClient();
  denied.ctx.fetch = async url => { denied.calls.push(url); return new Response(null, { status: 401 }); };
  await denied.start();
  assert.deepEqual(denied.calls, ['/api/bootstrap']);
  assert.equal(denied.ctx.location.href, '/login');
});

test('核心同步先于首屏渲染启动，模型状态在浏览器空闲或延时回退时才加载', () => {
  for(const idle of [true, false]) {
    const h = harness(), calls = [];
    let scheduled;
    for(const name of ['loadLLMConfigToForm', 'initNav', 'loadAuthSession', 'bootstrapCloudStorage', 'refreshLLMServerStatus', 'applyDemoDataToggle']) {
      h.ctx[name] = () => calls.push(name);
    }
    h.ctx.window[idle ? 'requestIdleCallback' : 'setTimeout'] = (callback, options) => {
      assert.ok((idle ? options.timeout : options) > 0);
      scheduled = callback;
    };
    h.run(app.slice(app.indexOf('// ========== INIT ==========')));
    assert.equal(calls[0], 'bootstrapCloudStorage');
    assert.ok(calls.includes('initNav'));
    assert.ok(!calls.includes('refreshLLMServerStatus'));
    scheduled();
    assert.equal(calls.at(-1), 'refreshLLMServerStatus');
  }
});

test('启动先发高优先级检测请求，材料与图纸挂起不阻塞检测，材料到达再次刷新风险', async () => {
  const h = harness({ remote: db([event('READY')]) });
  const materials = deferred(), drawings = deferred(), requests = [], views = [];
  const fetch = h.ctx.fetch;
  h.ctx.fetch = async (url, init) => {
    requests.push([url, init.priority]);
    if(url.endsWith(materialKey)) return materials.promise;
    if(url.endsWith(drawingKey)) return drawings.promise;
    return fetch(url, init);
  };
  h.ctx.invalidateTubeViews = () => views.push([h.local().events.length, h.store.get(materialKey)]);
  const booting = h.ctx.bootstrapCloudStorage();
  await tick();
  assert.deepEqual(requests[0], ['/api/storage/' + userKey, 'high']);
  assert.deepEqual(views, [[1, undefined]]);
  assert.equal(h.local().events[0].sourceId, 'READY');
  const library = [{ component: '测试', material: 'T91' }];
  materials.resolve(Response.json({ found: true, value: library, updatedAt: v1 }));
  await tick();
  assert.deepEqual(views, [[1, undefined], [1, JSON.stringify(library)]]);
  drawings.resolve(Response.json({ found: true, value: [], updatedAt: v1 }));
  await booting;
  assert.equal(views.length, 2);
});

test('三业务键跨刷新按共同基线条件 GET，命中后仍提交离线增删改，基线不受本机编辑影响', async () => {
  const base = db([event('A'), event('DELETE')]);
  const local = db([event('A', { desc: '离线编辑' }), event('ADD')]);
  const store = new Map(), gets = [], puts = [];
  for(const [key, value] of [[userKey, base], [materialKey, []], [drawingKey, []]]) {
    store.set(key, JSON.stringify(value));
    store.set('boiler_cloud_baseline:' + key, JSON.stringify({ version: 1, value, updatedAt: v1 }));
  }
  const h = harness({ local, store });
  h.ctx.fetch = async (url, init) => {
    if(init.method === 'PUT') {
      puts.push(JSON.parse(init.body));
      return Response.json({ ok: true, updatedAt: v2 });
    }
    const { pathname, searchParams } = new URL(url, 'https://synthetic.example');
    const key = pathname.split('/').at(-1);
    gets.push([key, searchParams.get('ifUpdatedAt')]);
    return Response.json(unchanged(key));
  };
  let meta;
  h.ctx.syncDesignDrawingsFromCloud = async snapshot => { meta = snapshot; };
  await h.ctx.bootstrapCloudStorage();
  assert.deepEqual(gets, [userKey, materialKey, drawingKey].map(key => [key, v1]));
  assert.deepEqual(copy(meta.value), []);
  assert.deepEqual(h.local(), local);
  assert.deepEqual(copy(h.ctx.readCloudBaseline(userKey).value), base);
  await h.ctx.flushCloudStorageSave(userKey);
  assert.deepEqual(puts, [{ value: local, baseUpdatedAt: v1 }]);
  assert.equal(h.ctx.readCloudBaseline(userKey).updatedAt, v2);
});

test('缺失、结构损坏或版本无效的基线直接完整读，轻量响应不可信时仅回退一次', async () => {
  const value = db([event('ROW')]);
  const saved = { version: 1, updatedAt: v1, value };
  for(const baseline of [null, { ...saved, version: 2 }, { ...saved, value: {} }, { ...saved, updatedAt: null },
    { ...saved, updatedAt: 'invalid' }, { ...saved, updatedAt: 123 }]) {
    const h = harness();
    h.store.set('boiler_cloud_baseline:' + userKey, JSON.stringify(baseline));
    const calls = [];
    h.ctx.fetch = async url => { calls.push(url); return Response.json({ found: true, value, updatedAt: v2 }); };
    const snapshot = await h.ctx.readCurrentCloudSnapshot(userKey);
    assert.deepEqual(calls, ['/api/storage/' + userKey]);
    assert.deepEqual(copy(snapshot.value), value);
  }
  for(const invalid of [unchanged(userKey, v2), unchanged(materialKey), { found: true }, null]) {
    const h = harness();
    h.ctx.rememberCloudBaseline(userKey, db([]), v1);
    const calls = [];
    h.ctx.fetch = async url => {
      calls.push(url);
      return Response.json(calls.length === 1 ? invalid : { found: true, value, updatedAt: v2 });
    };
    const snapshot = await h.ctx.readCurrentCloudSnapshot(userKey);
    assert.deepEqual(calls, ['/api/storage/' + userKey + '?ifUpdatedAt=' + encodeURIComponent(v1), '/api/storage/' + userKey]);
    assert.deepEqual(copy(snapshot.value), value);
  }
});

test('条件 GET 版本变化直接合并完整响应，保留备份，同字段冲突停止上传', async () => {
  const base = db([event('ROW', { hardness: '180' })]);
  const local = db([{ ...base.events[0], desc: '离线' }]);
  for(const conflict of [false, true]) {
    const remote = db([{ ...base.events[0], ...(conflict ? { desc: '云端' } : { hardness: '185' }) }]);
    const h = harness({ local });
    h.ctx.rememberCloudBaseline(userKey, base, v1);
    const reads = [], writes = [];
    h.ctx.fetch = async (url, init) => {
      if(!url.includes(userKey)) return Response.json({ found: false });
      if(init.method === 'PUT') {
        writes.push(JSON.parse(init.body));
        return Response.json({ ok: true, updatedAt: '2026-11-05T00:00:00.003Z' });
      }
      reads.push(url);
      return Response.json({ found: true, key: userKey, updatedAt: v2, value: remote });
    };
    await h.ctx.bootstrapCloudStorage();
    await h.ctx.flushCloudStorageSave(userKey);
    assert.deepEqual(reads, ['/api/storage/' + userKey + '?ifUpdatedAt=' + encodeURIComponent(v1)]);
    if(conflict) {
      assert.equal(writes.length, 0);
      assert.deepEqual(h.local(), local);
      assert.deepEqual(JSON.parse(h.store.get('boiler_cloud_conflict:' + userKey)).remote, remote);
    } else {
      assert.deepEqual(JSON.parse(h.store.get('boiler_user_db_backup')).data, local);
      assert.deepEqual(writes, [{ baseUpdatedAt: v2, value: db([{ ...local.events[0], hardness: '185' }]) }]);
    }
  }
});

test('条件命中迟于并发 ACK 时以新版本重读，不回滚已确认的新增', async () => {
  const h = harness(), delay = deferred(), versions = [];
  h.ctx.rememberCloudBaseline(userKey, db([]), v1);
  h.run(`cloudRevisions.set('${userKey}', '${v1}')`);
  h.ctx.fetch = async (url, init) => {
    if(init.method === 'PUT') return Response.json({ ok: true, updatedAt: v2 });
    const version = new URL(url, 'https://synthetic.example').searchParams.get('ifUpdatedAt');
    versions.push(version);
    if(version === v1) await delay.promise;
    return Response.json(unchanged(userKey, version));
  };
  const reading = h.ctx.readCurrentCloudSnapshot(userKey);
  h.editLocal(db([event('ACK')]));
  await h.ctx.saveCloudValueWithMerge(userKey);
  delay.resolve();
  const snapshot = await reading;
  assert.deepEqual(versions, [v1, v2]);
  assert.deepEqual(copy(snapshot.value), h.local());
  snapshot.value.events.length = 0;
  assert.equal(h.ctx.readCloudBaseline(userKey).value.events.length, 1);
});

test('会话和图纸先后顺序均只修复一次，只读或元数据失败不修复', async () => {
  for(const [authFirst, role, valid] of [[true, 'user', true], [false, 'admin', true], [true, 'viewer', true], [true, 'user', false]]) {
    const h = harness();
    let repairs = 0;
    h.ctx.fetch = async () => Response.json({ username: 'synthetic', role });
    h.ctx.repairLocalDrawingAssets = async () => { repairs++; };
    h.ctx.renderDesignDrawings = () => {};
    const auth = () => h.ctx.loadAuthSession();
    const sync = () => h.run(`syncDesignDrawingsFromCloud({ found: true, value: ${valid ? '[]' : 'null'}, updatedAt: '${v1}' }, null)`);
    await (authFirst ? auth() : sync());
    assert.equal(repairs, 0);
    await (authFirst ? sync() : auth());
    await auth();
    assert.equal(repairs, valid && role !== 'viewer' ? 1 : 0);
  }
});

test('两设备离线独立新增不依赖本机时钟，启动合并后才写云端', async () => {
  for(const localAt of ['2000-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
    const h = harness({ local: db([event('LOCAL')]), remote: db([event('REMOTE')]), localAt });
    await h.ctx.bootstrapCloudStorage();
    await h.ctx.flushCloudStorageSave('boiler_user_db');
    assert.deepEqual(h.local().events.map(row => row.sourceId).sort(), ['LOCAL', 'REMOTE']);
    assert.deepEqual(h.remote().events.map(row => row.sourceId).sort(), ['LOCAL', 'REMOTE']);
  }
});

test('首次保存先读云端时也必须合并，不能用刚读取的版本直接覆盖', async () => {
  const h = harness({ local: db([event('LOCAL')]), remote: db([event('REMOTE')]) });
  const result = await h.ctx.saveCloudValueWithMerge('boiler_user_db', h.run('userDB'));
  assert.equal(result.ok, true);
  assert.deepEqual(h.remote().events.map(row => row.sourceId).sort(), ['LOCAL', 'REMOTE']);
});

test('已确认基线支持同一记录不同字段的三方合并', async () => {
  const original = event('ROW', { hardness: '180', thickness: '7.1' });
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  h.editLocal(db([{ ...original, desc: '本机补充说明' }]));
  h.editRemote(db([{ ...original, hardness: '185' }]));
  const result = await h.ctx.saveCloudValueWithMerge('boiler_user_db', h.run('userDB'));
  assert.equal(result.ok, true);
  assert.equal(h.remote().events[0].desc, '本机补充说明');
  assert.equal(h.remote().events[0].hardness, '185');
});

test('同字段双端修改保留双方并阻止覆盖，不以本机优先掩盖冲突', async () => {
  const original = event('ROW', { thickness: '7.1' });
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  h.editLocal(db([{ ...original, thickness: '6.8' }]));
  h.editRemote(db([{ ...original, thickness: '6.6' }]));
  const result = await h.ctx.saveCloudValueWithMerge('boiler_user_db', h.run('userDB'));
  assert.equal(result.ok, false);
  assert.equal(result.mergeConflict, true);
  assert.equal(h.local().events[0].thickness, '6.8');
  assert.equal(h.remote().events[0].thickness, '6.6');
  const conflict = JSON.parse(h.store.get('boiler_cloud_conflict:boiler_user_db'));
  assert.equal(conflict.local.events[0].thickness, '6.8');
  assert.equal(conflict.remote.events[0].thickness, '6.6');
  assert.ok(h.toasts.some(row => row.tone === 'error' && /冲突/.test(row.message)));
});

test('基线跨刷新持久化，远端更新不会覆盖离线修改其他字段', async () => {
  const original = event('ROW', { hardness: '180' });
  const first = harness({ local: db([original]), remote: db([original]) });
  await first.ctx.bootstrapCloudStorage();
  const second = harness({ store: first.store, local: db([{ ...original, desc: '离线修改' }]),
    remote: db([{ ...original, hardness: '185' }]) });
  await second.ctx.bootstrapCloudStorage();
  await second.ctx.flushCloudStorageSave('boiler_user_db');
  assert.equal(second.remote().events[0].desc, '离线修改');
  assert.equal(second.remote().events[0].hardness, '185');
});

test('未知基线的同身份分歧不静默选边', async () => {
  const original = event('ROW');
  const h = harness({ local: db([{ ...original, desc: '本机版本' }]), remote: db([{ ...original, desc: '云端版本' }]) });
  await h.ctx.bootstrapCloudStorage();
  await h.ctx.flushCloudStorageSave('boiler_user_db');
  assert.equal(h.writes.length, 0);
  assert.equal(h.local().events[0].desc, '本机版本');
  assert.equal(h.remote().events[0].desc, '云端版本');
});

test('已知基线的删除对未改记录传播，删除对修改则停写并保留双方', async () => {
  const original = event('ROW');
  const unchanged = harness({ local: db([original]), remote: db([original]) });
  await unchanged.ctx.bootstrapCloudStorage();
  unchanged.editLocal(db([]));
  assert.equal((await unchanged.ctx.saveCloudValueWithMerge('boiler_user_db')).ok, true);
  assert.deepEqual(unchanged.remote().events, []);

  const conflict = harness({ local: db([original]), remote: db([original]) });
  await conflict.ctx.bootstrapCloudStorage();
  conflict.editLocal(db([]));
  conflict.editRemote(db([{ ...original, desc: '远端仍在维护的记录' }]));
  const result = await conflict.ctx.saveCloudValueWithMerge('boiler_user_db');
  assert.equal(result.mergeConflict, true);
  assert.deepEqual(conflict.local().events, []);
  assert.equal(conflict.remote().events[0].desc, '远端仍在维护的记录');
  const backup = JSON.parse(conflict.store.get('boiler_cloud_conflict:boiler_user_db'));
  assert.equal(backup.baseline.value.events[0].sourceId, 'ROW');
});

test('本机缓存缺失不能当成对共同基线的整库删除', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  h.store.delete('boiler_user_db');
  h.editRemote(db([original, event('REMOTE-NEW')]));
  await h.ctx.bootstrapCloudStorage();
  assert.deepEqual(h.local().events.map(row => row.sourceId), ['ROW', 'REMOTE-NEW']);
  assert.equal(h.writes.length, 0);
});

test('异常缓存启动后的首次录入即使早于云端恢复，也不把恢复空数组当删除', async () => {
  for(const malformed of [{}, { events: 'broken', replacements: [] }]) {
    const original = event('REMOTE');
    const store = new Map([['boiler_cloud_baseline:boiler_user_db', JSON.stringify({ version: 1, updatedAt: 'v0', value: db([original]) })]]);
    const h = harness({ store, local: malformed, remote: db([original]) });
    h.editLocal(db([event('LOCAL-NEW')]));
    assert.equal((await h.ctx.saveCloudValueWithMerge('boiler_user_db')).ok, true);
    assert.deepEqual(h.remote().events.map(row => row.sourceId).sort(), ['LOCAL-NEW', 'REMOTE']);
  }
});

test('重复身份与同毫秒异记录不被静默折叠，冲突导出保留完整数组', async () => {
  const original = event('ROW');
  const duplicate = harness({ local: db([original, { ...original, desc: '重复身份的第二条' }]), remote: db([original]) });
  await duplicate.ctx.bootstrapCloudStorage();
  assert.equal(duplicate.writes.length, 0);
  assert.equal(duplicate.local().events.length, 2);
  let exported;
  duplicate.ctx.downloadBlob = (name, raw) => { exported = JSON.parse(raw); };
  duplicate.ctx.exportCloudConflictBackup();
  assert.equal(exported.conflicts[0].local.events.length, 2);
  assert.equal(exported.conflicts[0].remote.events.length, 1);
  assert.ok(exported.conflicts[0].fields.some(field => field.includes('duplicate-local')));

  const timestamp = harness({ local: db([{ ts: 123, code: 'LOCAL' }]), remote: db([{ ts: 123, code: 'REMOTE' }]) });
  await timestamp.ctx.bootstrapCloudStorage();
  assert.equal(timestamp.writes.length, 0);
  assert.equal(timestamp.local().events[0].code, 'LOCAL');
  assert.equal(timestamp.remote().events[0].code, 'REMOTE');
});

test('确认基线只记录实际序列化发送值，保存途中原地编辑不能污染基线', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  const sent = deferred(), release = deferred(), fetch = h.ctx.fetch;
  h.ctx.fetch = async (url, init = {}) => {
    const response = await fetch(url, init);
    if(init.method === 'PUT') { sent.resolve(); await release.promise; }
    return response;
  };
  h.editLocal(db([{ ...original, desc: '实际发送的版本' }]));
  const saving = h.ctx.saveCloudValueWithMerge('boiler_user_db');
  await sent.promise;
  h.run("userDB.events[0].desc = '网络等待期间继续编辑'");
  release.resolve();
  assert.equal((await saving).ok, true);
  const baseline = JSON.parse(h.store.get('boiler_cloud_baseline:boiler_user_db'));
  assert.equal(baseline.value.events[0].desc, '实际发送的版本');
  assert.equal(h.local().events[0].desc, '网络等待期间继续编辑');
});

test('并行启动读取等待其他键期间的保存ACK不能被旧快照回滚', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  h.ctx.rememberCloudBaseline('boiler_user_db', h.run('userDB'), 'v1');
  h.run("cloudRevisions.set('boiler_user_db', 'v1')");
  const delayed = deferred(), release = deferred(), fetch = h.ctx.fetch;
  h.ctx.fetch = async (url, init = {}) => {
    const response = await fetch(url, init);
    if((!init.method || init.method === 'GET') && url.endsWith('/boiler_material_library')) {
      delayed.resolve(); await release.promise;
    }
    return response;
  };
  const booting = h.ctx.bootstrapCloudStorage();
  await delayed.promise;
  await new Promise(setImmediate);
  h.editLocal(db([original, event('ACKED-NEW')]));
  assert.equal((await h.ctx.saveCloudValueWithMerge('boiler_user_db')).ok, true);
  release.resolve();
  await booting;
  assert.deepEqual(h.local().events.map(row => row.sourceId), ['ROW', 'ACKED-NEW']);
  assert.deepEqual(h.remote().events.map(row => row.sourceId), ['ROW', 'ACKED-NEW']);
});

test('迟到GET在保存ACK后重新读取，不把已确认新增识别成远端删除', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  const delayed = deferred(), release = deferred(), fetch = h.ctx.fetch;
  let reads = 0;
  h.ctx.fetch = async (url, init = {}) => {
    const response = await fetch(url, init);
    if((!init.method || init.method === 'GET') && url.endsWith('/boiler_user_db') && ++reads === 1) {
      delayed.resolve(); await release.promise;
    }
    return response;
  };
  const reading = h.ctx.readCurrentCloudSnapshot('boiler_user_db');
  await delayed.promise;
  h.editLocal(db([original, event('NEW')]));
  await h.ctx.saveCloudValueWithMerge('boiler_user_db');
  release.resolve();
  const snapshot = await reading;
  assert.equal(reads, 2);
  assert.deepEqual(copy(snapshot.value.events).map(row => row.sourceId), ['ROW', 'NEW']);
});

test('直接保存与防抖队列串行，迟到ACK不能倒退基线或覆盖后续编辑', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  const sent = deferred(), release = deferred(), fetch = h.ctx.fetch;
  let active = 0, maxActive = 0;
  h.ctx.fetch = async (url, init = {}) => {
    if(init.method !== 'PUT') return fetch(url, init);
    active++; maxActive = Math.max(maxActive, active);
    const response = await fetch(url, init);
    if(h.writes.length === 1) { sent.resolve(); await release.promise; }
    active--;
    return response;
  };
  h.editLocal(db([{ ...original, desc: '首次修改' }]));
  const first = h.ctx.saveCloudValueWithMerge('boiler_user_db');
  await sent.promise;
  h.editLocal(db([{ ...original, desc: '最新修改' }]));
  const second = h.ctx.saveCloudValueWithMerge('boiler_user_db');
  h.ctx.queueCloudStorageSave('boiler_user_db', h.run('userDB'));
  const third = h.ctx.flushCloudStorageSave('boiler_user_db');
  release.resolve();
  await Promise.all([first, second, third]);
  assert.equal(maxActive, 1);
  assert.equal(h.remote().events[0].desc, '最新修改');
  assert.equal(JSON.parse(h.store.get('boiler_cloud_baseline:boiler_user_db')).value.events[0].desc, '最新修改');
});

test('配额不足时清除旧持久基线，刷新后不以它覆盖远端有意回退', async () => {
  const original = event('ROW', { hardness: '180' });
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  const setItem = h.ctx.localStorage.setItem;
  h.ctx.localStorage.setItem = (key, value) => {
    if(key.startsWith('boiler_cloud_baseline:')) throw new Error('QuotaExceededError');
    setItem(key, value);
  };
  h.editLocal(db([{ ...original, desc: '已保存的新说明' }]));
  assert.equal((await h.ctx.saveCloudValueWithMerge('boiler_user_db')).ok, true);
  assert.equal(h.store.has('boiler_cloud_baseline:boiler_user_db'), false);
  const afterReload = harness({ store: h.store, local: db([{ ...original, desc: '已保存的新说明', hardness: '185' }]), remote: db([original]) });
  await afterReload.ctx.bootstrapCloudStorage();
  assert.equal(afterReload.writes.length, 0);
  assert.equal(afterReload.remote().events[0].desc, original.desc);
  assert.equal(afterReload.local().events[0].hardness, '185');
});

test('缓存备份配额失败不覆盖本机也不阻断其他数据初始化', async () => {
  const h = harness({ local: db([event('LOCAL')]), remote: db([event('REMOTE')]) });
  const setItem = h.ctx.localStorage.setItem;
  h.ctx.localStorage.setItem = (key, value) => {
    if(key === 'boiler_user_db_backup') throw new Error('QuotaExceededError');
    setItem(key, value);
  };
  let drawingsInitialized = false;
  h.ctx.syncDesignDrawingsFromCloud = async () => { drawingsInitialized = true; };
  await h.ctx.bootstrapCloudStorage();
  assert.deepEqual(h.local().events.map(row => row.sourceId), ['LOCAL']);
  assert.equal(h.writes.length, 0);
  assert.equal(drawingsInitialized, true);
  assert.ok(h.toasts.some(row => /存储空间/.test(row.message)));
});

test('本机或远端结构异常不得上传或覆盖，并保存可导出的冲突', async () => {
  const original = event('ROW');
  const malformedLocal = harness({ local: db([original]), remote: db([original]) });
  malformedLocal.editLocal({ events: 'not-an-array', replacements: [] });
  assert.equal((await malformedLocal.ctx.saveCloudValueWithMerge('boiler_user_db')).mergeConflict, true);
  assert.equal(malformedLocal.writes.length, 0);
  const malformedRemote = harness({ local: db([original]), remote: { events: null } });
  await malformedRemote.ctx.bootstrapCloudStorage();
  assert.equal(malformedRemote.writes.length, 0);
  assert.equal(malformedRemote.local().events[0].sourceId, 'ROW');
});

test('材料库字段编辑三方合并，损坏或缺失缓存不可被解释为清空材料库', async () => {
  const h = harness();
  const key = 'boiler_material_library';
  const original = { component: '合成受热面', position: '直管', spec: '51×8', material: '合成材质', nominal: '8', theory: '5' };
  let remote = [original], revision = 'm1';
  const writes = [], fetch = h.ctx.fetch;
  h.ctx.fetch = async (url, init = {}) => {
    if(!url.endsWith('/' + key)) return fetch(url, init);
    if(!init.method || init.method === 'GET') return new Response(JSON.stringify({ found: true, value: remote, updatedAt: revision }));
    const body = JSON.parse(init.body); writes.push(body);
    if(body.baseUpdatedAt !== revision) return new Response('{}', { status: 409 });
    remote = body.value; revision = 'm' + (Number(revision.slice(1)) + 1);
    return new Response(JSON.stringify({ ok: true, updatedAt: revision }));
  };
  h.store.set(key, JSON.stringify([original]));
  await h.ctx.bootstrapCloudStorage();
  h.store.set(key, JSON.stringify([{ ...original, nominal: '8.1' }]));
  remote = [{ ...original, theory: '5.1' }]; revision = 'm2';
  assert.equal((await h.ctx.saveCloudValueWithMerge(key)).ok, true);
  assert.equal(remote[0].nominal, '8.1');
  assert.equal(remote[0].theory, '5.1');
  for(const raw of [null, '{bad-json', '{"not":"rows"}']) {
    if(raw === null) h.store.delete(key); else h.store.set(key, raw);
    const before = writes.length;
    assert.equal((await h.ctx.saveCloudValueWithMerge(key)).mergeConflict, true);
    assert.equal(writes.length, before);
    assert.equal(remote.length, 1);
  }
});

test('清理本机缓存会取消旧防抖及排队任务，不得上传空库或由迟到ACK恢复旧基线', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  h.ctx.downloadBlob = () => {};
  const sent = deferred(), release = deferred(), fetch = h.ctx.fetch;
  h.ctx.fetch = async (url, init = {}) => {
    const response = await fetch(url, init);
    if(init.method === 'PUT') { sent.resolve(); await release.promise; }
    return response;
  };
  const first = h.ctx.saveCloudValueWithMerge('boiler_user_db');
  await sent.promise;
  const second = h.ctx.saveCloudValueWithMerge('boiler_user_db');
  h.ctx.queueCloudStorageSave('boiler_user_db', h.run('userDB'));
  h.ctx.clearLocalData();
  release.resolve();
  const results = await Promise.all([first, second]);
  await h.ctx.flushCloudStorageSave('boiler_user_db');
  assert.ok(results.every(result => result.cancelled));
  assert.equal(h.writes.length, 1, '已经提交的原记录可完成，但排队任务必须取消');
  assert.deepEqual(h.remote().events.map(row => row.sourceId), ['ROW']);
  assert.deepEqual(h.local().events, []);
  assert.equal(h.store.has('boiler_cloud_baseline:boiler_user_db'), false);
  assert.equal(h.run("readCloudBaseline('boiler_user_db')"), null);
});

test('清理本机缓存期间迟到的409不触发空库合并重试', async () => {
  const original = event('ROW');
  const h = harness({ local: db([original]), remote: db([original]) });
  await h.ctx.bootstrapCloudStorage();
  h.editRemote(db([original, event('REMOTE-NEW')]));
  h.ctx.downloadBlob = () => {};
  const sent = deferred(), release = deferred(), fetch = h.ctx.fetch;
  h.ctx.fetch = async (url, init = {}) => {
    const response = await fetch(url, init);
    if(init.method === 'PUT') { sent.resolve(); await release.promise; }
    return response;
  };
  const saving = h.ctx.saveCloudValueWithMerge('boiler_user_db');
  await sent.promise;
  h.ctx.clearLocalData();
  release.resolve();
  assert.equal((await saving).cancelled, true);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.remote().events.map(row => row.sourceId), ['ROW', 'REMOTE-NEW']);
  assert.deepEqual(h.local().events, []);
});
