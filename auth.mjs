import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

const publicRoutes = new Set(['/auth/login', '/auth/login.js', '/auth/login.css', '/auth/finish', '/auth/token']);
const random = () => randomBytes(32).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');
const sha256Buf = value => createHash('sha256').update(String(value)).digest();
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const safeNext = () => '/';
const escape = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const makeCookie = (name, value, ttl, secure) =>
  `${name}=${value}; Path=/; Max-Age=${ttl}; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax`;

function cookieValue(request, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = (request.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${escaped}=([a-f0-9]{64})(?:;|$)`));
  return match?.[1];
}
function prune(map) {
  const now = Date.now();
  for (const [key, value] of map) if (value.expires <= now) map.delete(key);
}
function exactOrigin(value, name) {
  if (!value) throw new Error(`Missing ${name}`);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value) throw new Error(`Invalid ${name}: must be an exact https:// origin`);
  return value;
}
function optionalOrigin(value, name) {
  if (!value) return null;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
    throw new Error(`Invalid ${name}: must be an exact http:// or https:// origin`);
  }
  return value;
}
function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

export function authConfig(env) {
  const hasSso = Boolean(env.R2_SSO_ORIGIN || env.R2_SSO_PROVIDER || env.R2_SSO_SUB || env.R2_SSO_ISSUER);
  const adminToken = env.R2_ADMIN_TOKEN || '';
  const adminOrigin = optionalOrigin(env.R2_ADMIN_ORIGIN, 'R2_ADMIN_ORIGIN');

  if (hasSso) {
    const subject = env.R2_SSO_SUB;
    if (!subject || subject.length > 128 || /[\s\x00-\x1f]/.test(subject)) throw new Error('Invalid R2_SSO_SUB');
    return {
      mode: 'sso',
      origin: exactOrigin(env.R2_SSO_ORIGIN, 'R2_SSO_ORIGIN'),
      provider: exactOrigin(env.R2_SSO_PROVIDER, 'R2_SSO_PROVIDER'),
      issuer: exactOrigin(env.R2_SSO_ISSUER, 'R2_SSO_ISSUER'),
      client: env.R2_SSO_CLIENT_ID || 'r2-manager',
      subject,
    };
  }

  if (adminToken) {
    if (adminToken.length < 16) {
      throw new Error('Invalid R2_ADMIN_TOKEN: must be at least 16 characters.');
    }
    return {
      mode: 'token',
      origin: adminOrigin,
      token: adminToken,
    };
  }

  return null;
}

