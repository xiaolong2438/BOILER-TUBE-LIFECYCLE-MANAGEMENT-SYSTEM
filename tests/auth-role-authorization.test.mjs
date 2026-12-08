import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { D1 } from './fixtures/temperature/d1-adapter.mjs';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequestGet as storageGet, onRequestPut as storagePut, onRequestDelete as storageDelete } from '../functions/api/storage/[key].js';
import { onRequestGet as pointsGet, onRequestPost as pointsPost } from '../functions/api/temperature/points.js';
import { onRequestPut as pointPut } from '../functions/api/temperature/points/[id].js';
import { onRequestPost as configPost } from '../functions/api/temperature/points/[id]/configs.js';
import { onRequestGet as recordsGet, onRequestPost as recordPost } from '../functions/api/temperature/records.js';
import { onRequestPut as recordPut } from '../functions/api/temperature/records/[id].js';
import { onRequestGet as summaryGet } from '../functions/api/temperature/summary.js';
import { onRequestGet as historyGet } from '../functions/api/temperature/history.js';
import { onRequestPost as chatPost } from '../functions/api/llm/chat.js';
import { onRequestGet as llmStatus } from '../functions/api/llm/status.js';
import { onRequestGet as llmModels } from '../functions/api/llm/models.js';
import { onRequestPost as passwordPost } from '../functions/api/auth/password.js';
import { createPasswordRecord, verifyPassword } from '../functions/api/auth/_password.mjs';

const BASE = 1704067200000;
const SCHEMAS = ['0001_init.sql', '0002_temperature.sql'].map(name => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bt-auth-roles-'));
  const db = new D1(join(directory, 'isolated.sqlite'));
  SCHEMAS.forEach(schema => db.sql.exec(schema));
  for (const role of ['viewer', 'user', 'editor', 'admin', 'unknown']) {
    db.sql.prepare('INSERT INTO users (username, role, password_hash, salt, iterations) VALUES (?, ?, ?, ?, ?)')
      .run('synthetic-' + role, role, 'synthetic-password-hash', 'synthetic-salt', 1);
    db.sql.prepare('INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)')
      .run('session-' + role, 'synthetic-' + role, '2999-01-01 00:00:00');
  }
  const writes = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = sql => {
    if (/^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) writes.push(sql);
    return originalPrepare(sql);
  };
  t.after(() => { db.sql.close(); rmSync(directory, { recursive: true, force: true }); });
  return { db, writes };
}

