import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const KEY = 'boiler_design_drawings_meta';
const CONTENT_PREFIX = 'boiler_drawing_content:';
const THUMB_PREFIX = 'boiler_drawing_thumb:';
const copy = value => JSON.parse(JSON.stringify(value));

function createSharedCloud() {
  const rows = new Map();
  let serial = 1;
  return {
    rows,
    requests: [],
    batchResponse: null,
    failPut: new Map(),
    async handleFetch(url, init = {}) {
      const parsed = new URL(String(url), 'https://synthetic.example');
      const key = decodeURIComponent(parsed.pathname.split('/').at(-1));
      const method = (init.method || 'GET').toUpperCase();
      const probe = parsed.searchParams.get('probe') === '1';
      if (method === 'POST' && parsed.pathname === '/api/drawing-probes') {
        const { keys } = JSON.parse(init.body);
        this.requests.push({ method, keys });
        const results = keys.map(key => ({ key, found: rows.has(key), updatedAt: rows.get(key)?.updatedAt ?? null }));
        if (this.batchResponse) return this.batchResponse(results);
        return Response.json({ results });
      }
      this.requests.push({ method, key, probe, base: method === 'PUT' ? JSON.parse(init.body).baseUpdatedAt : undefined });
      if (method === 'GET') {
        const entry = rows.get(key);
        if (!entry) return new Response(JSON.stringify({ found: false, key }), { status: 404 });
        if (probe) return new Response(JSON.stringify({ found: true, key, updatedAt: entry.updatedAt }), { status: 200 });
        return new Response(JSON.stringify({ found: true, key, value: copy(entry.value), updatedAt: entry.updatedAt }), { status: 200 });
      }
      if (method === 'PUT') {
        const body = JSON.parse(init.body);
        if (this.failPut.has(key)) {
          const { status, error } = this.failPut.get(key);
          return new Response(JSON.stringify({ error: error || 'write failed' }), { status });
        }
        const current = rows.get(key) || null;
        if (Object.prototype.hasOwnProperty.call(body, 'baseUpdatedAt')) {
          const expected = body.baseUpdatedAt === undefined ? null : body.baseUpdatedAt;
          const actual = current ? current.updatedAt : null;
          if (expected !== actual) {
            return new Response(JSON.stringify({ error: 'conflict', updatedAt: actual }), { status: 409 });
          }
        }
        const updatedAt = 'r' + (++serial);
        rows.set(key, { value: copy(body.value), updatedAt });
        return new Response(JSON.stringify({ ok: true, key, updatedAt }), { status: 200 });
      }
      return new Response('{}', { status: 405 });
    }
  };
}

