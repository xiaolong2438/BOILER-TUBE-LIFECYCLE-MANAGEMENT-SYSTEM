import test from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './fixtures/temperature/d1-adapter.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onRequestGet as pointsGet, onRequestPost as pointsPost } from '../functions/api/temperature/points.js';
import { onRequestPut as pointPut } from '../functions/api/temperature/points/[id].js';
import { onRequestPost as configPost } from '../functions/api/temperature/points/[id]/configs.js';
import { onRequestGet as recordsGet, onRequestPost as recordPost } from '../functions/api/temperature/records.js';
import { onRequestPut as recordPut } from '../functions/api/temperature/records/[id].js';
import { onRequestGet as summaryGet } from '../functions/api/temperature/summary.js';
import { onRequestGet as historyGet } from '../functions/api/temperature/history.js';

const schema = readFileSync(new URL('../migrations/0002_temperature.sql', import.meta.url), 'utf8');
const authSchema = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
const core = globalThis.BTOvertemperatureCore;
const BASE = 1704067200000;
const HOUR = 3600000;

function fixture(t, migrate = true) {
  const directory = mkdtempSync(join(tmpdir(), 'bt-temperature-'));
  const file = join(directory, 'isolated.sqlite');
  const db = new D1(file);
  db.sql.exec(authSchema);
  if (migrate) db.sql.exec(schema);
  const insertUser = db.sql.prepare('INSERT INTO users (username, role, password_hash, salt, iterations) VALUES (?, ?, ?, ?, ?)');
  const insertSession = db.sql.prepare('INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)');
  for (const username of ['alice', 'bob']) {
    insertUser.run(username, 'user', 'fixture-not-a-password', 'fixture-salt', 1);
    insertSession.run('session-' + username, username, '2999-01-01 00:00:00');
  }
  const second = new D1(file);
  t.after(() => { db.sql.close(); second.sql.close(); rmSync(directory, { recursive: true, force: true }); });
  return { db, second };
}
async function call(db, handler, method, path, body, actor = 'alice', params = {}) {
  const request = new Request('https://synthetic.example/api/temperature/' + path, { method, headers: { ...(actor ? { Cookie: 'bt_session=session-' + actor } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const response = await handler({ env: { DB: db }, request, params });
  if (method === 'GET' && response.ok && process.env.TEMPERATURE_BENCH !== '1') {
    assert.match(response.headers.get('Server-Timing') || '', /db;dur=\d+\.\d+, compute;dur=\d+\.\d+/);
  }
  return { status: response.status, body: await response.json() };
}
function region(sys = 'SLB') {
  const row = core.MATRIX.find(item => item.sys === sys);
  assert.ok(row, 'matrix fixture system exists');
  return { sys: row.sys, comp: row.comp, wall: row.wall ?? null, spaces: null, posFrom: null, posTo: null, pos2From: null, pos2To: null, tubeFrom: 1, tubeTo: 1, dirs: null, parts: null, corners: null, layers: null, nozzles: null };
}
function config(configId, effectiveFrom = BASE, sys = 'SLB') {
  return { id: configId, effectiveFrom, regions: [region(sys)], mappingConfirmed: true, mappingBasis: '隔离合成矩阵映射', limitC: 500, limitBasis: '合成验收阈值，非生产定值' };
}
function point(pointId = 'p1', options = {}) {
  return { id: pointId, unit: '1', tag: 'SYNTH-' + pointId, name: '合成测点 ' + pointId, measurementType: 'tube_wall', location: '隔离测试', active: true, config: config('c-' + pointId), ...options };
}
async function seed(db, items = [point()]) {
  const result = await call(db, pointsPost, 'POST', 'points', { requestId: 'seed-' + items.map(item => item.id).join('-'), points: items });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
function record(recordId = 'r1', pointId = 'p1', startAt = BASE + HOUR, endAt = BASE + 3 * HOUR, options = {}) {
  return { id: recordId, pointId, configId: 'c-' + pointId, kind: 'interval', startAt, endAt, temperatureC: 550, verified: true, note: '隔离合成记录', ...options };
}
async function addRecord(db, item, requestId = 'create-' + item.id) {
  return call(db, recordPost, 'POST', 'records', { requestId, record: item });
}
function count(db, table) { return db.sql.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n; }

test('session validation, missing binding and missing migration give explicit errors', async t => {
  const { db } = fixture(t, false);
  const unauthorized = await call(db, pointsGet, 'GET', 'points', undefined, null);
  assert.equal(unauthorized.status, 401);
  const missing = await call(db, pointsGet, 'GET', 'points');
  assert.equal(missing.status, 503);
  assert.equal(missing.body.code, 'DATABASE_UNAVAILABLE');
  const response = await pointsGet({ env: {}, request: new Request('https://synthetic.example/api/temperature/points') });
  assert.equal(response.status, 503);
});

test('batch creation is all-or-none, tags unique per unit, internal ids stable, and request retries exact', async t => {
  const { db, second } = fixture(t);
  const payload = { requestId: 'batch-1', points: [point('p1', { tag: '', panel: '前屏' }), point('p2')] };
  const first = await call(db, pointsPost, 'POST', 'points', payload);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.items[0].tag, 'INTERNAL-p1');
  assert.equal(first.body.items[0].createdBy, 'alice');
  assert.equal(first.body.items[0].panel, '前屏', '管屏随测点持久化，供检修后回填');
  assert.equal(first.body.items[1].panel, '', '未提供的管屏保持留空');
  const retry = await call(second, pointsPost, 'POST', 'points', { points: payload.points, requestId: payload.requestId });
  assert.deepEqual(retry, first);
  assert.equal(count(db, 'temperature_points'), 2);
  assert.equal(count(db, 'temperature_audit'), 4);
  const changed = await call(second, pointsPost, 'POST', 'points', { ...payload, points: [point('p3')] });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, 'IDEMPOTENCY_CONFLICT');
  const otherActor = await call(second, pointsPost, 'POST', 'points', payload, 'bob');
  assert.equal(otherActor.status, 409);
  const duplicate = await call(db, pointsPost, 'POST', 'points', { requestId: 'invalid-batch', points: [point('p3'), point('p4', { tag: 'SYNTH-p2' })] });
  assert.equal(duplicate.status, 409);
  assert.equal(count(db, 'temperature_points'), 2);
  const invalid = await call(db, pointsPost, 'POST', 'points', { requestId: 'invalid-region', points: [point('p3'), point('p4', { config: { ...config('c4'), regions: [{ sys: 'SLB', comp: 'WW' }] } })] });
  assert.equal(invalid.status, 422);
  assert.equal(count(db, 'temperature_points'), 2);
  const otherUnit = await seed(db, [point('p5', { unit: '2', tag: 'SYNTH-p2' })]);
  assert.equal(otherUnit.items[0].unit, '2');
});

test('DCS tags canonicalize to uppercase, stay unique per unit and freeze after configuration', async t => {
  const { db } = fixture(t);
  const created = await seed(db, [point('p1', { tag: 'dcs1_lba10ct003', commissionedAt: BASE - 86400000 })]);
  assert.equal(created.items[0].tag, 'DCS1_LBA10CT003');
  assert.equal(created.items[0].commissionedAt, BASE - 86400000);
  const duplicate = await call(db, pointsPost, 'POST', 'points', { requestId: 'case-duplicate', points: [point('p2', { tag: 'DCS1_LBA10CT003' })] });
  assert.equal(duplicate.status, 409);
  assert.equal(count(db, 'temperature_points'), 1);
  const frozen = await call(db, pointPut, 'PUT', 'points/p1', { requestId: 'tag-freeze', revision: 1, tag: 'DCS1_LBA10CT004', commissionedAt: BASE - 2 * 86400000, reason: '试图修改点位编号' }, 'alice', { id: 'p1' });
  assert.equal(frozen.status, 422);
  assert.equal(frozen.body.code, 'IMMUTABLE_POINT_TAG', JSON.stringify(frozen.body));
  const edited = await call(db, pointPut, 'PUT', 'points/p1', { requestId: 'commission-edit', revision: 1, commissionedAt: BASE - 2 * 86400000, reason: '补录投产日期' }, 'alice', { id: 'p1' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.item.commissionedAt, BASE - 2 * 86400000);
  assert.equal(edited.body.item.tag, 'DCS1_LBA10CT003');
  const bare = await call(db, pointsPost, 'POST', 'points', { requestId: 'bare-create', points: [{ unit: '1', tag: 'lower_tag', name: '无配置测点', measurementType: 'tube_wall', location: '', active: true }] });
  assert.equal(bare.status, 200, JSON.stringify(bare.body));
  assert.equal(bare.body.items[0].tag, 'LOWER_TAG');
  const renamed = await call(db, pointPut, 'PUT', 'points/' + bare.body.items[0].id, { requestId: 'bare-rename', revision: 1, tag: 'new_tag', reason: '纠正编号' }, 'alice', { id: bare.body.items[0].id });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.item.tag, 'NEW_TAG');
  const invalidDate = await call(db, pointsPost, 'POST', 'points', { requestId: 'bad-commission', points: [point('p3', { tag: 'BAD-DATE', commissionedAt: 'not-a-date' })] });
  assert.equal(invalidDate.status, 422);
  const futureDate = await call(db, pointsPost, 'POST', 'points', { requestId: 'future-commission', points: [point('p4', { tag: 'FUTURE-DATE', commissionedAt: Date.now() + 86400000 })] });
  assert.equal(futureDate.status, 422);
  assert.equal(futureDate.body.code, 'INVALID_COMMISSIONED_AT');
  assert.equal(count(db, 'temperature_points'), 2);
});

test('summary returns lifetime accumulation and exceedance bands per exact point', async t => {
  const { db } = fixture(t);
  await seed(db, [point('p1', { commissionedAt: BASE - 2 * HOUR }), point('p2', { tag: 'SYNTH-P2' })]);
  assert.equal((await addRecord(db, record('p1-a', 'p1', BASE + HOUR, BASE + 2 * HOUR, { temperatureC: 505 }))).status, 200);
  assert.equal((await addRecord(db, record('p1-b', 'p1', BASE + 2 * HOUR, BASE + 3 * HOUR, { temperatureC: 520 }))).status, 200);
  assert.equal((await addRecord(db, record('p2-a', 'p2', BASE + HOUR, BASE + 3 * HOUR, { temperatureC: 510 }))).status, 200);
  const response = await call(db, summaryGet, 'GET', 'summary?pointId=p1,p2&from=' + BASE + '&to=' + (BASE + 4 * HOUR));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.lifetimeSemantics, 'per_exact_unit_tag_since_commissioning');
  const p1 = response.body.byPoint.find(row => row.point.id === 'p1');
  const p2 = response.body.byPoint.find(row => row.point.id === 'p2');
  assert.equal(p1.lifetime.basis, 'commissioned');
  assert.equal(p1.lifetime.fromAt, BASE - 2 * HOUR);
  assert.equal(p1.lifetime.durationMs, 2 * HOUR);
  assert.deepEqual(p1.lifetime.bands.map(band => band.ms), [0, HOUR, 0, HOUR]);
  assert.equal(p1.lifetime.bandDurationMs, 2 * HOUR);
  assert.equal(p2.lifetime.basis, 'earliest_record');
  assert.equal(p2.lifetime.fromAt, BASE + HOUR);
  assert.equal(p2.lifetime.durationMs, 2 * HOUR);
  assert.deepEqual(p2.lifetime.bands.map(band => band.ms), [0, 0, 2 * HOUR, 0]);
  assert.equal(response.body.byPoint.reduce((sum, row) => sum + row.lifetime.durationMs, 0), 4 * HOUR);
});

test('two clients retry same request while first response is in flight without duplicate data', async t => {
  const { db, second } = fixture(t);
  const payload = { requestId: 'same-concurrent-request', points: [point()] };
  let winner;
  db.beforeWrite = async () => { winner = await call(second, pointsPost, 'POST', 'points', payload); };
  const retry = await call(db, pointsPost, 'POST', 'points', payload);
  assert.equal(winner.status, 200);
  assert.deepEqual(retry, winner);
  assert.equal(count(db, 'temperature_points'), 1);
  assert.equal(count(db, 'temperature_requests'), 1);
  assert.equal(count(db, 'temperature_audit'), 2);
  assert.equal(count(db, 'temperature_tx_guard'), 0);
});

test('concurrent internal-tag creation enforces case-insensitive point identity', async t => {
  const { db, second } = fixture(t);
  let winner;
  db.beforeWrite = async () => {
    winner = await call(second, pointsPost, 'POST', 'points', { requestId:'internal-create-winner', points:[point('internal-winner', { tag:'internal-CaseSensitive' })] });
  };
  const rejected = await call(db, pointsPost, 'POST', 'points', { requestId:'internal-create-stale', points:[point('internal-stale', { tag:'INTERNAL-casesensitive' })] });
  assert.equal(winner.status, 200, JSON.stringify(winner.body));
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  assert.equal(count(db, 'temperature_points'), 1);
  assert.equal(count(db, 'temperature_configs'), 1);
  assert.equal(count(db, 'temperature_audit'), 2);
  assert.equal(count(db, 'temperature_requests'), 1);
});

test('concurrent internal-tag edits preserve uniqueness without phantom audits', async t => {
  const { db, second } = fixture(t);
  const inputs = [point('bare-one', { tag:'INTERNAL-one' }), point('bare-two', { tag:'INTERNAL-two' })];
  inputs.forEach(item => { delete item.config; });
  await seed(db, inputs);
  let winner;
  db.beforeWrite = async () => {
    winner = await call(second, pointPut, 'PUT', 'points/bare-two', { requestId:'internal-edit-winner', revision:1, tag:'internal-Shared', reason:'纠正合成编号' }, 'bob', { id:'bare-two' });
  };
  const rejected = await call(db, pointPut, 'PUT', 'points/bare-one', { requestId:'internal-edit-stale', revision:1, tag:'INTERNAL-shared', reason:'纠正合成编号' }, 'alice', { id:'bare-one' });
  assert.equal(winner.status, 200, JSON.stringify(winner.body));
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  const current = await call(db, pointsGet, 'GET', 'points');
  assert.equal(current.body.items.find(item => item.id === 'bare-one').tag, 'INTERNAL-one');
  assert.equal(count(db, 'temperature_audit'), 3);
  assert.equal(count(db, 'temperature_requests'), 2);
});

test('two-client revision conflict preserves winning point and writes no phantom audit', async t => {
  const { db, second } = fixture(t);
  await seed(db);
  let winner;
  db.beforeWrite = async () => {
    winner = await call(second, pointPut, 'PUT', 'points/p1', { requestId: 'winner', revision: 1, name: '先提交者', reason: '业务更正' }, 'bob', { id: 'p1' });
  };
  const loser = await call(db, pointPut, 'PUT', 'points/p1', { requestId: 'loser', revision: 1, name: '过期修改', reason: '业务更正' }, 'alice', { id: 'p1' });
  assert.equal(winner.status, 200);
  assert.equal(loser.status, 409);
  assert.equal(loser.body.current.name, '先提交者');
  assert.equal(loser.body.current.updatedBy, 'bob');
  assert.equal(count(db, 'temperature_audit'), 3);
  assert.equal(count(db, 'temperature_requests'), 2);
  assert.equal(count(db, 'temperature_tx_guard'), 0);
  const identity = await call(db, pointPut, 'PUT', 'points/p1', { requestId: 'identity-change', revision: 2, unit: '2', reason: '修改机组' }, 'alice', { id: 'p1' });
  assert.equal(identity.status, 422);
  const panel = await call(db, pointPut, 'PUT', 'points/p1', { requestId: 'panel-set', revision: 2, panel: '后屏', reason: '检修确认管屏' }, 'alice', { id: 'p1' });
  assert.equal(panel.status, 200);
  assert.equal(panel.body.item.panel, '后屏', '检修确认后可回填管屏');
  const disabled = await call(db, pointPut, 'PUT', 'points/p1', { requestId: 'disable', revision: 3, active: false, reason: '停用' }, 'alice', { id: 'p1' });
  assert.equal(disabled.status, 200);
  assert.equal((await call(db, pointsGet, 'GET', 'points')).body.total, 1);
  assert.equal((await call(db, pointsGet, 'GET', 'points?active=true')).body.total, 0);
});

test('append-only configs preserve historic system evidence and cannot cut existing records', async t => {
  const { db } = fixture(t);
  const created = await seed(db);
  assert.equal((await addRecord(db, record())).status, 200);
  const cut = await call(db, configPost, 'POST', 'points/p1/configs', { requestId: 'config-cut', revision: 1, reason: '阈值变更', config: config('c-cut', BASE + 2 * HOUR, 'GGRQ') }, 'alice', { id: 'p1' });
  assert.equal(cut.status, 422);
  const appended = await call(db, configPost, 'POST', 'points/p1/configs', { requestId: 'config-next', revision: 1, reason: '区域变更', config: config('c-next', BASE + 4 * HOUR, 'GGRQ') }, 'alice', { id: 'p1' });
  assert.equal(appended.status, 200, JSON.stringify(appended.body));
  assert.equal(appended.body.item.revision, 2);
  assert.equal(appended.body.config.revision, 2);
  const old = JSON.parse(db.sql.prepare('SELECT payload FROM temperature_configs WHERE id = ?').get('c-p1').payload);
  assert.deepEqual(old, created.configs[0]);
  const historical = await call(db, pointsGet, 'GET', 'points?sys=SLB');
  assert.equal(historical.body.total, 1);
  assert.equal(historical.body.configs.length, 2);
  const historicSummary = await call(db, summaryGet, 'GET', 'summary?sys=SLB');
  assert.equal(historicSummary.body.summary.durationMs, 2 * HOUR);
  const recent = await addRecord(db, record('recent', 'p1', BASE + 5 * HOUR, BASE + 6 * HOUR, { configId: 'c-next' }));
  assert.equal(recent.status, 200);
  for (const [sys, expected] of [['SLB', 'r1'], ['GGRQ', 'recent']]) {
    const page = await call(db, recordsGet, 'GET', `records?sys=${sys}`);
    assert.deepEqual(page.body.items.map(r => r.id), [expected]);
    assert.deepEqual(page.body.configs.map(c => c.id), ['c-p1', 'c-next']);
    const summary = await call(db, summaryGet, 'GET', `summary?sys=${sys}`);
    assert.equal(summary.body.summary.recordCount, 1);
    assert.equal(summary.body.byPoint[0].configs.length, 2);
  }
  const stale = await addRecord(db, record('r2', 'p1', BASE + 5 * HOUR, BASE + 6 * HOUR));
  assert.equal(stale.status, 422);
});

test('concurrent config append and record create guard both ordering directions', async t => {
  const { db, second } = fixture(t);
  await seed(db);
  let winner;
  db.beforeWrite = async () => { winner = await addRecord(second, record()); };
  const blockedConfig = await call(db, configPost, 'POST', 'points/p1/configs', { requestId: 'raced-config', revision: 1, reason: '配置生效', config: config('c-race', BASE + 2 * HOUR) }, 'alice', { id: 'p1' });
  assert.equal(winner.status, 200);
  assert.equal(blockedConfig.status, 409);
  assert.equal(count(db, 'temperature_configs'), 1);
  assert.equal(count(db, 'temperature_audit'), 3);
  db.beforeWrite = async () => { winner = await call(second, configPost, 'POST', 'points/p1/configs', { requestId: 'config-wins', revision: 1, reason: '配置生效', config: config('c-wins', BASE + 4 * HOUR) }, 'bob', { id: 'p1' }); };
  const blockedRecord = await addRecord(db, record('r2', 'p1', BASE + 5 * HOUR, BASE + 6 * HOUR));
  assert.equal(winner.status, 200, JSON.stringify(winner.body));
  assert.equal(blockedRecord.status, 409);
  assert.equal(count(db, 'temperature_records'), 1);
  assert.equal(count(db, 'temperature_audit'), 5);
});

test('keyset pagination includes all multi-point records and full summary unions overlapping points', async t => {
  const { db } = fixture(t);
  await seed(db, [point('p1'), point('p2')]);
  for (let n = 0; n < 55; n++) {
    const item = record('r' + String(n).padStart(3, '0'), n % 2 ? 'p2' : 'p1', BASE + HOUR, BASE + 3 * HOUR);
    assert.equal((await addRecord(db, item)).status, 200);
  }
  assert.equal((await addRecord(db, record('single', 'p1', BASE + 2 * HOUR, null, { kind: 'observation', temperatureC: 600 }))).status, 200);
  assert.equal((await addRecord(db, record('open', 'p2', BASE + 2 * HOUR, null))).status, 200);
  const query = 'records?pointId=p1,p2&limit=7&from=' + (BASE + HOUR) + '&to=' + (BASE + 4 * HOUR);
  let cursor, ids = [], pages = 0;
  do {
    const response = await call(db, recordsGet, 'GET', query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    assert.equal(response.status, 200);
    assert.equal(response.body.total, 57);
    ids.push(...response.body.items.map(item => item.id));
    cursor = response.body.nextCursor; pages++;
  } while (cursor);
  assert.equal(new Set(ids).size, 57);
  assert.ok(pages > 1);
  const summary = await call(db, summaryGet, 'GET', 'summary?pointId=p1,p2&from=' + (BASE + HOUR) + '&to=' + (BASE + 4 * HOUR));
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  assert.equal(summary.body.summary.durationMs, 2 * HOUR);
  assert.equal(summary.body.byPoint.reduce((sum, item) => sum + item.summary.durationMs, 0), 4 * HOUR);
  assert.equal(summary.body.summary.openCount, 1);
  assert.equal(summary.body.summary.observationCount, 1);
  const narrow = await call(db, recordsGet, 'GET', 'records?from=' + (BASE + 3 * HOUR) + '&to=' + (BASE + 4 * HOUR));
  assert.deepEqual(narrow.body.items.map(item => item.id), ['open']);
  const firstPage = await call(db, recordsGet, 'GET', 'records?limit=1');
  const wrongScope = await call(db, recordsGet, 'GET', 'records?unit=2&limit=1&cursor=' + encodeURIComponent(firstPage.body.nextCursor));
  assert.equal(wrongScope.status, 400);
});

test('literal keyword, point state and half-open windows preserve overlapping and open intervals', async t => {
  const { db } = fixture(t);
  await seed(db, [point('p1', { name: 'Écran%_?[*]北' }), point('p2', { active: false })]);
  const from = BASE + 2 * HOUR, to = BASE + 4 * HOUR;
  for (const item of [record('overlap'), record('ends', 'p1', BASE, from), record('starts', 'p1', to, to + HOUR),
    record('open', 'p1', BASE, null), ...[from - 1, from, to].map(at => record('obs-' + at, 'p1', at, null, { kind: 'observation' }))]) {
    assert.equal((await addRecord(db, item)).status, 200);
  }
  for (const keyword of ['éCRAN%_?[*]北', '%_', '?', '[*]', 'synTH-P1']) {
    const query = `q=${encodeURIComponent(keyword)}&from=${from}&to=${to}`;
    const points = await call(db, pointsGet, 'GET', 'points?' + query);
    assert.deepEqual(points.body.items.map(p => p.id), ['p1']);
    const result = await call(db, recordsGet, 'GET', 'records?' + query);
    assert.deepEqual(result.body.items.map(r => r.id), ['obs-' + from, 'open', 'overlap']);
    assert.equal(result.body.total, 3);
  }
  assert.equal((await call(db, recordsGet, 'GET', 'records?active=0')).body.total, 0);
  const active = await call(db, pointsGet, 'GET', 'points?active=false');
  assert.deepEqual(active.body.items.map(p => p.id), ['p2']);
});

test('record corrections and void preserve before/after actor history and enforce revisions', async t => {
  const { db, second } = fixture(t);
  await seed(db);
  const initial = await addRecord(db, record());
  assert.equal(initial.status, 200);
  const changed = await call(second, recordPut, 'PUT', 'records/r1', { requestId: 'record-correct', revision: 1, record: { temperatureC: 560 }, reason: '核实温度' }, 'bob', { id: 'r1' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.item.revision, 2);
  const stale = await call(db, recordPut, 'PUT', 'records/r1', { requestId: 'record-stale', revision: 1, record: { note: '过期编辑' }, reason: '核实' }, 'alice', { id: 'r1' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.current.temperatureC, 560);
  const voided = await call(second, recordPut, 'PUT', 'records/r1', { requestId: 'record-void', revision: 2, record: { status: 'void' }, reason: '数据重复确认作废' }, 'bob', { id: 'r1' });
  assert.equal(voided.status, 200, JSON.stringify(voided.body));
  assert.equal(count(db, 'temperature_records'), 1);
  assert.equal((await call(db, recordsGet, 'GET', 'records')).body.total, 0);
  assert.equal((await call(db, recordsGet, 'GET', 'records?includeVoid=true')).body.total, 1);
  assert.equal((await call(db, summaryGet, 'GET', 'summary')).body.summary.durationMs, 0);
  const history = await call(db, historyGet, 'GET', 'history?entityId=r1');
  assert.equal(history.body.total, 3);
  const event = history.body.items.find(item => item.action === 'void');
  assert.equal(event.actor, 'bob');
  assert.equal(event.before.status, 'active');
  assert.equal(event.after.status, 'void');
  assert.equal(event.reason, '数据重复确认作废');
  assert.ok(Number.isSafeInteger(event.at));
});

test('SQLite batch rollback removes data, audit, and request when a late conflict occurs', async t => {
  const { db, second } = fixture(t);
  db.beforeWrite = async () => { await seed(second, [point('winner', { tag: 'shared-tag' })]); };
  const batch = await call(db, pointsPost, 'POST', 'points', { requestId: 'rollback-batch', points: [point('first'), point('loser', { tag: 'shared-tag' })] });
  assert.equal(batch.status, 409);
  assert.equal(count(db, 'temperature_points'), 1);
  assert.equal(count(db, 'temperature_configs'), 1);
  assert.equal(count(db, 'temperature_requests'), 1);
  assert.equal(count(db, 'temperature_audit'), 2);
  assert.equal(count(db, 'temperature_tx_guard'), 0);
});

test('migration rerun preserves all records, immutable configs, history and retry responses', async t => {
  const { db } = fixture(t);
  await seed(db);
  const first = await addRecord(db, record());
  assert.equal(first.status, 200);
  db.sql.exec(schema);
  const retry = await addRecord(db, record());
  assert.deepEqual(retry, first);
  assert.equal(count(db, 'temperature_records'), 1);
  assert.equal(count(db, 'temperature_configs'), 1);
  assert.equal(count(db, 'temperature_audit'), 3);
});


test('idempotent response survives a commit between lookup and snapshot validation', async t => {
  const { db, second } = fixture(t);
  const payload = { requestId: 'snapshot-retry', points: [point()] };
  const batch = db.batch.bind(db);
  let winner, injected = false;
  db.batch = async statements => {
    if (!injected && statements[0].sql.startsWith('SELECT * FROM temperature_points')) {
      injected = true; winner = await call(second, pointsPost, 'POST', 'points', payload);
    }
    return batch(statements);
  };
  const response = await call(db, pointsPost, 'POST', 'points', payload);
  assert.equal(winner.status, 200);
  assert.deepEqual(response, winner);
  assert.equal(count(db, 'temperature_audit'), 2);
});

test('concurrent corrections preserve the winner without duplicate audits', async t => {
  const { db, second } = fixture(t);
  await seed(db);
  assert.equal((await addRecord(db, record())).status, 200);
  let winner;
  db.beforeWrite = async () => { winner = await call(second, recordPut, 'PUT', 'records/r1', { requestId: 'correct-wins', revision: 1, record: { note: '已核实' }, reason: '核对记录' }, 'bob', { id: 'r1' }); };
  const loser = await call(db, recordPut, 'PUT', 'records/r1', { requestId: 'correct-loses', revision: 1, record: { note: '旧版本更正' }, reason: '核对记录' }, 'alice', { id: 'r1' });
  assert.equal(winner.status, 200);
  assert.equal(loser.status, 409);
  assert.equal(loser.body.current.note, '已核实');
  assert.equal(loser.body.current.revision, 2);
  assert.equal(count(db, 'temperature_audit'), 4);
  assert.equal(count(db, 'temperature_requests'), 3);
});

test('record dates, point/config association and unverified observations use core validation', async t => {
  const { db } = fixture(t);
  await seed(db, [point('p1'), point('p2')]);
  const otherConfig = await addRecord(db, record('wrong-config', 'p1', BASE + HOUR, BASE + 2 * HOUR, { configId: 'c-p2' }));
  assert.equal(otherConfig.status, 422);
  const reversed = await addRecord(db, record('reversed', 'p1', BASE + 3 * HOUR, BASE + HOUR));
  assert.equal(reversed.status, 422);
  const dateText = await addRecord(db, record('text-time', 'p1', '2024-01-01 00:00', null, { kind: 'observation' }));
  assert.equal(dateText.status, 422);
  const future = await addRecord(db, record('future', 'p1', Date.now() + HOUR, null, { kind: 'observation' }));
  assert.equal(future.status, 422);
  assert.equal((await addRecord(db, record('pending', 'p1', BASE + HOUR, BASE + 3 * HOUR, { verified: false }))).status, 422);
  assert.equal((await addRecord(db, record('observation', 'p1', BASE + HOUR, null, { kind: 'observation', temperatureC: 600 }))).status, 200);
  assert.equal((await addRecord(db, record('at-limit', 'p2', BASE + HOUR, BASE + 3 * HOUR, { temperatureC: 500 }))).status, 200);
  const summary = await call(db, summaryGet, 'GET', 'summary');
  assert.equal(summary.body.summary.durationMs, 2 * HOUR);
  assert.equal(summary.body.summary.observationCount, 1);
});

test('point and history keyset pages have complete unique totals and page configs', async t => {
  const { db } = fixture(t);
  await seed(db, [point('p1'), point('p2'), point('p3')]);
  const first = await call(db, pointsGet, 'GET', 'points?limit=1');
  assert.equal(first.body.items[0].id, 'p1');
  assert.equal(first.body.configs.length, 1);
  const second = await call(db, pointsGet, 'GET', 'points?limit=1&cursor=' + encodeURIComponent(first.body.nextCursor));
  assert.equal(second.body.items[0].id, 'p2');
  assert.equal(second.body.total, 3);
  assert.equal((await addRecord(db, record())).status, 200);
  let cursor, ids = [];
  do {
    const result = await call(db, historyGet, 'GET', 'history?entityId=p1&limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    assert.equal(result.status, 200);
    assert.equal(result.body.total, 3);
    ids.push(...result.body.items.map(item => item.id)); cursor = result.body.nextCursor;
  } while (cursor);
  assert.equal(new Set(ids).size, 3);
});

// Populate all four tables directly so read tests do not benchmark write snapshots.
function queryFixture(db, size) {
  const insertPoint = db.sql.prepare('INSERT INTO temperature_points VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?)');
  const insertConfig = db.sql.prepare('INSERT INTO temperature_configs VALUES (?, ?, ?, 1, ?)');
  const insertRecord = db.sql.prepare('INSERT INTO temperature_records VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)');
  const insertAudit = db.sql.prepare("INSERT INTO temperature_audit VALUES (?, ?, ?, 'record', 'create', NULL, ?, 'seed', 'alice', ?, ?)");
  const template = point();
  db.sql.exec('BEGIN');
  for (let n = 1; n <= size; n++) {
    const key = String(n).padStart(5, '0');
    const { config, ...p } = { ...template, id: 'p' + key, tag: 'TAG-' + key, revision: 1 };
    const c = { ...config, id: 'c-' + p.id, pointId: p.id, revision: 1 };
    const r = { ...record('r' + key, p.id), revision: 1, status: 'active' };
    insertPoint.run(p.id, p.unit, p.tag, p.measurementType, BASE, BASE, JSON.stringify(p));
    insertConfig.run(c.id, p.id, BASE, JSON.stringify(c));
    insertRecord.run(r.id, p.id, c.id, r.kind, r.startAt, r.endAt, r.status, BASE, BASE, JSON.stringify(r));
    insertAudit.run('a' + key, r.id, p.id, JSON.stringify(r), BASE, 'req' + key);
  }
  db.sql.exec('COMMIT');
}

// Run the identical handler benchmark on either revision with TEMPERATURE_BENCH=1.
if (process.env.TEMPERATURE_BENCH === '1') test('temperature query benchmark', async t => {
  const { db } = fixture(t);
  queryFixture(db, 5000);
  const code = core.expandRegion(region(), '1', core.MATRIX, 1000).codes[0];
  const tube = 'summary?pointId=p05000&tubeCode=' + encodeURIComponent(code);
  for (const [handler, path] of [[pointsGet, 'points?pointId=p05000'], [recordsGet, 'records?pointId=p05000'],
    [historyGet, 'history?entityId=p05000'], [summaryGet, 'summary?pointId=p05000'], [summaryGet, tube], [summaryGet, tube + '&evidenceOnly=1']]) {
    const times = [];
    for (let i = 0; i < 9; i++) {
      const start = performance.now();
      const result = await call(db, handler, 'GET', path);
      if (i >= 2) times.push(performance.now() - start);
      assert.equal(result.status, 200);
      if (handler !== summaryGet) assert.equal(result.body.total, 1);
      if (path.startsWith(tube)) assert.equal(result.body.tubeEvidence.summary.recordCount, 1);
    }
    t.diagnostic(`${path} median ${times.sort((a, b) => a - b)[3].toFixed(2)} ms`);
  }
});

test('20001 rows per table: narrow reads use indexes, page-sized results and one transaction', async t => {
  const { db } = fixture(t);
  queryFixture(db, 20001);
  const batch = db.batch.bind(db);
  let plans = [], sizes = [];
  db.batch = async statements => {
    plans.push(statements.map(({ sql, args }) => db.sql.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join('\n')));
    const results = await batch(statements);
    sizes.push(results.map(r => r.results.length));
    return results;
  };
  const check = async (handler, path, expectedSizes) => {
    plans = []; sizes = [];
    const { status, body } = await call(db, handler, 'GET', path);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(sizes, [expectedSizes]);
    assert.doesNotMatch(plans[0].join('\n'), /SCAN (?:p\b|r\b|temperature_(?:points|records|configs|audit)\b)/);
    if (handler !== summaryGet) assert.equal(body.total, 1);
    return body;
  };
  const p = await check(pointsGet, 'points?pointId=p20001', [1, 2]);
  assert.equal(p.configs[0].id, 'c-p20001');
  assert.match(plans[0][1], /SEARCH p USING .*\(id=\?\)/);
  assert.match(plans[0][1], /SEARCH temperature_configs USING .*\(point_id=\?\)/);
  const r = await check(recordsGet, `records?pointId=p20001&from=${BASE + 2 * HOUR}&to=${BASE + 4 * HOUR}`, [1, 3]);
  assert.equal(r.items[0].id, 'r20001');
  for (const plan of plans[0]) assert.match(plan, /SEARCH r USING INDEX idx_temperature_records_point_time \(point_id=\? AND start_at<\?\)/);
  const h = await check(historyGet, 'history?entityId=p20001', [1, 1]);
  assert.equal(h.items[0].id, 'a20001');
  assert.match(plans[0][1], /idx_temperature_audit_entity_time/);
  assert.match(plans[0][1], /idx_temperature_audit_point_time/);
  assert.doesNotMatch(plans[0][1], /TEMP B-TREE/);
  const s = await check(summaryGet, 'summary?pointId=p20001&sys=SLB', [1, 1, 1]);
  assert.equal(s.summary.recordCount, 1);
  for (const [handler, path] of [[pointsGet, 'points'], [recordsGet, 'records']]) {
    const { body } = await call(db, handler, 'GET', path + '?limit=1');
    assert.equal(body.total, 20001);
    assert.equal(body.configs.length, 1);
    assert.equal(body.configs[0].pointId, 'p00001');
    if (handler === recordsGet) {
      assert.equal(body.points.length, 1);
      assert.match(plans.at(-1)[1], /idx_temperature_records_status_id/);
    }
    assert.ok(body.nextCursor);
  }
  db.sql.exec("UPDATE temperature_audit SET point_id = 'p20001' WHERE point_id <> 'p20001'");
  const first = await call(db, historyGet, 'GET', 'history?entityId=p20001&limit=1');
  const next = await call(db, historyGet, 'GET', 'history?entityId=p20001&limit=2&cursor=' + first.body.nextCursor);
  assert.equal(next.body.total, 20001);
  assert.deepEqual(next.body.items.map(item => item.id), ['a20000', 'a19999']);
});

test('100 ids with all filters and changed page size fit the D1 bind limit without omissions', async t => {
  const { db } = fixture(t);
  queryFixture(db, 101);
  const batch = db.batch.bind(db);
  db.batch = async statements => {
    for (const statement of statements) assert.ok(statement.args.length <= 100);
    return batch(statements);
  };
  const ids = Array.from({ length: 100 }, (_, i) => 'p' + String(i + 2).padStart(5, '0'));
  const q = `pointId=${ids.join(',')}&pointId=${ids[0]}&unit=1&sys=SLB&active=1&q=tAg-&from=${BASE + 2 * HOUR}&to=${BASE + 4 * HOUR}`;
  for (const [handler, path] of [[pointsGet, 'points'], [recordsGet, 'records']]) {
    const first = await call(db, handler, 'GET', `${path}?${q}&limit=1`);
    assert.equal(first.body.total, 100);
    assert.deepEqual(first.body.configs.map(c => c.pointId), ids.slice(0, 1));
    const last = await call(db, handler, 'GET', `${path}?limit=100&${q}&cursor=${first.body.nextCursor}`);
    assert.equal(last.body.total, 100);
    assert.equal(last.body.nextCursor, null);
    assert.deepEqual([...first.body.items, ...last.body.items].map(item => item.pointId || item.id), ids);
    assert.deepEqual(last.body.configs.map(c => c.pointId), ids.slice(1));
    if (handler === recordsGet) assert.deepEqual(last.body.points.map(p => p.id), ids.slice(1));
    const tooMany = await call(db, handler, 'GET', `${path}?${q}&pointId=p00001`);
    assert.equal(tooMany.status, 400);
  }
  const result = await call(db, summaryGet, 'GET', `summary?${q}&limit=1`);
  assert.equal(result.body.byPoint.length, 100);
  assert.equal(result.body.summary.recordCount, 100);
  assert.equal(result.body.summary.durationMs, HOUR);
});

test('summary rejects an oversized data set explicitly rather than silently truncating', async t => {
  const { db } = fixture(t);
  await seed(db);
  const result = await addRecord(db, record());
  assert.equal(result.status, 200);
  const item = result.body.item;
  const insert = db.sql.prepare('INSERT INTO temperature_records (id, point_id, config_id, kind, start_at, end_at, status, revision, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  db.sql.exec('BEGIN');
  for (let n = 0; n < 20000; n++) {
    const value = { ...item, id: 'bulk-' + n };
    insert.run(value.id, value.pointId, value.configId, value.kind, value.startAt, value.endAt, value.status, value.revision, value.createdAt, value.updatedAt, JSON.stringify(value));
  }
  db.sql.exec('COMMIT');
  const summary = await call(db, summaryGet, 'GET', 'summary');
  assert.equal(summary.status, 422);
  assert.equal(summary.body.code, 'DATASET_TOO_LARGE');
  assert.equal(summary.body.summary, undefined);
});


test('tube evidence reuses core matching across historical configs and installation clipping', async t => {
  const { db } = fixture(t);
  const created = await seed(db);
  const observation = await addRecord(db, record());
  assert.equal(observation.status, 200);
  const next = await call(db, configPost, 'POST', 'points/p1/configs', { requestId: 'tube-system-change', revision: 1, reason: '新增区域版本', config: config('tube-next', BASE + 4 * HOUR, 'GGRQ') }, 'alice', { id: 'p1' });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  const expansion = core.expandRegion(created.configs[0].regions[0], '1', core.MATRIX, 1000);
  assert.ok(expansion.codes.length > 0);
  const tubeCode = expansion.codes[0];
  const response = await call(db, summaryGet, 'GET', 'summary?tubeCode=' + encodeURIComponent(tubeCode) + '&installedAt=' + (BASE + 2 * HOUR));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const expected = core.summarizeTube(tubeCode, [next.body.item], [created.configs[0], next.body.config], [observation.body.item], { installedAt: BASE + 2 * HOUR });
  assert.deepEqual(response.body.tubeEvidence, JSON.parse(JSON.stringify(expected)));
  assert.equal(response.body.tubeEvidence.summary.durationMs, HOUR);
  assert.equal(response.body.tubeEvidence.areaSummary.durationMs, 2 * HOUR);
  assert.equal(response.body.tubeEvidence.summary.partialPeak, true);
  const light = await call(db, summaryGet, 'GET', 'summary?evidenceOnly=1&tubeCode=' + encodeURIComponent(tubeCode) + '&installedAt=' + (BASE + 2 * HOUR));
  assert.deepEqual(Object.keys(light.body).sort(), ['serverTime', 'tubeEvidence']);
  assert.ok(Number.isSafeInteger(light.body.serverTime));
  assert.deepEqual(light.body.tubeEvidence, response.body.tubeEvidence);
  const missing = await call(db, summaryGet, 'GET', 'summary?evidenceOnly=1');
  assert.ok(missing.body.byPoint && missing.body.summary);
  const unmapped = await call(db, summaryGet, 'GET', 'summary?evidenceOnly=1&unit=2&tubeCode=' + encodeURIComponent(tubeCode));
  assert.equal(unmapped.body.tubeEvidence.status, 'unmapped');
  assert.equal(unmapped.body.byPoint, undefined);
});

test('server assigns record config when omitted and retains original metadata on correction', async t => {
  const { db } = fixture(t);
  await seed(db);
  const input = record('assigned');
  delete input.configId;
  const first = await addRecord(db, input);
  assert.equal(first.status, 200);
  assert.equal(first.body.item.configId, 'c-p1');
  const corrected = await call(db, recordPut, 'PUT', 'records/assigned', { requestId: 'metadata-correct', revision: 1, record: { note: '复核完成', createdAt: 1, createdBy: 'replacement', revision: 999 }, reason: '复核' }, 'bob', { id: 'assigned' });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.item.createdAt, first.body.item.createdAt);
  assert.equal(corrected.body.item.createdBy, 'alice');
  assert.equal(corrected.body.item.updatedBy, 'bob');
  assert.equal(corrected.body.item.revision, 2);
});


test('maximum 100-point batch succeeds atomically while 101 points is rejected', async t => {
  const { db } = fixture(t);
  const points = Array.from({ length: 100 }, (_, n) => point('p' + n));
  const result = await call(db, pointsPost, 'POST', 'points', { requestId: 'max-batch', points });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.items.length, 100);
  assert.equal(result.body.configs.length, 100);
  assert.equal(count(db, 'temperature_points'), 100);
  assert.equal(count(db, 'temperature_configs'), 100);
  assert.equal(count(db, 'temperature_audit'), 200);
  assert.equal(count(db, 'temperature_tx_guard'), 0);
  const tooMany = await call(db, pointsPost, 'POST', 'points', { requestId: 'oversized-batch', points: [...points, point('extra')] });
  assert.equal(tooMany.status, 422);
  assert.equal(count(db, 'temperature_requests'), 1);
});

test('unconfirmed mapping and unknown limit remain explicit and do not invent exposure', async t => {
  const { db } = fixture(t);
  const input = point('unknown', { config: { ...config('c-unknown'), limitC: null, limitBasis: '', mappingConfirmed: false, mappingBasis: '' } });
  const initial = await seed(db, [input]);
  assert.equal(initial.configs[0].limitC, null);
  assert.equal(initial.configs[0].mappingConfirmed, false);
  const unknownInterval = await addRecord(db, record('unknown-interval', 'unknown'));
  assert.equal(unknownInterval.status, 422);
  const added = await addRecord(db, record('unknown-r', 'unknown', BASE + HOUR, null, { kind: 'observation' }));
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const summary = await call(db, summaryGet, 'GET', 'summary?pointId=unknown');
  assert.equal(summary.status, 200);
  assert.equal(summary.body.summary.durationMs, 0);
  assert.equal(summary.body.byPoint[0].configs[0].limitC, null);
});


test('inserting config cannot reassign an existing observation or void record to another version', async t => {
  const { db } = fixture(t);
  const created = await seed(db);
  assert.equal((await addRecord(db, record('historic-observation', 'p1', BASE + 3 * HOUR, null, { kind: 'observation' }))).status, 200);
  const attempt = async requestId => call(db, configPost, 'POST', 'points/p1/configs', { requestId, revision: 1, reason: '插入历史版本', config: config('historical-insert', BASE + 2 * HOUR) }, 'alice', { id: 'p1' });
  assert.equal((await attempt('insert-before-active')).status, 422);
  const voided = await call(db, recordPut, 'PUT', 'records/historic-observation', { requestId: 'void-historical', revision: 1, record: { status: 'void' }, reason: '重复记录作废' }, 'alice', { id: 'historic-observation' });
  assert.equal(voided.status, 200);
  assert.equal((await attempt('insert-before-void')).status, 422);
  const data = await call(db, pointsGet, 'GET', 'points');
  assert.deepEqual(data.body.configs, created.configs);
  assert.equal(data.body.items[0].revision, 1);
  assert.equal(count(db, 'temperature_configs'), 1);
});

test('many points mapped to one tube retain their evidence while duration is a union', async t => {
  const { db } = fixture(t);
  const created = await seed(db, [point('p1'), point('p2')]);
  assert.equal((await addRecord(db, record('first-area', 'p1', BASE + HOUR, BASE + 3 * HOUR))).status, 200);
  assert.equal((await addRecord(db, record('second-area', 'p2', BASE + 2 * HOUR, BASE + 4 * HOUR))).status, 200);
  const tubeCode = core.expandRegion(created.configs[0].regions[0], '1', core.MATRIX, 1000).codes[0];
  const response = await call(db, summaryGet, 'GET', 'summary?tubeCode=' + encodeURIComponent(tubeCode));
  assert.equal(response.status, 200);
  assert.equal(response.body.summary.durationMs, 3 * HOUR);
  assert.equal(response.body.byPoint.reduce((sum, item) => sum + item.summary.durationMs, 0), 4 * HOUR);
  assert.equal(response.body.tubeEvidence.points.length, 2);
  assert.equal(response.body.tubeEvidence.summary.durationMs, 3 * HOUR);
  assert.equal(response.body.tubeEvidence.summary.mergedCount, 1);
  assert.equal(response.body.durationSemantics, 'union_across_points_not_sum');
});

test('config append and record correction cannot race to create a crossing interval', async t => {
  const { db, second } = fixture(t);
  await seed(db);
  assert.equal((await addRecord(db, record())).status, 200);
  let winner;
  db.beforeWrite = async () => { winner = await call(second, recordPut, 'PUT', 'records/r1', { requestId: 'extend-first', revision: 1, record: { endAt: BASE + 5 * HOUR }, reason: '确认结束时间' }, 'bob', { id: 'r1' }); };
  const blockedConfig = await call(db, configPost, 'POST', 'points/p1/configs', { requestId: 'crossing-config', revision: 1, reason: '新限值生效', config: config('c-crossing', BASE + 4 * HOUR) }, 'alice', { id: 'p1' });
  assert.equal(winner.status, 200);
  assert.equal(blockedConfig.status, 409);
  assert.equal(count(db, 'temperature_configs'), 1);
  db.beforeWrite = async () => { winner = await call(second, configPost, 'POST', 'points/p1/configs', { requestId: 'boundary-first', revision: 1, reason: '新限值生效', config: config('c-boundary', BASE + 6 * HOUR) }, 'bob', { id: 'p1' }); };
  const blockedCorrection = await call(db, recordPut, 'PUT', 'records/r1', { requestId: 'extend-second', revision: 2, record: { endAt: BASE + 7 * HOUR }, reason: '确认结束时间' }, 'alice', { id: 'r1' });
  assert.equal(winner.status, 200);
  assert.equal(blockedCorrection.status, 409);
  assert.equal(blockedCorrection.body.current.endAt, BASE + 5 * HOUR);
  assert.equal(blockedCorrection.body.current.revision, 2);
  assert.equal(count(db, 'temperature_configs'), 2);
  assert.equal(count(db, 'temperature_audit'), 6);
  assert.equal(count(db, 'temperature_requests'), 4);
});

test('closed and open intervals require a nonblank note without writing rejected data', async t => {
  const { db } = fixture(t);
  await seed(db);
  let n = 0;
  for (const endAt of [BASE + 3 * HOUR, null]) {
    for (const note of ['', ' \t\n ', undefined]) {
      const input = record('blank-note-' + n++, 'p1', BASE + HOUR, endAt, { note });
      const response = await addRecord(db, input);
      assert.equal(response.status, 422, JSON.stringify(response.body));
      assert.equal(response.body.code, 'VALIDATION_FAILED');
      assert.ok(response.body.errors.length > 0);
    }
  }
  assert.equal(count(db, 'temperature_records'), 0);
  assert.equal(count(db, 'temperature_audit'), 2);
  assert.equal(count(db, 'temperature_requests'), 1);
  assert.equal(count(db, 'temperature_tx_guard'), 0);
});

test('clearing closed or open interval notes is rejected without changing revisions or history', async t => {
  const { db } = fixture(t);
  await seed(db);
  for (const [recordId, endAt] of [['closed-note', BASE + 3 * HOUR], ['open-note', null]]) {
    const created = await addRecord(db, record(recordId, 'p1', BASE + HOUR, endAt));
    assert.equal(created.status, 200);
    const beforeAudit = count(db, 'temperature_audit');
    const beforeRequests = count(db, 'temperature_requests');
    const response = await call(db, recordPut, 'PUT', 'records/' + recordId, { requestId: 'clear-' + recordId, revision: 1, record: { note: ' \t ' }, reason: '业务编辑' }, 'bob', { id: recordId });
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.equal(response.body.code, 'VALIDATION_FAILED');
    const saved = JSON.parse(db.sql.prepare('SELECT payload FROM temperature_records WHERE id = ?').get(recordId).payload);
    assert.deepEqual(saved, created.body.item);
    assert.equal(count(db, 'temperature_audit'), beforeAudit);
    assert.equal(count(db, 'temperature_requests'), beforeRequests);
  }
});

test('observations allow blank notes on creation and correction and never accumulate duration', async t => {
  const { db } = fixture(t);
  await seed(db);
  const created = await addRecord(db, record('blank-observation', 'p1', BASE + HOUR, null, { kind: 'observation', note: '' }));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.item.note, '');
  const corrected = await call(db, recordPut, 'PUT', 'records/blank-observation', { requestId: 'blank-observation-edit', revision: 1, record: { note: '  ', temperatureC: 560 }, reason: '复核温度' }, 'bob', { id: 'blank-observation' });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
  assert.equal(corrected.body.item.note, '');
  assert.equal(corrected.body.item.revision, 2);
  const summary = await call(db, summaryGet, 'GET', 'summary');
  assert.equal(summary.body.summary.durationMs, 0);
  assert.equal(summary.body.summary.observationCount, 1);
});