function context(db, method, path, body, role = 'viewer', params = {}, extraHeaders = {}) {
  return {
    env: { DB: db, LLM_API_KEY: 'synthetic-server-key', LLM_MODEL: 'synthetic-model' },
    params,
    request: new Request('https://synthetic.example/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(role ? { Cookie: 'bt_session=session-' + role } : {}), ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  };
}

function point(id = 'synthetic-point') {
  const matrix = globalThis.BTOvertemperatureCore.MATRIX.find(item => item.sys === 'SLB');
  return {
    id, unit: '1', tag: id.toUpperCase(), name: '隔离合成权限测点', measurementType: 'tube_wall', active: true,
    config: { id: 'config-' + id, effectiveFrom: BASE, regions: [{ sys: matrix.sys, comp: matrix.comp, wall: matrix.wall ?? null,
      spaces: null, posFrom: null, posTo: null, pos2From: null, pos2To: null, tubeFrom: 1, tubeTo: 1,
      dirs: null, parts: null, corners: null, layers: null, nozzles: null }],
    mappingConfirmed: true, mappingBasis: '隔离权限测试', limitC: 500, limitBasis: '合成测试限值' }
  };
}

function record(id = 'synthetic-record') {
  return { id, pointId: 'synthetic-point', configId: 'config-synthetic-point', kind: 'observation',
    startAt: BASE + 3600000, endAt: null, temperatureC: 520, verified: false, note: '隔离合成权限记录' };
}

async function seed(db) {
  const points = await pointsPost(context(db, 'POST', 'temperature/points', { requestId: 'seed-point', points: [point()] }, 'user'));
  assert.equal(points.status, 200, await points.text());
  const records = await recordPost(context(db, 'POST', 'temperature/records', { requestId: 'seed-record', record: record() }, 'user'));
  assert.equal(records.status, 200, await records.text());
  db.sql.prepare('INSERT INTO app_kv (key, value) VALUES (?, ?)').run('synthetic-value', JSON.stringify({ preserved: true }));
}

function businessSnapshot(db) {
  return Object.fromEntries(['app_kv', 'temperature_points', 'temperature_configs', 'temperature_records', 'temperature_audit', 'temperature_requests', 'temperature_tx_guard']
    .map(table => [table, db.sql.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all()]));
}

test('viewer, unknown roles and anonymous clients cannot directly invoke shared-data mutations', async t => {
  const { db, writes } = fixture(t);
  await seed(db);
  const original = businessSnapshot(db);
  writes.length = 0;
  const mutations = [
    [storagePut, 'PUT', 'storage/synthetic-value', { value: { replaced: true } }, { key: 'synthetic-value' }],
    [storageDelete, 'DELETE', 'storage/synthetic-value', undefined, { key: 'synthetic-value' }],
    [pointsPost, 'POST', 'temperature/points', { requestId: 'viewer-create-point', points: [point('viewer-new-point')] }, {}],
    [pointPut, 'PUT', 'temperature/points/synthetic-point', { requestId: 'viewer-edit-point', revision: 1, name: 'forbidden', reason: '隔离测试' }, { id: 'synthetic-point' }],
    [configPost, 'POST', 'temperature/points/synthetic-point/configs', { requestId: 'viewer-config', revision: 1, config: { ...point().config, id: 'viewer-new-config', effectiveFrom: BASE + 7200000 }, reason: '隔离测试' }, { id: 'synthetic-point' }],
    [recordPost, 'POST', 'temperature/records', { requestId: 'viewer-create-record', record: record('viewer-new-record') }, {}],
    [recordPut, 'PUT', 'temperature/records/synthetic-record', { requestId: 'viewer-edit-record', revision: 1, record: { note: 'forbidden' }, reason: '隔离测试' }, { id: 'synthetic-record' }],
    [recordPut, 'PUT', 'temperature/records/synthetic-record', { requestId: 'viewer-void-record', revision: 1, record: { status: 'void' }, reason: '隔离测试' }, { id: 'synthetic-record' }]
  ];
  for (const role of ['viewer', 'unknown', null]) {
    for (const [handler, method, path, body, params] of mutations) {
      const input = context(db, method, path, body, role, params);
      const response = await handler(input);
      assert.equal(response.status, role ? 403 : 401, method + ' ' + path);
      assert.equal((await response.json()).code, role ? 'FORBIDDEN' : 'UNAUTHORIZED');
      assert.equal(input.request.bodyUsed, false, 'reject before parsing a potentially expensive body');
      assert.deepEqual(businessSnapshot(db), original, 'rejected mutation must preserve every business/audit/idempotency table');
    }
  }
  assert.deepEqual(writes, [], 'authorization must reject before preparing any business write');
});

test('role changes and removed sessions take effect without trusting a client-side role snapshot', async t => {
  const { db } = fixture(t);
  const input = () => context(db, 'PUT', 'storage/role-change', { value: { synthetic: true } }, 'user', { key: 'role-change' });
  assert.equal((await storagePut(input())).status, 200);
  db.sql.prepare('UPDATE users SET role = ? WHERE username = ?').run('viewer', 'synthetic-user');
  assert.equal((await storagePut(input())).status, 403);
  db.sql.prepare('DELETE FROM sessions WHERE username = ?').run('synthetic-user');
  assert.equal((await storagePut(input())).status, 401);
});

test('URL, headers and JSON role claims cannot promote a real viewer session', async t => {
  const { db, writes } = fixture(t);
  await seed(db);
  writes.length = 0;
  for (const role of ['viewer', 'unknown', null]) {
    const input = context(db, 'PUT', 'storage/synthetic-value?assistantRole=admin&role=admin',
      { value: { replaced: true }, role: 'admin', username: 'synthetic-admin' }, role, { key: 'synthetic-value' },
      { 'X-Role': 'admin', 'X-User-Role': 'admin', 'X-Username': 'synthetic-admin', Authorization: 'Bearer session-admin' });
    // Passing through middleware must not turn client-supplied roles into authority.
    const response = await middleware({ ...input, next: () => storagePut(input) });
    assert.equal(response.status, role ? 403 : 401);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(JSON.parse(db.sql.prepare('SELECT value FROM app_kv WHERE key = ?').get('synthetic-value').value), { preserved: true });
});

test('viewer can read shared values, points, records, summaries and audit history', async t => {
  const { db, writes } = fixture(t);
  await seed(db);
  writes.length = 0;
  for (const [handler, path, params] of [
    [storageGet, 'storage/synthetic-value', { key: 'synthetic-value' }],
    [pointsGet, 'temperature/points', {}], [recordsGet, 'temperature/records', {}],
    [summaryGet, 'temperature/summary', {}], [historyGet, 'temperature/history?entityId=synthetic-point', {}]
  ]) {
    const input = context(db, 'GET', path, undefined, 'viewer', params);
    const response = await middleware({ ...input, next: () => handler(input) });
    assert.equal(response.status, 200, path);
  }
  assert.deepEqual(writes, []);
});

test('user, editor and admin retain storage and temperature write access', async t => {
  const { db } = fixture(t);
  for (const role of ['user', 'editor', 'admin']) {
    const stored = await storagePut(context(db, 'PUT', 'storage/' + role, { value: { role } }, role, { key: role }));
    assert.equal(stored.status, 200, role);
    const created = await pointsPost(context(db, 'POST', 'temperature/points', { requestId: role + '-create', points: [point('point-' + role)] }, role));
    assert.equal(created.status, 200, await created.text());
    const removed = await storageDelete(context(db, 'DELETE', 'storage/' + role, undefined, role, { key: role }));
    assert.equal(removed.status, 200, role);
  }
});

test('server-key LLM chat is an editor capability; viewer may inspect model availability', async t => {
  const { db, writes } = fixture(t);
  const forwarded = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    forwarded.push({ url, method: options.method || 'GET' });
    return new Response(JSON.stringify({ data: [{ id: 'synthetic-model' }], choices: [] }));
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const role of ['viewer', 'unknown', null]) {
    const response = await chatPost(context(db, 'POST', 'llm/chat?assistantRole=admin', { messages: [{ role: 'user', content: '隔离合成测试' }] }, role));
    assert.equal(response.status, role ? 403 : 401);
    assert.equal(forwarded.length, 0);
  }
  assert.equal((await llmStatus(context(db, 'GET', 'llm/status', undefined))).status, 200);
  assert.equal((await llmModels(context(db, 'GET', 'llm/models', undefined))).status, 200);
  assert.deepEqual(forwarded.map(item => item.method), ['GET']);
  for (const role of ['user', 'editor', 'admin']) {
    const response = await chatPost(context(db, 'POST', 'llm/chat', { messages: [{ role: 'user', content: '隔离合成测试' }] }, role));
    assert.equal(response.status, 200, role);
  }
  assert.deepEqual(writes, []);
});

test('viewer can still change their own password and revoke their sessions', async t => {
  const { db } = fixture(t);
  const oldPassword = 'synthetic-old-password';
  const newPassword = 'synthetic-new-password';
  const password = await createPasswordRecord(oldPassword);
  db.sql.prepare('UPDATE users SET password_hash = ?, salt = ?, iterations = ? WHERE username = ?')
    .run(password.hash, password.salt, password.iterations, 'synthetic-viewer');
  const response = await passwordPost(context(db, 'POST', 'auth/password', {
    currentPassword: oldPassword, newPassword, confirmPassword: newPassword
  }));
  assert.equal(response.status, 200);
  const current = db.sql.prepare('SELECT * FROM users WHERE username = ?').get('synthetic-viewer');
  assert.equal(current.role, 'viewer');
  assert.ok(await verifyPassword(newPassword, current));
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM sessions WHERE username = ?').get('synthetic-viewer').n, 0);
});