function createClient(cloud, {
  localMeta = [],
  localOriginals = {},
  localThumbs = {},
  session = { username: 'tester', role: 'user' }
} = {}) {
  const store = new Map([[KEY, JSON.stringify(localMeta)], ['boiler_user_db', '{"events":[],"replacements":[]}']]);
  const toasts = [];
  const statusEl = { textContent: '' };
  const btnEl = { disabled: false };
  const idb = new Map();
  for (const [id, data] of Object.entries(localOriginals)) idb.set(id, data);
  for (const [id, data] of Object.entries(localThumbs)) idb.set('thumb:' + id, data);

  const ctx = vm.createContext({
    console, URLSearchParams, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    },
    location: { protocol: 'https:', host: 'synthetic.example', origin: 'https://synthetic.example', hash: '', search: '' },
    document: {
      getElementById: id => {
        if (id === 'drawingSyncStatus') return statusEl;
        if (id === 'drawingSyncBtn') return btnEl;
        if (id === 'clock') return { textContent: '' };
        return null;
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {}
    },
    window: {},
    alert() {},
    confirm: () => true,
    URL: { createObjectURL: () => 'blob:synthetic', revokeObjectURL() {} },
    Blob,
    atob,
    fetch: (url, init) => cloud.handleFetch(url, init)
  });

  vm.runInContext(app.slice(0, app.indexOf('// ========== INIT ==========')), ctx);
  ctx.renderDesignDrawings = () => {};
  ctx.invalidateViews = () => {};
  ctx.showToast = (message, tone) => toasts.push({ message, tone });
  ctx.readCachedDrawingContent = async id => idb.get(id) ?? null;
  ctx.writeCachedDrawingContent = async (id, data) => { idb.set(id, data); return true; };
  ctx.readCachedDrawingThumbnail = async id => idb.get('thumb:' + id) ?? null;
  ctx.writeCachedDrawingThumbnail = async (id, data) => { idb.set('thumb:' + id, data); return true; };
  ctx.buildDrawingThumbnail = async data => (/^data:image\//i.test(String(data || '')) ? 'data:image/jpeg;base64,SYNTH_THUMB' : null);
  ctx.currentAuthSession = session;
  vm.runInContext('currentAuthSession = ' + JSON.stringify(session), ctx);

  return {
    ctx,
    store,
    toasts,
    statusEl,
    idb,
    run: code => vm.runInContext(code, ctx),
    localDrawings: () => copy(vm.runInContext('designDrawings', ctx))
  };
}

test('原电脑启动静默补传缺失原图与缩略图后，另一台全新电脑可直接查询与打开', async () => {
  const cloud = createSharedCloud();
  const meta = {
    id: 'dw_origin_1',
    name: '高过材料分界图',
    drawingNo: '148M211-0',
    sys: 'GGRQ',
    fileName: '148M211-0.png',
    fileType: 'image',
    size: 1234,
    uploadedAt: '2026-11-18'
  };
  const pngData = 'data:image/png;base64,iVBORw0KGgo=';

  // 设备 A：列表与原图在本地，云端此时完全空白（模拟 400 修复前未真正传上去）
  const deviceA = createClient(cloud, {
    localMeta: [meta],
    localOriginals: { [meta.id]: pngData }
  });
  const snapA = await deviceA.ctx.readCurrentCloudSnapshot(KEY);
  await deviceA.ctx.syncDesignDrawingsFromCloud(snapA, null);
  // 等待后台 repairLocalDrawingAssets 完成
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(cloud.rows.has(KEY), true, '图纸列表应同步到云端');
  assert.equal(cloud.rows.get(CONTENT_PREFIX + meta.id)?.value, pngData, '缺失的原图应自动条件补传到云端');
  assert.equal(cloud.rows.get(THUMB_PREFIX + meta.id)?.value, 'data:image/jpeg;base64,SYNTH_THUMB', '缺失的缩略图应一并补传');

  // 设备 B：全新电脑，无任何本地缓存
  const deviceB = createClient(cloud, { localMeta: [] });
  const snapB = await deviceB.ctx.readCurrentCloudSnapshot(KEY);
  await deviceB.ctx.syncDesignDrawingsFromCloud(snapB, null);

  assert.equal(deviceB.localDrawings().length, 1);
  assert.equal(deviceB.localDrawings()[0].id, meta.id);
  const loaded = await deviceB.ctx.ensureDrawingContent(meta.id);
  assert.ok(loaded && loaded.data === pngData, '设备 B 应能从云端拉取到完整原图');
  const thumb = await deviceB.ctx.ensureDrawingThumbnail(meta.id);
  assert.ok(thumb && thumb.url === 'data:image/jpeg;base64,SYNTH_THUMB', '设备 B 应能拿到云端缩略图');
});

test('探测返回 500/401 时绝不盲目写回，手动同步准确区分本机缺失与云端写入失败', async () => {
  const cloud = createSharedCloud();
  const dMissing = { id: 'dw_local_missing', name: '缺本地原图', drawingNo: '', sys: 'GGRQ', fileName: 'a.png', fileType: 'image', size: 100, uploadedAt: '2026-11-18' };
  const dProbeFail = { id: 'dw_probe_500', name: '探测异常', drawingNo: '', sys: 'GGRQ', fileName: 'b.png', fileType: 'image', size: 100, uploadedAt: '2026-11-18' };
  const dWriteFail = { id: 'dw_write_403', name: '写入被拒', drawingNo: '', sys: 'GGRQ', fileName: 'c.png', fileType: 'image', size: 100, uploadedAt: '2026-11-18' };

  cloud.batchResponse = results => results.some(row => row.key === CONTENT_PREFIX + dProbeFail.id)
    ? Response.json({ error: 'probe failed' }, { status: 500 }) : Response.json({ results });
  const existing = Array.from({ length: 38 }, (_, i) => ({ ...dMissing, id: 'existing_' + i }));
  for (const { id } of existing) cloud.rows.set(CONTENT_PREFIX + id, { updatedAt: 'r1' });
  cloud.failPut.set(CONTENT_PREFIX + dWriteFail.id, { status: 403, error: '当前账号无权执行此操作' });

  const client = createClient(cloud, {
    localMeta: [dMissing, dWriteFail, ...existing, dProbeFail],
    localOriginals: {
      [dProbeFail.id]: 'data:image/png;base64,AAAA',
      [dWriteFail.id]: 'data:image/png;base64,BBBB'
    }
  });

  await client.ctx.syncDrawingsToCloud();

  const putsForProbeFail = cloud.requests.filter(r => r.method === 'PUT' && r.key === CONTENT_PREFIX + dProbeFail.id);
  assert.equal(putsForProbeFail.length, 0, '探测失败(500)时不得发起 PUT');
  assert.match(client.statusEl.textContent, /本机缺少内容 1 张/, '应准确统计本机缺原图的数量');
  assert.match(client.statusEl.textContent, /云端失败 2 张/, '探测 500 与写入 403 应明确归类为云端失败');
  assert.match(client.statusEl.textContent, /HTTP 500/, '应暴露探测失败状态码');
  assert.match(client.statusEl.textContent, /HTTP 403/, '应暴露写入失败状态码');
});

test('后台与手动按 40 张分批，只查版本且不探测 PDF 缩略图', async () => {
  const localMeta = Array.from({ length: 83 }, (_, i) => ({ id: 'dw_' + i, fileType: i === 82 ? 'pdf' : 'image' }));
  const localOriginals = Object.fromEntries(localMeta.map(({ id }) => [id, 'data:image/png;base64,AAAA']));
  for (const action of ['repairLocalDrawingAssets', 'syncDrawingsToCloud']) {
    const cloud = createSharedCloud();
    for (const { id } of localMeta) {
      for (const prefix of [CONTENT_PREFIX, THUMB_PREFIX]) cloud.rows.set(prefix + id, { updatedAt: '2026-01-01 00:00:00' });
    }
    cloud.batchResponse = results => Response.json({ results: results.reverse() });
    const client = createClient(cloud, { localMeta, localOriginals });
    await client.ctx[action]();
    const batches = cloud.requests.filter(r => r.method === 'POST');
    assert.deepEqual(batches.map(r => r.keys.length), [80, 80, 5]);
    assert.equal(batches.flatMap(r => r.keys).includes(THUMB_PREFIX + 'dw_82'), false);
    assert.equal(cloud.requests.some(r => r.key?.startsWith('boiler_drawing_')), false);
    assert.equal(client.run('drawingCloudVerified.size'), 83);
  }
});

test('批量接口异常、漏项和无效结果均保持未知，不补传原图或缩略图', async () => {
  const localMeta = [{ id: 'dw_error', fileType: 'image' }];
  const localOriginals = { dw_error: 'data:image/png;base64,AAAA' };
  for (const batchResponse of [
    ...[401, 403, 404, 500].map(status => () => Response.json({}, { status })),
    () => { throw new Error('offline'); },
    () => new Response('bad JSON'),
    ([content]) => Response.json({ results: [content] }),
    ([content]) => Response.json({ results: [content, content] }),
    ([content, thumb]) => Response.json({ results: [content, { ...thumb, key: 'other' }] }),
    ([content, thumb]) => Response.json({ results: [{ ...content, found: null }, thumb] }),
    ([content, thumb]) => Response.json({ results: [{ ...content, status: 500 }, thumb] }),
    results => Response.json({ error: 'failed', results })
  ]) {
    const cloud = createSharedCloud();
    cloud.batchResponse = batchResponse;
    const client = createClient(cloud, { localMeta, localOriginals });
    const repair = await client.ctx.repairLocalDrawingAssets();
    assert.equal(repair.failed, 1);
    await client.ctx.syncDrawingsToCloud();
    assert.match(client.statusEl.textContent, /云端失败 1 张/);
    assert.doesNotMatch(client.statusEl.textContent, /本机缺少内容/);
    assert.equal(client.run('drawingCloudVerified.size'), 0);
    assert.equal(cloud.requests.filter(r => r.method === 'POST').length, 2);
    assert.equal(cloud.requests.some(r => r.key?.startsWith('boiler_drawing_')), false);
  }
});

test('批量探测后删除条目不会被复活，并发创建返回 409 保留云端版本', async () => {
  const cloud = createSharedCloud();
  const client = createClient(cloud, {
    localMeta: [{ id: 'race', fileType: 'pdf' }, { id: 'removed', fileType: 'image' }],
    localOriginals: { race: 'data:application/pdf;base64,AAAA', removed: 'data:image/png;base64,AAAA' }
  });
  cloud.batchResponse = results => {
    cloud.rows.set(CONTENT_PREFIX + 'race', { updatedAt: 'r1', value: 'winner' });
    client.run('designDrawings = designDrawings.filter(d => d.id !== "removed")');
    return Response.json({ results });
  };
  const outcome = await client.ctx.repairLocalDrawingAssets();
  assert.equal(outcome.failed, 0);
  assert.equal(outcome.uploaded, 0);
  assert.deepEqual(cloud.requests.filter(r => r.method === 'PUT').map(r => [r.key, r.base]), [[CONTENT_PREFIX + 'race', null]]);
  assert.equal(cloud.rows.get(CONTENT_PREFIX + 'race').value, 'winner');
  assert.equal(client.run('drawingCloudVerified.has("race")'), true);
});

test('只读会话或无会话不触发后台自动补传，已存在内容不会覆写', async () => {
  const cloud = createSharedCloud();
  const meta = { id: 'dw_ro_1', name: '只读测试', drawingNo: '', sys: 'GGRQ', fileName: 'ro.png', fileType: 'image', size: 100, uploadedAt: '2026-11-18' };

  const viewerClient = createClient(cloud, {
    localMeta: [meta],
    localOriginals: { [meta.id]: 'data:image/png;base64,CCCC' },
    session: { username: 'readonly', role: 'viewer' }
  });
  const resViewer = await viewerClient.ctx.repairLocalDrawingAssets();
  assert.equal(resViewer.uploaded, 0);
  assert.equal(cloud.requests.filter(r => r.method === 'PUT').length, 0, '只读会话不应发起后台写入');

  // 并发写入场景：云端已有原图，ensureCloudDrawingAsset 不得覆盖已有内容
  cloud.rows.set(CONTENT_PREFIX + meta.id, { value: 'data:image/png;base64,EXISTING', updatedAt: 'r99' });
  const editorClient = createClient(cloud, {
    localMeta: [meta],
    localOriginals: { [meta.id]: 'data:image/png;base64,DIFFERENT' },
    session: { username: 'editor', role: 'editor' }
  });
  await editorClient.ctx.repairLocalDrawingAssets();
  assert.equal(cloud.rows.get(CONTENT_PREFIX + meta.id)?.value, 'data:image/png;base64,EXISTING', '云端已存在的内容不得被覆盖');
});
