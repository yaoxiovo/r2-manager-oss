import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { statSync } from 'node:fs';
import { z } from 'zod';
import { listProfiles, refreshAllCapacities, runR2, storageCapacity, UserError } from './core.mjs';
import {
  getPoolIndexStats,
  listDispatchLogs,
  listPoolsOverview,
  listVirtualObjects,
  poolDeleteObject,
  poolGetUrl,
  poolPutUrl,
  registerVirtualObject,
  setPoolStrategy,
} from './scheduler.mjs';

const server = new McpServer({ name: 'r2-manager', version: '1.1.0' });
const alias = z.string().describe('网站内配置的账号别名');
const bucket = z.string().optional().describe('桶名称，省略时使用该别名的默认桶');
const pool = z.string().optional().describe('存储池分组名称，默认 default');

const policyFiles = ['core.mjs', 'scheduler.mjs', 'mcp.mjs'].map(file => new URL(file, import.meta.url));
function policyStamp() {
  return policyFiles.map(file => {
    const info = statSync(file);
    return [info.ino, info.mtimeMs, info.size].join(':');
  }).join('/');
}
const loadedPolicy = policyStamp();

function tool(name, description, inputSchema, fn) {
  server.registerTool(name, { description, inputSchema }, async args => {
    try {
      if ((name === 'r2_pool_put_url' || (name === 'r2_object_url' && args.operation === 'put')) &&
          policyStamp() !== loadedPolicy)
        throw new UserError('R2 写入规则已更新，请重连 MCP 后再上传。', 503);
      const result = await fn(args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof UserError ? error.message : 'R2 管理器调用失败。' }] };
    }
  });
}
tool('r2_accounts', '列出已配置的 R2 账号别名、辖区、默认桶、调度池配置及最近缓存的存储余量/写锁状态', {}, listProfiles);
tool('r2_capacity', '查询单个或全部 R2 账号的免费存储用量、安全可写余量（预留 100 MB，达到 9.9 GB 锁定写入，空出后自动恢复）及告急/锁定状态', {
  alias: z.string().optional().describe('账号别名；省略时刷新并返回全部已配置账号的余量与汇总'),
  refresh: z.boolean().optional().describe('是否实时向 Cloudflare 刷新（默认 true）；设为 false 优先返回最近缓存'),
}, args => {
  const refresh = args.refresh !== false;
  return args.alias ? storageCapacity(args.alias, { refresh }) : refreshAllCapacities({ refresh });
});
tool('r2_test', '验证指定账号的连接和读取权限', { alias, bucket }, args => runR2(args.alias, 'test', args));
tool('r2_buckets', '列出 R2 账号的桶，需要具备列桶权限', { alias }, args => runR2(args.alias, 'buckets'));
tool('r2_objects', '按前缀分页列出桶内对象，每页最多 50 条', {
  alias, bucket, prefix: z.string().optional(), cursor: z.string().optional(),
}, args => runR2(args.alias, 'objects', args));
tool('r2_object_url', '生成 5 分钟有效的单对象 GET 或 PUT URL；PUT 须提供准确大小，并实时校验目标账号的安全可写余量', {
  alias, bucket, key: z.string(), operation: z.enum(['get', 'put']),
  sizeBytes: z.number().int().nonnegative().optional().describe('PUT 必填，文件实际大小（字节）'),
}, args => runR2(args.alias, 'url', args));

