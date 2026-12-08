import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const KEY = 'boiler_design_drawings_meta';
const LEGACY = 'boiler_design_drawings';
const copy = value => JSON.parse(JSON.stringify(value));
const drawing = (id = 'synthetic-a', extra = {}) => ({ id, name: '合成图纸 ' + id,
  sys: 'GGRQ', drawingNo: 'SYNTH-' + id, fileType: 'image', fileName: id + '.png', size: 3, ...extra });
const legacy = (id = 'synthetic-a', extra = {}) => drawing(id, { data: 'data:image/png;base64,QUFB', ...extra });

function harness({ local = [], remote = [], baseline, localLegacy = null, remoteLegacy = null, initialStore, rawMeta } = {}) {
  const store = initialStore ? new Map(initialStore) : new Map([[KEY, JSON.stringify(local)]]);
  store.set('boiler_user_db', '{"events":[],"replacements":[]}');
  if(rawMeta !== undefined) {
    if(rawMeta === null) store.delete(KEY);
    else store.set(KEY, rawMeta);
  }
  if(localLegacy) store.set(LEGACY, JSON.stringify(localLegacy));
  let shared = remote === null ? null : copy(remote);
  let revision = shared === null ? null : 'r1';
  let serial = 1;
  const writes = [], gets = [], toasts = [], controls = { failKeys: new Set(), beforeContent: null };
  const contents = new Map();
  const ctx = vm.createContext({
    console, URLSearchParams, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) },
    location: { protocol: 'https:', host: 'synthetic.example', origin: 'https://synthetic.example', hash: '', search: '' },
    document: { getElementById: id => id === 'clock' ? { textContent: '' } : null,
      querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
    window: {}, alert() {}, confirm: () => true,
    fetch: async (url, init = {}) => {
      const key = decodeURIComponent(String(url).split('/').at(-1));
      if(!init.method || init.method === 'GET') {
        gets.push(key);
        const response = key === KEY
          ? (shared === null ? { found: false } : { found: true, value: copy(shared), updatedAt: revision })
          : contents.has(key) ? { found: true, value: contents.get(key) } : { found: false };
        return new Response(JSON.stringify(response));
      }
      const body = JSON.parse(init.body);
      writes.push({ key, body: copy(body) });
      if(controls.failKeys.has(key)) return new Response('{"error":"synthetic failure"}', { status: 500 });
      if(key !== KEY) {
        if(controls.beforeContent) await controls.beforeContent(key, body.value);
        if(body.baseUpdatedAt === null && contents.has(key)) return new Response('{"error":"conflict"}', { status: 409 });
        contents.set(key, body.value);
        return new Response(JSON.stringify({ ok: true, updatedAt: 'content-r1' }));
      }
      if(body.baseUpdatedAt !== revision) return new Response(JSON.stringify({ error: 'conflict', updatedAt: revision }), { status: 409 });
      shared = copy(body.value); revision = 'r' + (++serial);
      return new Response(JSON.stringify({ ok: true, updatedAt: revision }));
    }
  });
  vm.runInContext(app.slice(0, app.indexOf('// ========== INIT ==========')), ctx);
  const run = code => vm.runInContext(code, ctx);
  ctx.renderDesignDrawings = () => {};
  ctx.invalidateViews = () => {};
  ctx.showToast = (message, tone) => toasts.push({ message, tone });
  if(localLegacy !== null) {
    ctx.__legacy = copy(localLegacy);
    run('legacyLocalDrawings = __legacy');
  }
  if(baseline !== undefined) {
    ctx.__baseline = copy(baseline);
    run('rememberCloudBaseline(DESIGN_DRAWINGS_META_KEY, __baseline, "r0"); cloudRevisions.set(DESIGN_DRAWINGS_META_KEY, "r0")');
  }
  return { ctx, store, run, writes, gets, toasts, controls, contents,
    local: () => copy(run('designDrawings')), remote: () => copy(shared),
    baseline: () => copy(run('readCloudBaseline(DESIGN_DRAWINGS_META_KEY)')),
    metaWrites: () => writes.filter(item => item.key === KEY),
    async sync() {
      const snapshot = await ctx.readCurrentCloudSnapshot(KEY);
      await ctx.syncDesignDrawingsFromCloud(snapshot, remoteLegacy === null ? null : { found: true, value: remoteLegacy });
    },
    editLocal(value) { ctx.__local = copy(value); run('designDrawings = __local'); store.set(KEY, JSON.stringify(value)); },
    editRemote(value) { shared = copy(value); revision = 'r' + (++serial); },
    acknowledgeCurrent() {
      ctx.__ackValue = copy(shared); ctx.__ackRevision = revision;
      run('rememberCloudBaseline(DESIGN_DRAWINGS_META_KEY, __ackValue, __ackRevision); cloudRevisions.set(DESIGN_DRAWINGS_META_KEY, __ackRevision)');
    }
  };
}

