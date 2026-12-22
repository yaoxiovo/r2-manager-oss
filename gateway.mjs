import Fastify from 'fastify';
import { installDriveUploads } from './driveUploads.mjs';
import { readFileSync } from 'node:fs';
import { UserError } from './core.mjs';
import {
  assertApiKeyAccess,
  authenticateApiKey,
  batchResolveObjects,
  getPoolConfig,
  getPoolIndexStats,
  getVirtualObjectMeta,
  listPoolsOverview,
  listVirtualObjects,
  moveVirtualObject,
  pickWriteAccount,
  poolDeleteObject,
  poolGetUrl,
  poolPutUrl,
  poolReadObjectStream,
  registerVirtualObject,
  updateVirtualObjectMeta,
} from './scheduler.mjs';

function encodePath(key) {
  return key.split('/').map(encodeURIComponent).join('/');
}

function decodeWildcardPath(raw) {
  if (typeof raw !== 'string' || !raw) throw new UserError('缺少逻辑对象键。', 400);
  try {
    return raw.split('/').map(decodeURIComponent).join('/');
  } catch {
    throw new UserError('对象路径编码无效。', 400);
  }
}

function buildOpenApi(origin) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'R2 Pool Manager Unified Gateway API',
      version: '1.1.0',
      description: '多 Cloudflare R2 账号串联虚拟存储池对外服务接口与对象分发网关。保留 100 MB 安全空间，达到或超过 9.9 GB 自动锁定写入并切换下一可用账号，空出后自动恢复。',
    },
    servers: [{ url: origin, description: '统一对外服务入口' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'r2k_...',
          description: '在管理台创建的对外 API Key（Authorization: Bearer r2k_...）',
        },
      },
    },
    paths: {
      '/healthz': {
        get: { summary: '健康检查', responses: { '200': { description: '服务正常' } } },
      },
      '/o/{pool}/{logicalKey}': {
        get: {
          summary: '统一对象读取（支持 Range/206、ETag/304 与 CDN 缓存）',
          description: '若存储池已开启「公开读取」，支持匿名访问并可由前置 CDN 缓存加速；否则需携带 Authorization: Bearer API Key。',
          parameters: [
            { name: 'pool', in: 'path', required: true, schema: { type: 'string', default: 'default' } },
            { name: 'logicalKey', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: '返回完整对象流' },
            '206': { description: '返回 Range 分片内容' },
            '304': { description: 'ETag 命中未修改' },
            '401': { description: '私有池缺少或无效 API Key' },
            '404': { description: '逻辑对象不存在' },
          },
        },
      },
      '/f/{logicalKey}': {
        get: {
          summary: '默认存储池（default）对象读取简写',
          parameters: [{ name: 'logicalKey', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '等价于 /o/default/{logicalKey}' } },
        },
      },
      '/v1/pools': {
        get: {
          summary: '列出已授权的虚拟存储池总览与安全可写余量',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: '返回存储池数组' } },
        },
      },
      '/v1/pools/{pool}': {
        get: {
          summary: '查看单个存储池状态、当前主写账号与链路顺序',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '返回存储池详情' } },
        },
      },
      '/v1/pools/{pool}/pick': {
        post: {
          summary: '模拟写入选号（不签发链接、不写入索引）',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    logicalKey: { type: 'string' },
                    sizeBytes: { type: 'integer', minimum: 0 },
                    refresh: { type: 'boolean', deprecated: true, description: '容量始终实时查询' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: '返回命中的账号与跳过列表' }, '423': { description: '池内账号已触发 9.9 GB 写锁' } },
        },
      },
      '/v1/pools/{pool}/put-url': {
        post: {
          summary: '自动选号并签发 5 分钟 PUT 预签名上传链接，登记逻辑键路由索引',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['logicalKey'],
                  properties: {
                    logicalKey: { type: 'string', example: 'media/2026/demo.webp' },
                    sizeBytes: { type: 'integer', minimum: 0, example: 245760, description: '实际文件大小，单位为字节。除命中去重外，此项必填' },
                    contentType: { type: 'string', example: 'image/webp' },
                    mediaType: { type: 'string', enum: ['image', 'video', 'audio', 'document', 'other'] },
                    sha256: { type: 'string', description: '64 位十六进制 SHA-256 哈希，用于去重与完整性校验' },
                    width: { type: 'integer', minimum: 0 },
                    height: { type: 'integer', minimum: 0 },
                    durationMs: { type: 'integer', minimum: 0 },
                    tags: { type: 'array', items: { type: 'string' }, example: ['wallpaper', '4k'] },
                    metadata: { type: 'object', description: '自定义媒体元数据 JSON（<= 4 KB）' },
                    dedupe: { type: 'boolean', default: false, description: '为 true 且提供 sha256 时命中同池已有文件直接复用' },
                    refresh: { type: 'boolean', deprecated: true, description: '写入容量始终实时查询' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: '返回 5 分钟 PUT 预签名链接、目标账号/桶及统一对外访问地址 publicUrl' },
            '423': { description: '所有启用账号已达到 9.9 GB 写锁线' },
            '507': { description: '存储池无足够安全可写余量' },
          },
        },
      },
      '/v1/pools/{pool}/get-url': {
        post: {
          summary: '按逻辑键自动寻址并签发 5 分钟直连 R2 的 GET 预签名链接',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', required: ['logicalKey'], properties: { logicalKey: { type: 'string' } } },
              },
            },
          },
          responses: { '200': { description: '返回 5 分钟 GET 预签名链接及 publicUrl' }, '404': { description: '逻辑对象不存在' } },
        },
      },
      '/v1/pools/{pool}/objects': {
        get: {
          summary: '媒体库多维索引查询（支持前缀、媒体类型、标签、关键词、SHA-256、账号筛选与排序）',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'pool', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'prefix', in: 'query', schema: { type: 'string' } },
            { name: 'mediaType', in: 'query', schema: { type: 'string', enum: ['image', 'video', 'audio', 'document', 'other'] } },
            { name: 'tag', in: 'query', schema: { type: 'string' } },
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'sha256', in: 'query', schema: { type: 'string' } },
            { name: 'alias', in: 'query', schema: { type: 'string' } },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: ['updated_desc', 'updated_asc', 'size_desc', 'key_asc'] } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
          ],
          responses: { '200': { description: '分页逻辑对象列表（含元数据、标签与统一访问地址 publicUrl）' } },
        },
        delete: {
          summary: '按逻辑键从物理 R2 桶删除对象并移除索引（锁写账号亦可删）',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'pool', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'logicalKey', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: '删除成功' }, '404': { description: '逻辑对象不存在' } },
        },
      },
      '/v1/pools/{pool}/objects/meta': {
        get: {
          summary: '查询单个逻辑对象的完整索引元数据（不请求 R2）',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'pool', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'logicalKey', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: '返回完整索引记录与 publicUrl' } },
        },
        patch: {
          summary: '更新已索引对象的标签、宽高、时长、哈希或自定义 metadata（无需重传文件）',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '返回更新后的索引记录' } },
        },
      },
      '/v1/pools/{pool}/objects/batch': {
        post: {
          summary: '批量解析最多 100 个 logicalKeys 或 sha256s（适合媒体库画廊/播放列表一次渲染）',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '返回 items 与 missingKeys' } },
        },
      },
      '/v1/pools/{pool}/objects/index': {
        post: {
          summary: '手动登记/导入已有 R2 对象至逻辑索引（适合存量媒体库迁移）',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '201': { description: '返回已登记的索引记录' } },
        },
      },
      '/v1/pools/{pool}/index/stats': {
        get: {
          summary: '查看媒体库索引聚合统计（按 mediaType 分布、按账号分布与 Top 50 标签）',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'pool', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '返回统计聚合结果' } },
        },
      },
    },
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export function createPublicGateway({ origin, adminOrigin = origin, strictHttps = false }) {
  const expectedHost = new URL(origin).host;
  const app = Fastify({ bodyLimit: 65536, exposeHeadRoutes: false });

  const docsHtml = readFileSync(new URL('./public/docs.html', import.meta.url), 'utf8')
    .replaceAll('{{PUBLIC_ORIGIN}}', escapeHtml(origin))
    .replaceAll('{{ADMIN_ORIGIN}}', escapeHtml(adminOrigin));
  const docsCss = readFileSync(new URL('./public/docs.css', import.meta.url));
  const docsJs = readFileSync(new URL('./public/docs.js', import.meta.url));
  const openApiJson = JSON.stringify(buildOpenApi(origin), null, 2);

  app.addHook('onRequest', async (request, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer');
    if (request.headers.host !== expectedHost || (strictHttps && request.headers['x-forwarded-proto'] !== 'https')) {
      return reply.code(403).send({ error: '请求来源无效。' });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof UserError) return reply.code(error.status).send({ error: error.message });
    const status = error.statusCode;
    if (status >= 400 && status < 500) return reply.code(status).send({ error: '请求格式无效。' });
    console.error('对外网关处理失败', error.code || error.name);
    return reply.code(500).send({ error: '服务处理失败。' });
  });

  const docsCsp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

  app.get('/', async (_request, reply) => reply.header('Cache-Control', 'public, max-age=300').redirect('/docs', 302));
  app.get('/healthz', async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({
      ok: true,
      service: 'r2-gateway',
      origin,
      docs: origin + '/docs',
      openapi: origin + '/docs/openapi.json',
    }));

  for (const route of ['/docs', '/docs/']) {
    app.get(route, async (_request, reply) =>
      reply
        .header('Content-Security-Policy', docsCsp)
        .header('Cache-Control', 'public, max-age=300, s-maxage=600')
        .type('text/html; charset=utf-8')
        .send(docsHtml));
  }
  app.get('/docs/style.css', async (_request, reply) =>
    reply.header('Cache-Control', 'public, max-age=3600, s-maxage=86400').type('text/css; charset=utf-8').send(docsCss));
  app.get('/docs/app.js', async (_request, reply) =>
    reply.header('Cache-Control', 'public, max-age=3600, s-maxage=86400').type('text/javascript; charset=utf-8').send(docsJs));
  app.get('/docs/openapi.json', async (_request, reply) =>
    reply
      .header('Cache-Control', 'public, max-age=300, s-maxage=600')
      .header('Access-Control-Allow-Origin', '*')
      .type('application/json; charset=utf-8')
      .send(openApiJson));

  // CORS preflight for object delivery & API
  app.options('/v1/*', async (_request, reply) =>
    reply
      .header('Access-Control-Allow-Origin', '*')
      .header('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, DELETE, OPTIONS')
      .header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, If-None-Match')
      .header('Access-Control-Max-Age', '86400')
      .code(204)
      .send());
  for (const pattern of ['/o/:pool/*', '/f/*']) {
    app.options(pattern, async (_request, reply) =>
      reply
        .header('Access-Control-Allow-Origin', '*')
        .header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
        .header('Access-Control-Allow-Headers', 'Authorization, Range, If-None-Match')
        .header('Access-Control-Max-Age', '86400')
        .code(204)
        .send());
  }

  async function handleObjectRead(request, reply, pool, rawKey, headOnly) {
    const logicalKey = decodeWildcardPath(rawKey);
    const config = getPoolConfig(pool);
    if (!config.publicRead) {
      const keyInfo = authenticateApiKey(request.headers.authorization);
      assertApiKeyAccess(keyInfo, { pool: config.pool, permission: 'read' });
      reply.header('Cache-Control', 'private, no-store').header('Vary', 'Authorization');
    } else {
      reply
        .header('Cache-Control', 'public, max-age=3600, s-maxage=86400')
        .header('Access-Control-Allow-Origin', '*')
        .header('Access-Control-Expose-Headers', 'ETag, Content-Length, Content-Range, Accept-Ranges, X-R2-Pool');
    }

    const result = await poolReadObjectStream({
      pool: config.pool,
      logicalKey,
      range: request.headers.range,
      ifNoneMatch: request.headers['if-none-match'],
      headOnly,
    });
    reply.header('X-R2-Pool', result.pool);
    if (result.etag) reply.header('ETag', result.etag);
    if (result.status === 304) return reply.code(304).send();
    if (result.contentType) reply.header('Content-Type', result.contentType);
    if (result.contentLength != null) reply.header('Content-Length', String(result.contentLength));
    if (result.contentRange) reply.header('Content-Range', result.contentRange);
    if (result.lastModified) reply.header('Last-Modified', result.lastModified);
    if (result.acceptRanges) reply.header('Accept-Ranges', result.acceptRanges);
    return reply.code(result.status).send(headOnly ? null : result.body);
  }

  app.get('/o/:pool/*', async (request, reply) => handleObjectRead(request, reply, request.params.pool, request.params['*'], false));
  app.head('/o/:pool/*', async (request, reply) => handleObjectRead(request, reply, request.params.pool, request.params['*'], true));
  app.get('/f/*', async (request, reply) => handleObjectRead(request, reply, 'default', request.params['*'], false));
  app.head('/f/*', async (request, reply) => handleObjectRead(request, reply, 'default', request.params['*'], true));

  // Authenticated external dispatch API (/v1/*)
  function requireApiKey(request, options) {
    const keyInfo = authenticateApiKey(request.headers.authorization);
    assertApiKeyAccess(keyInfo, options);
    return keyInfo;
  }

  installDriveUploads(app, requireApiKey);

  app.get('/v1/pools', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const keyInfo = requireApiKey(request, { pool: null, permission: 'read' });
    const pools = keyInfo.poolScope === '*'
      ? listPoolsOverview()
      : listPoolsOverview({ pool: keyInfo.poolScope });
    return { pools };
  });

  app.get('/v1/pools/:pool', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    return listPoolsOverview({ pool: request.params.pool })[0];
  });

  app.post('/v1/pools/:pool/pick', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    return pickWriteAccount({ ...(request.body ?? {}), pool: request.params.pool });
  });

  app.post('/v1/pools/:pool/put-url', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'write' });
    const result = await poolPutUrl({ ...(request.body ?? {}), pool: request.params.pool });
    const publicUrl = `${origin}/o/${encodeURIComponent(result.pool)}/${encodePath(result.logicalKey)}`;
    return result.deduplicated
      ? { ...result, publicUrl, existing: { ...result.existing, publicUrl } }
      : { ...result, publicUrl };
  });

  app.post('/v1/pools/:pool/get-url', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    const result = await poolGetUrl({ ...(request.body ?? {}), pool: request.params.pool });
    return {
      ...result,
      publicUrl: `${origin}/o/${encodeURIComponent(result.pool)}/${encodePath(result.logicalKey)}`,
    };
  });

  const attachUrl = obj => ({
    ...obj,
    publicUrl: `${origin}/o/${encodeURIComponent(obj.pool)}/${encodePath(obj.logicalKey)}`,
  });

  app.get('/v1/pools/:pool/objects', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    const result = listVirtualObjects({ ...(request.query ?? {}), pool: request.params.pool });
    return { ...result, objects: result.objects.map(attachUrl) };
  });

  app.get('/v1/pools/:pool/objects/meta', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    return attachUrl(getVirtualObjectMeta({ pool: request.params.pool, logicalKey: request.query?.logicalKey }));
  });

  app.patch('/v1/pools/:pool/objects/meta', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'write' });
    return attachUrl(updateVirtualObjectMeta({ ...(request.body ?? {}), pool: request.params.pool }));
  });

  app.post('/v1/pools/:pool/objects/batch', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    const result = batchResolveObjects({ ...(request.body ?? {}), pool: request.params.pool });
    return { ...result, items: result.items.map(attachUrl) };
  });

  app.post('/v1/pools/:pool/objects/index', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'write' });
    return reply.code(201).send(attachUrl(registerVirtualObject({ ...(request.body ?? {}), pool: request.params.pool })));
  });

  app.post('/v1/pools/:pool/objects/move', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'write' });
    const result = moveVirtualObject({ ...(request.body ?? {}), pool: request.params.pool });
    return {
      ...result,
      logicalKey: result.toKey,
      publicUrl: `${origin}/o/${encodeURIComponent(result.pool)}/${encodePath(result.toKey)}`,
    };
  });

  app.get('/v1/pools/:pool/index/stats', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'read' });
    return getPoolIndexStats({ pool: request.params.pool });
  });

  app.delete('/v1/pools/:pool/objects', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    requireApiKey(request, { pool: request.params.pool, permission: 'delete' });
    return poolDeleteObject({
      pool: request.params.pool,
      logicalKey: request.query?.logicalKey || request.body?.logicalKey,
    });
  });

  return app;
}