export function installAuth(app, cfg, { origin } = {}) {
  if (!cfg) return null;
  const effectiveOrigin = cfg.origin || origin;
  const secure = effectiveOrigin.startsWith('https://');
  const handshakeCookie = secure ? '__Host-r2-login' : 'r2-login';
  const sessionCookie = secure ? '__Host-r2-session' : 'r2-session';
  const css = readFileSync(new URL('./auth-login.css', import.meta.url), 'utf8');
  const originMatches = request => request.headers.origin === effectiveOrigin;
  const sessions = new Map();

  app.get('/auth/login.css', async (_request, reply) => reply.type('text/css; charset=utf-8').send(css));

  if (cfg.mode === 'token') {
    if (!app.hasContentTypeParser('application/x-www-form-urlencoded')) {
      app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    }
    app.decorateRequest('r2Session', null);
    const hasSession = request => {
      const value = cookieValue(request, sessionCookie);
      const key = value ? hash(value) : null;
      const session = key ? sessions.get(key) : null;
      if (session && session.expires > Date.now()) return key;
      if (key) sessions.delete(key);
      return null;
    };
    const hasBearerToken = request => {
      const header = request.headers.authorization || '';
      if (!header.startsWith('Bearer ')) return false;
      return tokensMatch(header.slice(7).trim(), cfg.token);
    };

    app.addHook('onRequest', async (request, reply) => {
      const path = request.url.split('?', 1)[0];
      if (publicRoutes.has(path)) return;
      const key = hasSession(request);
      if (key) { request.r2Session = key; return; }
      if (path.startsWith('/api/') && hasBearerToken(request)) return;
      if (path.startsWith('/api/')) return reply.code(401).send({ error: '需要管理员登录或 Bearer Token。' });
      return reply.redirect('/auth/login?' + new URLSearchParams({ next: safeNext(path) }), 303);
    });

    app.get('/auth/login', async (request, reply) => {
      const next = safeNext(request.query.next);
      if (hasSession(request)) return reply.redirect(next, 303);
      return reply
        .header('Content-Security-Policy', "default-src 'none'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        .type('text/html; charset=utf-8')
        .send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>登录 · R2 账号管理</title>
<link rel="stylesheet" href="/auth/login.css"></head>
<body><main><div class="identity"><strong>R2</strong><h1>R2 账号管理</h1></div>
<p id="message" role="status">请输入管理员访问口令（R2_ADMIN_TOKEN）</p>
<form class="token-form" method="post" action="/auth/token" autocomplete="off">
  <input type="hidden" name="next" value="${escape(next)}">
  <input type="password" name="token" placeholder="访问口令" required autofocus>
  <button type="submit">登录</button>
</form>
${request.query.error ? '<p class="error" role="alert">访问口令无效，请重试。</p>' : ''}
</main></body></html>`);
    });

    app.post('/auth/token', { bodyLimit: 4096 }, async (request, reply) => {
      if (!originMatches(request)) return reply.code(403).send({ error: '登录请求来源无效。' });
      const contentType = request.headers['content-type'] || '';
      let token = '';
      if (contentType.includes('application/x-www-form-urlencoded') && typeof request.body === 'string') {
        token = new URLSearchParams(request.body).get('token') || '';
      } else if (request.body && typeof request.body === 'object') {
        token = String(request.body.token || '');
      }
      if (!tokensMatch(token, cfg.token)) {
        if (contentType.includes('application/json')) return reply.code(401).send({ error: '访问口令无效。' });
        return reply.redirect('/auth/login?error=1', 303);
      }
      prune(sessions);
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
      const handle = random();
      const ttl = 12 * 3600;
      sessions.set(hash(handle), { expires: Date.now() + ttl * 1000 });
      reply.header('Set-Cookie', makeCookie(sessionCookie, handle, ttl, secure));
      if (contentType.includes('application/json')) return { next: '/' };
      return reply.redirect('/', 303);
    });

    app.post('/auth/logout', async (request, reply) => {
      if (!originMatches(request)) return reply.code(403).send({ error: '请求来源无效。' });
      if (request.r2Session) sessions.delete(request.r2Session);
      return reply.header('Set-Cookie', makeCookie(sessionCookie, '', 0, secure)).code(204).send();
    });

    return { mode: 'token' };
  }

  // Optional generic OneTap/OIDC-compatible SSO mode
  const pending = new Map();
  const callback = cfg.origin + '/auth/login';
  const js = readFileSync(new URL('./auth-login.js', import.meta.url), 'utf8');

  async function provider(path, options) {
    const response = await fetch(cfg.provider + path, {
      ...options, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) {
      if (response.status >= 500) throw new Error('Identity provider unavailable');
      return null;
    }
    return response.json();
  }
  async function inspect(token, nonce) {
    const result = await provider('/api/auth/introspect', { headers: { Authorization: 'Bearer ' + token } });
    if (result?.active !== true || result.sub !== cfg.subject || result.aud !== cfg.client ||
        !Number.isSafeInteger(result.exp) || result.exp <= Math.floor(Date.now() / 1000)) return null;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return payload.iss === cfg.issuer && payload.nonce === nonce &&
      payload.target_domain === new URL(cfg.origin).hostname ? result : null;
  }
  async function validate(key) {
    const session = key ? sessions.get(key) : null;
    if (!session || session.expires <= Date.now()) {
      if (key) sessions.delete(key);
      return false;
    }
    session.check ??= inspect(session.token, session.nonce).finally(() => { session.check = null; });
    try {
      if (await session.check && sessions.get(key) === session) return true;
      sessions.delete(key);
      return false;
    } catch { return null; }
  }
  app.decorateRequest('r2Session', null);
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?', 1)[0];
    if (publicRoutes.has(path)) return;
    const value = cookieValue(request, sessionCookie);
    const key = value ? hash(value) : null;
    const valid = await validate(key);
    if (valid === true) { request.r2Session = key; return; }
    if (valid === null) return reply.code(503).send({ error: '统一认证中心暂不可用' });
    if (path.startsWith('/api/')) return reply.code(401).send({ error: '需要统一认证' });
    return reply.redirect('/auth/login?' + new URLSearchParams({ next: safeNext(path) }), 303);
  });
  app.get('/auth/login.js', async (_request, reply) => reply.type('text/javascript; charset=utf-8').send(js));
  app.get('/auth/login', async (request, reply) => {
    const next = safeNext(request.query.next);
    const current = cookieValue(request, sessionCookie);
    if (current && await validate(hash(current)) === true) return reply.redirect(next, 303);
    prune(pending);
    const prior = cookieValue(request, handshakeCookie);
    if (prior) pending.delete(hash(prior));
    if (pending.size >= 256) pending.delete(pending.keys().next().value);
    const state = random();
    const nonce = random();
    const verifier = random();
    const handle = random();
    pending.set(hash(handle), { state, verifier, nonce, next, expires: Date.now() + 10 * 60_000 });
    const frame = new URL('/onetap', cfg.provider);
    frame.search = new URLSearchParams({
      client_id: cfg.client, redirect_uri: callback, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), presentation: 'card',
    });
    return reply.header('Set-Cookie', makeCookie(handshakeCookie, handle, 600, secure))
      .header('Content-Security-Policy', `default-src 'none'; frame-src ${cfg.provider}; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
      .type('text/html; charset=utf-8').send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>登录 · R2 账号管理</title>
<link rel="stylesheet" href="/auth/login.css"><script src="/auth/login.js" defer></script></head>
<body><main><div class="identity"><strong>R2</strong><h1>R2 账号管理</h1></div>
<p id="message" role="status">使用统一认证中心登录</p>
<iframe id="account" data-url="${escape(frame.href)}" title="统一认证" referrerpolicy="no-referrer"></iframe>
<a href="${escape('/auth/login?' + new URLSearchParams({ next }))}">重新加载登录</a>
</main></body></html>`);
  });
  app.post('/auth/finish', { bodyLimit: 2048 }, async (request, reply) => {
    if (!originMatches(request)) return reply.code(403).send({ error: '登录请求来源无效' });
    const handle = cookieValue(request, handshakeCookie);
    const key = handle ? hash(handle) : null;
    const flow = key ? pending.get(key) : null;
    const { code, state } = request.body ?? {};
    if (!flow || flow.expires <= Date.now() || state !== flow.state || !hex(code)) {
      return reply.code(400).send({ error: '登录请求已过期，请重新加载' });
    }
    pending.delete(key);
    reply.header('Set-Cookie', makeCookie(handshakeCookie, '', 0, secure));
    try {
      const data = await provider('/api/onetap/token', {
        headers: { Origin: cfg.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: cfg.client, redirect_uri: callback, code, code_verifier: flow.verifier }),
      });
      const token = data?.access_token;
      if (data?.success !== true || typeof token !== 'string' || token.length > 16384 ||
          !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
        return reply.code(401).send({ error: '认证未完成，请重新登录' });
      }
      const claims = await inspect(token, flow.nonce);
      if (!claims) return reply.code(403).send({ error: '此账号没有 R2 管理权限' });
      prune(sessions);
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
      const sessionHandle = random();
      const ttl = Math.min(7200, claims.exp - Math.floor(Date.now() / 1000));
      sessions.set(hash(sessionHandle), { token, nonce: flow.nonce, expires: Date.now() + ttl * 1000 });
      reply.header('Set-Cookie', makeCookie(sessionCookie, sessionHandle, ttl, secure));
      return { next: flow.next };
    } catch {
      return reply.code(503).send({ error: '认证中心暂不可用，请重试' });
    }
  });
  app.post('/auth/logout', async (request, reply) => {
    if (!originMatches(request)) return reply.code(403).send({ error: '请求来源无效' });
    sessions.delete(request.r2Session);
    return reply.header('Set-Cookie', makeCookie(sessionCookie, '', 0, secure)).code(204).send();
  });
  return { mode: 'sso', validate };
}
