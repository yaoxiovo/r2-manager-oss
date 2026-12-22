import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import { authConfig, installAuth } from './auth.mjs';
import { DEFAULT_BUCKET, deleteProfile, ensureAllDefaultBuckets, ensureDefaultBucket, listProfiles, refreshAllCapacities, runR2, saveProfile, storageCapacity, updateProfileDispatch, UserError } from './core.mjs';
import { createPublicGateway } from './gateway.mjs';
import {
  createApiKey,
  deleteApiKey,
  listApiKeys,
  listDispatchLogs,
  listPoolsOverview,
  listVirtualObjects,
  pickWriteAccount,
  poolDeleteObject,
  poolGetUrl,
  poolPutUrl,
  setPoolStrategy,
} from './scheduler.mjs';

const port = Number(process.env.PORT || 8796);
const publicPort = process.env.PUBLIC_PORT !== undefined ? Number(process.env.PUBLIC_PORT) : 8797;
const host = '127.0.0.1:' + port;
const auth = authConfig(process.env);
if (!auth && process.env.R2_LOCAL_PREVIEW !== '1') {
  throw new Error('请配置 R2_ADMIN_TOKEN、R2_SSO_*，或显式开启 R2_LOCAL_PREVIEW=1。');
}
const adminOriginEnv = process.env.R2_ADMIN_ORIGIN ? new URL(process.env.R2_ADMIN_ORIGIN).origin : null;
const origin = auth?.origin || adminOriginEnv || 'http://' + host;
const strictAdminHttps = origin.startsWith('https://');
const publicOrigin = process.env.R2_PUBLIC_ORIGIN
  ? new URL(process.env.R2_PUBLIC_ORIGIN).origin
  : (publicPort > 0 ? 'http://127.0.0.1:' + publicPort : null);
const mcpCommand = process.env.R2_MCP_COMMAND || 'codex mcp add r2-manager -- /path/to/r2-manager/deploy/mcp';
const expectedHost = new URL(origin).host;
const app = Fastify({ bodyLimit: 16384 });

app.addHook('onRequest', async (request, reply) => {
  reply.header('Cache-Control', 'no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    .header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  const isBearerApi = auth?.mode === 'token' && request.url.startsWith('/api/') && request.headers.authorization?.startsWith('Bearer ');
  if (request.headers.host !== expectedHost || (strictAdminHttps && request.headers['x-forwarded-proto'] !== 'https') ||
      (request.headers.origin && request.headers.origin !== origin) ||
      (!['GET', 'HEAD'].includes(request.method) && !isBearerApi && request.headers.origin !== origin)) {
    return reply.code(403).send({ error: '请求来源无效。' });
  }
});
installAuth(app, auth, { origin });

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof UserError) return reply.code(error.status).send({ error: error.message });
  const status = error.statusCode;
  if (status >= 400 && status < 500) return reply.code(status).send({ error: '请求格式无效。' });
  console.error('请求处理失败', error.code || error.name);
  return reply.code(500).send({ error: '服务处理失败。' });
});
for (const [path, file, type] of [
  ['/', 'index.html', 'text/html'],
  ['/style.css', 'style.css', 'text/css'],
  ['/app.js', 'app.js', 'text/javascript'],
]) {
  const content = readFileSync(new URL('./public/' + file, import.meta.url));
  app.get(path, async (_request, reply) => reply.type(type + '; charset=utf-8').send(content));
}
app.get('/api/session', async () => ({
  authEnabled: Boolean(auth),
  authMode: auth?.mode || null,
  sso: auth?.mode === 'sso',
  publicOrigin,
  defaultBucket: DEFAULT_BUCKET,
  mcpCommand,
}));
app.get('/api/accounts', async () => listProfiles());
app.post('/api/accounts', async (request, reply) => {
  const saved = saveProfile(request.body);
  const targetBucket = saved.bucket || DEFAULT_BUCKET;
  const defaultBucketResult = await ensureDefaultBucket(saved.alias, {
    bucket: targetBucket,
    setAsDefault: !saved.bucket,
  });
  return reply.code(201).send({
    ...saved,
    defaultBucketResult,
  });
});
app.post('/api/accounts/ensure-default-bucket', async request =>
  ensureAllDefaultBuckets({
    bucket: request.body?.bucket || DEFAULT_BUCKET,
    setAsDefault: Boolean(request.body?.setAsDefault),
  }));
