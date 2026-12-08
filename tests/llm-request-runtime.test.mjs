import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/llm/chat.js';

const env = {
  LLM_API_KEY: 'synthetic-test-key', LLM_MODEL: 'synthetic-model',
  DB: { prepare(sql) {
    assert.match(sql, /^SELECT sessions\.username, users\.role, sessions\.expires_at FROM sessions JOIN users/);
    return { bind(token) {
      assert.equal(token, 'synthetic-editor-session');
      return { first: async () => ({ username: 'synthetic-editor', role: 'editor', expires_at: '2999-01-01 00:00:00' }) };
    } };
  } }
};

test('LLM body byte limit also rejects oversized bodies without a trustworthy Content-Length', async (t) => {
  let upstreamCalls = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { upstreamCalls += 1; return new Response('{}'); };
  t.after(() => { globalThis.fetch = previousFetch; });
  // Every individual message is valid, but their UTF-8 bytes exceed 6 MiB.
  const body = JSON.stringify({ messages: Array.from({ length: 36 }, () => ({ role: 'user', content: '测'.repeat(64000) })) });
  for (const headers of [{}, { 'Content-Length': '1' }]) {
    const response = await onRequestPost({
      env,
      request: new Request('https://synthetic.example/api/llm/chat', {
        method: 'POST', headers: { Cookie: 'bt_session=synthetic-editor-session', 'Content-Type': 'application/json', ...headers }, body
      })
    });
    assert.equal(response.status, 413);
    assert.equal(upstreamCalls, 0, 'oversized payload must never be forwarded with the server key');
  }
});

test('LLM accepts normal requests and rejects malformed JSON without forwarding it', async (t) => {
  const forwarded = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    forwarded.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'synthetic result' } }] }));
  };
  t.after(() => { globalThis.fetch = previousFetch; });
  const context = body => ({
    env, request: new Request('https://synthetic.example/api/llm/chat', {
      method: 'POST', headers: { Cookie: 'bt_session=synthetic-editor-session' }, body
    })
  });
  const valid = await onRequestPost(context(JSON.stringify({ messages: [{ role: 'user', content: '合成测试' }] })));
  assert.equal(valid.status, 200);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].model, env.LLM_MODEL);
  assert.equal((await onRequestPost(context('{'))).status, 400);
  assert.equal(forwarded.length, 1);
});
