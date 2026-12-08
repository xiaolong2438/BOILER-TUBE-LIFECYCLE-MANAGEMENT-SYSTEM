import test from 'node:test';
import assert from 'node:assert/strict';
import { getCookie, getSession } from '../functions/api/auth/_shared.mjs';
import { onRequest } from '../functions/_middleware.js';
import { onRequestPost as logout } from '../functions/api/auth/logout.js';

function request(path, cookie) {
  return new Request('https://synthetic.example' + path, { headers: { Cookie: cookie } });
}

const noDatabase = {
  prepare() { throw new Error('Invalid or missing session cookies must not query the database'); }
};

test('malformed session cookies are treated as unauthenticated rather than throwing', async () => {
  for (const cookie of ['bt_session=%', 'other=ok; bt_session=%E0%A4%A', 'bt_session=%FF']) {
    const input = request('/api/auth/session', cookie);
    assert.equal(getCookie(input, 'bt_session'), '');
    assert.equal(await getSession({ DB: noDatabase }, input), null);

    const response = await onRequest({
      env: { DB: noDatabase }, request: input,
      next() { throw new Error('Unauthenticated API request must not pass middleware'); }
    });
    assert.equal(response.status, 401);
  }
});

test('login page remains accessible and logout expires a malformed cookie', async () => {
  const response = await onRequest({
    env: { DB: noDatabase }, request: request('/login', 'bt_session=%'),
    next: () => new Response('login page')
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'login page');

  const loggedOut = await logout({
    env: { DB: noDatabase }, request: request('/api/auth/logout', 'bt_session=%')
  });
  assert.equal(loggedOut.status, 200);
  assert.match(loggedOut.headers.get('Set-Cookie'), /bt_session=;.*Max-Age=0/);
});

test('valid encoded cookies still resolve sessions and can be logged out', async () => {
  const tokens = [];
  const env = { DB: { prepare: () => ({ bind(token) {
    tokens.push(token);
    return {
      first: async () => ({ username: 'synthetic-user', role: 'user', expires_at: '2099-01-01 00:00:00' }),
      run: async () => ({ meta: { changes: 1 } })
    };
  } }) } };
  const input = request('/api/auth/session', 'unrelated=%; bt_session=synthetic%2Dtoken');
  assert.equal((await getSession(env, input)).username, 'synthetic-user');
  assert.equal((await onRequest({ env, request: input, next: () => new Response('ok') })).status, 200);
  assert.equal((await logout({ env, request: input })).status, 200);
  assert.deepEqual(tokens, ['synthetic-token', 'synthetic-token', 'synthetic-token']);
});