test('normal drawing startup accepts a known remote rename without pushing an old local name', async () => {
  const original = drawing();
  const h = harness({ local: [original], baseline: [original], remote: [{ ...original, name: '远端新名称' }] });
  await h.sync();
  assert.equal(h.local()[0].name, '远端新名称');
  assert.equal(h.metaWrites().length, 0);
  assert.equal(h.baseline().updatedAt, 'r1');
});

test('drawing metadata merges independent local and remote field edits through the shared write queue', async () => {
  const original = drawing();
  const h = harness({ baseline: [original], local: [{ ...original, name: '本机新名称' }], remote: [{ ...original, drawingNo: 'REMOTE-REVISION' }] });
  await h.sync();
  assert.equal(h.remote()[0].name, '本机新名称');
  assert.equal(h.remote()[0].drawingNo, 'REMOTE-REVISION');
  assert.equal(h.metaWrites().length, 1);
  assert.equal(h.metaWrites()[0].body.baseUpdatedAt, 'r1');
});

test('known remote and local deletions propagate instead of reviving unchanged drawings', async () => {
  const original = drawing();
  for(const localDeleted of [false, true]) {
    const h = harness({ baseline: [original], local: localDeleted ? [] : [original], remote: localDeleted ? [original] : [] });
    await h.sync();
    assert.deepEqual(h.local(), []);
    assert.deepEqual(h.remote(), []);
    assert.equal(h.metaWrites().length, localDeleted ? 1 : 0);
  }
});

test('delete versus edit and unknown-baseline same-id differences stop before cache or revision changes', async () => {
  const original = drawing();
  for(const known of [true, false]) {
    const local = [{ ...original, name: '本机未确认修改' }];
    const h = harness({ baseline: known ? [original] : undefined, local, remote: known ? [] : [{ ...original, name: '另一份远端名称' }] });
    const beforeCache = h.store.get(KEY);
    await h.sync();
    assert.equal(h.local()[0].name, local[0].name);
    assert.equal(h.store.get(KEY), beforeCache);
    assert.equal(h.metaWrites().length, 0);
    assert.equal(h.run('cloudRevisions.get(DESIGN_DRAWINGS_META_KEY)'), known ? 'r0' : undefined);
    assert.ok(h.store.has('boiler_cloud_conflict:' + KEY));
  }
});

test('legacy migration commits every content first, then metadata, and only then clears the legacy cache', async () => {
  const h = harness({ remote: null, localLegacy: [legacy()] });
  await h.sync();
  assert.deepEqual(h.writes.map(item => item.key), ['boiler_drawing_content:synthetic-a', KEY]);
  assert.equal(h.remote()[0].id, 'synthetic-a');
  assert.equal(h.remote()[0].data, undefined);
  assert.equal(h.store.has(LEGACY), false);
  assert.equal(h.run('legacyLocalDrawings'), null);
});

