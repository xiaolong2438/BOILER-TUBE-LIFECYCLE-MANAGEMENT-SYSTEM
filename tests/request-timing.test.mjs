import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { D1 } from './fixtures/temperature/d1-adapter.mjs';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequestGet as session } from '../functions/api/auth/session.js';
import { onRequestPost as logout } from '../functions/api/auth/logout.js';
import { onRequestGet as points, onRequestPost as createPoints } from '../functions/api/temperature/points.js';

function fixture(t) {
  const db = new D1(':memory:');
  t.after(() => db.close());
  for (const name of ['0001_init', '0002_temperature']) {
    db.sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  db.sql.exec(`INSERT INTO users (username, role, password_hash, salt, iterations)
               VALUES ('alice', 'editor', 'fixture', 'fixture', 1);
               INSERT INTO sessions (token, username, expires_at)
               VALUES ('fixture-token', 'alice', '2999-01-01 00:00:00');`);
  const calls = { auth: 0, batches: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    if (/FROM sessions JOIN users/i.test(sql)) calls.auth++;
    return prepare(sql);
  };
  const batch = db.batch.bind(db);
  db.batch = statements => { calls.batches++; return batch(statements); };
  return { db, calls };
}

function context(db, path, method = 'GET') {
  return {
    env: { DB: db }, data: { trace: 'keep' },
    request: new Request('https://synthetic.example/api/' + path, {
      method, headers: { Cookie: 'bt_session=fixture-token' },
      ...(method === 'POST' ? { body: '{' } : {})
    })
  };
}

function compose(input, handler) {
  // Pages can pass a different Request instance while sharing the same data.
  return middleware({ ...input, next: () => handler({ ...input, request: input.request.clone() }) });
}

function checkTimings(response, existing = []) {
  const metrics = response.headers.get('Server-Timing').split(/,\s*/);
  const names = [...existing, 'auth', 'handler', 'total'];
  assert.equal(metrics.length, names.length);
  names.forEach((name, index) => assert.match(metrics[index], new RegExp(`^${name};dur=\\d+\\.\\d+$`)));
  const [auth, handler, total] = metrics.slice(-3).map(metric => Number(metric.split('=')[1]));
  assert.ok(Math.abs(auth + handler - total) < 0.02);
}

import { onRequestGet as bootstrap } from '../functions/api/bootstrap.js';

test('session and bootstrap can use the unchanged Pages context with one D1 auth read each', async t => {
  const { db, calls } = fixture(t);
  db.sql.exec(`INSERT INTO app_kv VALUES ('boiler_user_db', '{}', '2026-01-01 00:00:00')`);
  const queries = [], prepare = db.prepare.bind(db);
  db.prepare = sql => { queries.push(sql); return prepare(sql); };
  for (const path of ['auth/session', 'bootstrap']) {
    queries.length = 0;
    const input = context(db, path);
    const combined = path === 'bootstrap';
    const response = await compose(input, combined ? bootstrap : session);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(queries.length, combined ? 2 : 1);
    const body = await response.json();
    if (combined) {
      assert.doesNotMatch(queries[1], /value/i);
      assert.deepEqual(body.versions, { boiler_user_db: '2026-01-01 00:00:00', boiler_material_library: null,
        boiler_design_drawings_meta: null, boiler_design_drawings: null });
    }
    assert.deepEqual(combined ? body.session : body, {
      authenticated: true, username: 'alice', role: 'editor', expiresAt: '2999-01-01 00:00:00'
    });
    checkTimings(response, combined ? ['db'] : []);
    assert.deepEqual(input.data, { trace: 'keep' });
  }
  assert.deepEqual(calls, { auth: 2, batches: 0 });
});

test('temperature reads preserve db and compute with one auth lookup and one business batch', async t => {
  const { db, calls } = fixture(t);
  db.sql.exec("UPDATE users SET role = 'viewer'");
  const response = await compose(context(db, 'temperature/points'), points);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal((await response.json()).total, 0);
  checkTimings(response, ['db', 'compute']);
  assert.deepEqual(calls, { auth: 1, batches: 1 });
});

test('temperature writes recheck role on each request and revocation stops the next read', async t => {
  const { db, calls } = fixture(t);
  const write = () => compose(context(db, 'temperature/points', 'POST'), createPoints);
  const editor = await write();
  assert.equal(editor.status, 400);
  assert.equal((await editor.json()).code, 'INVALID_JSON'); // editor reaches body parsing
  assert.equal(editor.headers.has('Server-Timing'), false);
  db.sql.exec("UPDATE users SET role = 'viewer'");
  const viewer = await write();
  assert.equal(viewer.status, 403);
  assert.equal((await viewer.json()).code, 'FORBIDDEN');
  assert.equal(viewer.headers.get('Cache-Control'), 'no-store');
  db.sql.exec('DELETE FROM sessions');
  const revoked = await compose(context(db, 'temperature/points'), () => assert.fail('revoked request reached handler'));
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get('Cache-Control'), 'no-store');
  assert.equal(revoked.headers.has('Server-Timing'), false);
  assert.deepEqual(calls, { auth: 3, batches: 0 });
});

test('copying Pages data into a separate context does not transfer authentication', async t => {
  const { db, calls } = fixture(t);
  const response = await compose(context(db, 'auth/session'), async input => {
    assert.equal((await session(input)).status, 200);
    db.sql.exec('DELETE FROM sessions');
    return session({ ...input, data: { ...input.data } });
  });
  assert.equal(response.status, 401);
  assert.deepEqual(calls, { auth: 2, batches: 0 });
});

test('standalone handlers authenticate independently even with the same Request and data', async t => {
  const { db, calls } = fixture(t);
  const input = context(db, 'auth/session');
  assert.equal((await compose(input, session)).status, 200);
  assert.equal((await session(input)).status, 200);
  db.sql.exec('DELETE FROM sessions');
  const denied = await session(input);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await denied.json(), { authenticated: false });
  const { env, request } = context(db, 'temperature/points');
  assert.equal((await points({ env, request })).status, 401);
  assert.deepEqual(calls, { auth: 4, batches: 0 });
});

test('HEAD keeps downstream status and headers while public logout skips middleware auth', async t => {
  const { db, calls } = fixture(t);
  const head = await compose(context(db, 'storage/example', 'HEAD'), () => new Response(null, {
    status: 304, headers: { ETag: '"v1"', 'Server-Timing': 'storage;dur=1.25' }
  }));
  assert.equal(head.status, 304);
  assert.equal(head.headers.get('ETag'), '"v1"');
  checkTimings(head, ['storage']);
  const response = await compose(context(db, 'auth/logout', 'POST'), logout);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal(response.headers.has('Server-Timing'), false);
  assert.deepEqual(calls, { auth: 1, batches: 0 });
});
