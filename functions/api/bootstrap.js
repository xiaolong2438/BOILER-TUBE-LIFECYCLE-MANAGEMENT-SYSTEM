import { getSession, jsonResponse } from './auth/_shared.mjs';

// One indexed read for returning clients. A missing legacy key also avoids a
// second request on installations that have never stored drawings.
const keys = ['boiler_user_db', 'boiler_material_library', 'boiler_design_drawings_meta', 'boiler_design_drawings'];

export async function onRequestGet({ env, request, data }) {
  const session = await getSession(env, request, data);
  if(!session) return jsonResponse({ authenticated: false }, { status: 401 });
  const start = performance.now();
  const result = await env.DB.prepare('SELECT key, updated_at FROM app_kv WHERE key IN (?, ?, ?, ?)')
    .bind(...keys).all();
  if(result.success === false || !Array.isArray(result.results)) {
    return jsonResponse({ error: 'Versions unavailable' }, { status: 503 });
  }
  const versions = Object.fromEntries(keys.map(key => [key, null]));
  for(const row of result.results) {
    if(!keys.includes(row.key) || !row.updated_at) return jsonResponse({ error: 'Invalid version' }, { status: 503 });
    versions[row.key] = row.updated_at;
  }
  return jsonResponse({
    session: { authenticated: true, username: session.username, role: session.role || 'user', expiresAt: session.expires_at },
    versions
  }, { headers: { 'Server-Timing': `db;dur=${(performance.now() - start).toFixed(2)}` } });
}