test('partial content upload or unconfirmed metadata preserves the complete legacy cache', async () => {
  for(const failKey of ['boiler_drawing_content:synthetic-b', KEY]) {
    const h = harness({ remote: null, localLegacy: [legacy(), legacy('synthetic-b')] });
    const before = h.store.get(LEGACY);
    h.controls.failKeys.add(failKey);
    await h.sync();
    assert.equal(h.store.get(LEGACY), before);
    assert.equal(h.run('legacyLocalDrawings.length'), 2);
    assert.equal(h.remote(), null);
    if(failKey !== KEY) assert.equal(h.metaWrites().length, 0);
  }
});

test('local additions and renames made while content migration waits remain in the committed list', async () => {
  const original = drawing();
  const h = harness({ local: [original], remote: null, localLegacy: [legacy()] });
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  h.controls.beforeContent = async () => { started(); await blocked; };
  const running = h.sync();
  await ready;
  h.editLocal([{ ...original, name: '迁移期间改名' }, drawing('synthetic-b')]);
  release();
  await running;
  assert.deepEqual(h.remote().map(item => item.id).sort(), ['synthetic-a', 'synthetic-b']);
  assert.equal(h.remote().find(item => item.id === original.id).name, '迁移期间改名');
});

test('a legacy drawing deleted during migration is not inserted again from the captured source list', async () => {
  const h = harness({ local: [drawing()], remote: null, localLegacy: [legacy()] });
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  h.controls.beforeContent = async () => { started(); await blocked; };
  const running = h.sync();
  await ready;
  h.editLocal([]);
  release();
  await running;
  assert.deepEqual(h.local(), []);
  assert.equal(h.metaWrites().length, 0);
});

test('migration re-reads metadata when another save ACK advances the drawing revision', async () => {
  const original = drawing();
  const h = harness({ local: [original], remote: [original], baseline: [original], localLegacy: [legacy()] });
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  h.controls.beforeContent = async () => { started(); await blocked; };
  const running = h.sync();
  await ready;
  const newer = [original, drawing('synthetic-b')];
  h.editRemote(newer); h.editLocal(newer); h.acknowledgeCurrent();
  release();
  await running;
  assert.deepEqual(h.local().map(item => item.id).sort(), ['synthetic-a', 'synthetic-b']);
  assert.ok(h.gets.filter(key => key === KEY).length >= 2);
  assert.equal(h.run('cloudRevisions.get(DESIGN_DRAWINGS_META_KEY)'), 'r2');
  assert.equal(h.metaWrites().length, 0);
});

test('drawing cache quota failure leaves memory, baseline and revision unchanged', async () => {
  const h = harness({ local: [], remote: [drawing()] });
  const originalSet = h.ctx.localStorage.setItem;
  h.ctx.localStorage.setItem = (key, value) => {
    if(key === KEY) throw new Error('QuotaExceededError');
    originalSet(key, value);
  };
  await h.sync();
  assert.deepEqual(h.local(), []);
  assert.equal(h.baseline(), null);
  assert.equal(h.run('cloudRevisions.get(DESIGN_DRAWINGS_META_KEY)'), undefined);
  assert.equal(h.metaWrites().length, 0);
  assert.ok(h.toasts.some(item => item.tone === 'error'));
});

test('conflicting legacy identities do not overwrite either content or metadata', async () => {
  const h = harness({ remote: null, localLegacy: [legacy()], remoteLegacy: [legacy('synthetic-a', { data: 'data:image/png;base64,QkJC' })] });
  await h.sync();
  assert.equal(h.writes.length, 0);
  assert.equal(h.store.has(LEGACY), true);
  assert.ok(h.store.has('boiler_cloud_conflict:' + KEY));
});

test('legacy migration never replaces pre-existing new-format content with another file', async () => {
  for(const sameContent of [true, false]) {
    const h = harness({ remote: null, localLegacy: [legacy()] });
    const existing = sameContent ? legacy().data : 'data:image/png;base64,QkJC';
    h.contents.set('boiler_drawing_content:synthetic-a', existing);
    await h.sync();
    assert.equal(h.contents.get('boiler_drawing_content:synthetic-a'), existing);
    assert.equal(h.metaWrites().length, sameContent ? 1 : 0);
    assert.equal(h.store.has(LEGACY), !sameContent);
  }
});