tool('r2_pool_status', '查看虚拟存储池总览：调度策略、当前主写账号、池内账号顺序与余量、逻辑对象数及近期调度/故障转移日志', {
  pool,
  logLimit: z.number().int().min(0).max(100).optional().describe('附带的近期调度日志条数，默认 10'),
}, args => ({
  pools: listPoolsOverview({ pool: args.pool }),
  logs: listDispatchLogs({ pool: args.pool, limit: args.logLimit ?? 10 }),
}));
tool('r2_pool_config', '设置指定虚拟存储池的写入调度策略（sequential 顺序串联填满 / most_free 最大余量优先）', {
  pool: z.string().default('default').describe('存储池分组名称'),
  strategy: z.enum(['sequential', 'most_free']).describe('sequential=顺序串联填满，most_free=最大安全余量优先'),
}, args => setPoolStrategy(args.pool, args.strategy));
tool('r2_pool_put_url', '实时校验容量后按存储池策略分配节点，跳过无法校验、锁写或余量不足的节点，生成 5 分钟 PUT 链接并登记逻辑索引', {
  pool,
  logicalKey: z.string().describe('虚拟存储池内的逻辑对象键，如 media/2026/a.webp'),
  sizeBytes: z.number().int().nonnegative().optional().describe('写入时必填，文件实际大小（字节）。仅命中去重时可省略'),
  contentType: z.string().optional().describe('可选 MIME 类型'),
  mediaType: z.enum(['image', 'video', 'audio', 'document', 'other']).optional().describe('可选媒体分类（省略时自动推断）'),
  sha256: z.string().optional().describe('64 位十六进制 SHA-256，用于索引校验或去重'),
  width: z.number().int().nonnegative().optional().describe('图片/视频宽度'),
  height: z.number().int().nonnegative().optional().describe('图片/视频高度'),
  durationMs: z.number().int().nonnegative().optional().describe('音视频时长（毫秒）'),
  tags: z.array(z.string()).optional().describe('标签数组，最多 32 个'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('自定义 JSON 元数据（<= 4 KB）'),
  dedupe: z.boolean().optional().describe('为 true 且提供 sha256 时，若同池已存在相同文件则直接返回已有索引'),
  refresh: z.boolean().optional().describe('兼容旧请求，写入选号始终实时刷新容量'),
}, args => poolPutUrl(args));
tool('r2_pool_get_url', '按逻辑键自动寻址到实际所在的 R2 账号和桶，生成 5 分钟 GET 预签名下载链接', {
  pool,
  logicalKey: z.string().describe('虚拟存储池内的逻辑对象键'),
}, args => poolGetUrl(args));
tool('r2_pool_objects', '多维索引查询虚拟存储池内逻辑对象（支持前缀、媒体类型、标签、关键词、SHA-256、账号与排序）', {
  pool,
  prefix: z.string().optional().describe('逻辑键前缀'),
  mediaType: z.enum(['image', 'video', 'audio', 'document', 'other']).optional().describe('按媒体分类筛选'),
  tag: z.string().optional().describe('按单个标签精确筛选'),
  q: z.string().optional().describe('按逻辑键或 metadata 关键词模糊检索'),
  sha256: z.string().optional().describe('按 64 位 SHA-256 精确检索'),
  alias: z.string().optional().describe('按落盘 R2 账号别名筛选'),
  sort: z.enum(['updated_desc', 'updated_asc', 'size_desc', 'key_asc']).optional().describe('排序方式'),
  limit: z.number().int().min(1).max(200).optional().describe('每页条数，默认 50'),
  offset: z.number().int().nonnegative().optional().describe('分页偏移，默认 0'),
}, args => listVirtualObjects(args));
tool('r2_pool_index_stats', '查看存储池媒体库索引聚合统计（按媒体类型分布、账号分布与热门标签）', {
  pool,
}, args => getPoolIndexStats(args));
tool('r2_pool_index_register', '将已存在于某个 R2 账号桶中的对象登记导入到虚拟存储池逻辑索引（适合存量媒体库迁移）', {
  pool,
  logicalKey: z.string(),
  alias,
  bucket,
  objectKey: z.string().optional().describe('物理对象键，默认与 logicalKey 相同'),
  sizeBytes: z.number().int().nonnegative().optional(),
  contentType: z.string().optional(),
  mediaType: z.enum(['image', 'video', 'audio', 'document', 'other']).optional(),
  sha256: z.string().optional(),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}, args => registerVirtualObject(args));
tool('r2_pool_delete', '按逻辑键从实际 R2 桶中删除对象并移除逻辑索引（已锁写账号亦可删除以释放空间恢复写入）', {
  pool,
  logicalKey: z.string().describe('虚拟存储池内的逻辑对象键'),
}, args => poolDeleteObject(args));

await server.connect(new StdioServerTransport());
