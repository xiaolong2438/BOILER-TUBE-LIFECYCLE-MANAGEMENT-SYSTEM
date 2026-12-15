import { getSession, jsonResponse, withSession } from './api/auth/_shared.mjs';

const PUBLIC_AUTH_PATHS = new Set(['/api/auth/login', '/api/auth/logout']);
const PUBLIC_PREFIXES = ['/assets/'];

export async function onRequest(context) {
  const { env, request, next } = context;
  const url = new URL(request.url);
  const pathname = url.pathname === '/' ? '/' : url.pathname.replace(/\/+$/, '');
  const isLoginPage = pathname === '/login' || pathname === '/login.html';

  // 公开路径（静态资源、登录/登出接口）不需要会话信息：
  // 先放行，避免浏览器带 cookie 请求每个资源时都查一次 D1。
  if(PUBLIC_PREFIXES.some(prefix => pathname.startsWith(prefix))) return next();
  if(PUBLIC_AUTH_PATHS.has(pathname)) {
    const response = await next();
    const result = new Response(response.body, response);
    result.headers.set('Cache-Control', 'no-store');
    return result;
  }

  const isApi = pathname.startsWith('/api/');
  const timed = isApi && (request.method === 'GET' || request.method === 'HEAD');
  const start = timed ? performance.now() : 0;
  const session = await getSession(env, request);

  // 登录页：已登录直接回首页，未登录正常展示
  if(isLoginPage) {
    if(session) return Response.redirect(new URL('/', url.origin), 302);
    return next();
  }

  if(session) {
    if(!isApi) return next();
    if(!timed) return withSession(context, session);
    const authenticated = performance.now();
    const response = await withSession(context, session);
    const end = performance.now();
    // Preserve the body stream and downstream metrics, including db and compute.
    const result = new Response(response.body, response);
    result.headers.append('Server-Timing', [
      `auth;dur=${(authenticated - start).toFixed(2)}`,
      `handler;dur=${(end - authenticated).toFixed(2)}`,
      `total;dur=${(end - start).toFixed(2)}`
    ].join(', '));
    return result;
  }

  if(isApi) {
    return jsonResponse({ error: 'Unauthorized' }, { status: 401 });
  }

  const loginUrl = new URL('/login', url.origin);
  loginUrl.searchParams.set('next', `${url.pathname}${url.search}`);
  return Response.redirect(loginUrl, 302);
}
