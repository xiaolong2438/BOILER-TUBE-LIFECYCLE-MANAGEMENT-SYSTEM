const MAX_KEYS = 80;
const MAX_BYTES = 8192;
const DRAWING_KEY = /^boiler_drawing_(?:content|thumb):[A-Za-z0-9_-]{1,64}$/;

function reply(payload, status = 200) {
  return Response.json(payload, { status, headers: { 'Cache-Control': 'no-store' } });
}

// 与 storage GET 一样由中间件校验会话。即使没有 Content-Length 也限制输入大小。
export async function onRequestPost({ env, request }) {
  let keys;
  try {
    const reader = request.body.getReader();
    const bytes = new Uint8Array(MAX_BYTES);
    let size = 0;
    while(true) {
      const { done, value } = await reader.read();
      if(done) break;
      if(size + value.length > MAX_BYTES) {
        await reader.cancel();
        return reply({ error: 'Request too large' }, 413);
      }
      bytes.set(value, size);
      size += value.length;
    }
    keys = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size))).keys;
  } catch {
    return reply({ error: 'Invalid JSON' }, 400);
  }
  if(!Array.isArray(keys) || !keys.length || keys.length > MAX_KEYS ||
    keys.some(key => typeof key !== 'string' || !DRAWING_KEY.test(key)) || new Set(keys).size !== keys.length) {
    return reply({ error: 'Invalid drawing keys' }, 400);
  }

  // LEFT JOIN 让缺失键也有明确的结果行，查询失败或结果不完整时不可推断为缺失。
  const sql = `WITH requested(key) AS (VALUES ${keys.map(() => '(?)').join(',')})
    SELECT requested.key, app_kv.updated_at FROM requested LEFT JOIN app_kv ON app_kv.key = requested.key`;
  try {
    const { success, results } = await env.DB.prepare(sql).bind(...keys).all();
    if(!success || !Array.isArray(results) || results.length !== keys.length) throw new Error('Incomplete probe');
    // app_kv.updated_at 为 NOT NULL，只有未匹配的行才会返回 NULL。
    return reply({ results: results.map(({ key, updated_at }) => ({ key, found: updated_at !== null, updatedAt: updated_at })) });
  } catch {
    return reply({ error: 'Drawing probe failed' }, 500);
  }
}