test('a concurrent content insertion is reused only if its bytes match the legacy source', async () => {
  for(const sameContent of [true, false]) {
    const h = harness({ remote: null, localLegacy: [legacy()] });
    const other = sameContent ? legacy().data : 'data:image/png;base64,QkJC';
    h.controls.beforeContent = async key => { h.contents.set(key, other); };
    await h.sync();
    assert.equal(h.contents.get('boiler_drawing_content:synthetic-a'), other);
    assert.equal(h.metaWrites().length, sameContent ? 1 : 0);
    assert.equal(h.store.has(LEGACY), !sameContent);
  }
});

test('legacy entries added during migration remain available for a later retry', async () => {
  const h = harness({ remote: null, localLegacy: [legacy()] });
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  h.controls.beforeContent = async () => { started(); await blocked; };
  const running = h.sync();
  await ready;
  h.ctx.__newLegacy = [legacy(), legacy('synthetic-b')];
  h.run('legacyLocalDrawings = __newLegacy');
  h.store.set(LEGACY, JSON.stringify(h.ctx.__newLegacy));
  release();
  await running;
  assert.equal(h.run('legacyLocalDrawings.length'), 2);
  assert.equal(JSON.parse(h.store.get(LEGACY)).length, 2);
});

test('missing or damaged drawing metadata invalidates the old baseline rather than deleting the cloud list', async () => {
  const original = drawing();
  for(const rawMeta of [null, '{"broken":', '{}', 'null', '[null]', '[{"id":"bad","fileType":"text"}]']) {
    const initialStore = new Map([['boiler_cloud_baseline:' + KEY,
      JSON.stringify({ version: 1, updatedAt: 'r0', value: [original] })]]);
    const h = harness({ initialStore, rawMeta, remote: [original] });
    assert.equal(h.baseline(), null, 'recovered empty list must not retain a deletion-capable baseline');
    assert.equal(h.store.get(KEY), rawMeta === null ? undefined : rawMeta, 'loader must preserve malformed cache bytes');
    await h.sync();
    assert.deepEqual(h.remote().map(item => item.id), [original.id]);
    assert.deepEqual(h.local().map(item => item.id), [original.id]);
    assert.equal(h.metaWrites().length, 0);
  }
});

test('a valid empty metadata cache retains its baseline and does not reload stale legacy drawings', async () => {
  const original = drawing();
  const initialStore = new Map([[KEY, '[]'], [LEGACY, JSON.stringify([legacy()])], ['boiler_cloud_baseline:' + KEY,
    JSON.stringify({ version: 1, updatedAt: 'r0', value: [original] })]]);
  const h = harness({ initialStore, remote: [original] });
  assert.deepEqual(h.local(), [], 'legitimate empty metadata must not be repopulated from old legacy content');
  assert.equal(h.baseline().updatedAt, 'r0');
  assert.equal(h.run('legacyLocalDrawings'), null);
  await h.sync();
  assert.deepEqual(h.remote(), []);
  assert.equal(h.metaWrites().length, 1, 'known legitimate deletion still propagates');
});

test('filtering an invalid cached entry preserves usable local drawings and all remote-only drawings', async () => {
  const original = drawing();
  const localOnly = drawing('synthetic-b');
  const rawMeta = JSON.stringify([localOnly, null]);
  const initialStore = new Map([['boiler_cloud_baseline:' + KEY,
    JSON.stringify({ version: 1, updatedAt: 'r0', value: [original] })]]);
  const h = harness({ initialStore, rawMeta, remote: [original] });
  assert.equal(h.store.get(KEY), rawMeta);
  assert.deepEqual(h.local().map(item => item.id), [localOnly.id]);
  assert.equal(h.baseline(), null);
  await h.sync();
  assert.deepEqual(h.remote().map(item => item.id).sort(), [original.id, localOnly.id].sort());
});
