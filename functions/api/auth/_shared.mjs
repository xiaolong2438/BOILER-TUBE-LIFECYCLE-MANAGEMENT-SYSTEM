export function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(init.headers || {})
    }
  });
}

export function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for(const segment of header.split(';')) {
    const part = segment.trim();
    const index = part.indexOf('=');
    if(index < 0 || part.slice(0, index) !== name) continue;
    // 浏览器可能保留损坏的旧 cookie；解码失败应视为未登录，不能阻断登录或退出。
    try { return decodeURIComponent(part.slice(index + 1)); } catch { return ''; }
  }
  return '';
}

export function sessionCookie(token, expiresAt) {
  return [
    `bt_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Expires=${expiresAt.toUTCString()}`
  ].join('; ');
}

export function sqliteTimestamp(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

// Pages shares data across next() but may clone the Request for each handler.
const middlewareAuth = Symbol('middlewareAuth');

export async function withSession({ data, env, request, next }, session) {
  if(!data) return next();
  // Keep the grant out of copies made with object spread or Object.assign.
  Object.defineProperty(data, middlewareAuth, {
    configurable: true,
    value: { db: env.DB, token: getCookie(request, 'bt_session'), session }
  });
  try {
    return await next();
  } finally {
    delete data[middlewareAuth];
  }
}

export async function getSession(env, request, data) {
  const token = getCookie(request, 'bt_session');
  if(!token) return null;
  const auth = data?.[middlewareAuth];
  if(auth && auth.db === env.DB && auth.token === token) return auth.session;
  const row = await env.DB.prepare(
    'SELECT sessions.username, users.role, sessions.expires_at FROM sessions JOIN users ON users.username = sessions.username WHERE token = ? AND expires_at > CURRENT_TIMESTAMP'
  ).bind(token).first();
  return row || null;
}

const WRITE_ROLES = new Set(['user', 'editor', 'admin']);

/* 权限只能取自当前会话关联的用户表，不能接受 URL、请求头或请求体中的角色声明。
   旧版 user 继续可编辑；viewer 与未知角色均不能写入。自己的密码管理独立授权。 */
export async function authorizeSession(env, request, { write = false, data } = {}) {
  const session = await getSession(env, request, data);
  if(!session?.username) {
    return { session: null, response: jsonResponse({ error: '请先登录', code: 'UNAUTHORIZED' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }) };
  }
  if(write && !WRITE_ROLES.has(session.role)) {
    return { session, response: jsonResponse({ error: '当前账号无权执行此操作', code: 'FORBIDDEN' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }) };
  }
  return { session, response: null };
}