app.put('/api/accounts/:alias', async request => saveProfile(request.body, request.params.alias));
app.patch('/api/accounts/:alias/dispatch', async request => updateProfileDispatch(request.params.alias, request.body));
app.delete('/api/accounts/:alias', async request => {
  deleteProfile(request.params.alias);
  return { ok: true };
});
app.get('/api/accounts/capacity', async request => {
  const refresh = request.query?.refresh !== '0' && request.query?.refresh !== 'false';
  return refreshAllCapacities({ refresh });
});
app.get('/api/accounts/:alias/capacity', async request => {
  const refresh = request.query?.refresh !== '0' && request.query?.refresh !== 'false';
  return storageCapacity(request.params.alias, { refresh });
});
app.get('/api/dispatch/overview', async request => {
  const pool = request.query?.pool || undefined;
  return {
    pools: listPoolsOverview({ pool }),
    logs: listDispatchLogs({ pool, limit: 30 }),
    keys: listApiKeys(),
  };
});
app.put('/api/dispatch/pools/:pool', async request =>
  setPoolStrategy(request.params.pool, request.body?.strategy, { publicRead: request.body?.publicRead }));
app.get('/api/dispatch/keys', async () => listApiKeys());
app.post('/api/dispatch/keys', async (request, reply) => reply.code(201).send(createApiKey(request.body)));
app.delete('/api/dispatch/keys/:id', async request => {
  deleteApiKey(request.params.id);
  return { ok: true };
});
app.post('/api/dispatch/pick', async request => pickWriteAccount(request.body ?? {}));
app.get('/api/dispatch/objects', async request => listVirtualObjects(request.query ?? {}));
app.post('/api/dispatch/objects/url', async request => {
  const { operation, ...rest } = request.body ?? {};
  if (operation === 'put') return poolPutUrl(rest);
  if (operation === 'get') return poolGetUrl(rest);
  throw new UserError('操作须为 get 或 put。');
});
app.delete('/api/dispatch/objects', async request => poolDeleteObject({
  pool: request.query?.pool || request.body?.pool,
  logicalKey: request.query?.logicalKey || request.body?.logicalKey,
}));
app.get('/api/dispatch/logs', async request => listDispatchLogs(request.query ?? {}));
for (const action of ['test', 'buckets', 'objects']) {
  app.get('/api/accounts/:alias/' + action, async request => runR2(request.params.alias, action, request.query));
}
const rawInterval = process.env.R2_CAPACITY_REFRESH_INTERVAL_MS;
const refreshIntervalMs = rawInterval !== undefined
  ? Number(rawInterval)
  : (process.env.R2_LOCAL_PREVIEW === '1' ? 0 : 5 * 60_000);
if (Number.isFinite(refreshIntervalMs) && refreshIntervalMs >= 10_000) {
  let refreshing = false;
  const timer = setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try { await refreshAllCapacities({ refresh: true }); }
    catch (error) { console.error('自动刷新容量失败', error.code || error.name); }
    finally { refreshing = false; }
  }, refreshIntervalMs);
  timer.unref();
}
console.log(await app.listen({ port, host: '127.0.0.1' }));
if (publicPort > 0 && publicOrigin) {
  const gateway = createPublicGateway({
    origin: publicOrigin,
    adminOrigin: origin,
    strictHttps: Boolean(process.env.R2_PUBLIC_ORIGIN?.startsWith('https://')),
  });
  console.log('public-gateway', await gateway.listen({ port: publicPort, host: '127.0.0.1' }), '->', publicOrigin);
}
