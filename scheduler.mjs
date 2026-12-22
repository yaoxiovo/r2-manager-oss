import { createHash, randomBytes } from 'node:crypto';
import {
  adjustLocalCapacityByAliasRaw,
  aliasPattern,
  checkLocalWriteAdmission,
  db,
  fetchWriteCapacity,
  formatGb,
  listProfiles,
  readR2Object,
  requireWriteSize,
  runR2,
  UserError,
  validateObjectKey,
  WRITE_LIMIT_BYTES,
} from './core.mjs';

db.exec(`
  CREATE TABLE IF NOT EXISTS dispatch_pools (
    pool TEXT PRIMARY KEY,
    strategy TEXT NOT NULL DEFAULT 'sequential',
    publicRead INTEGER NOT NULL DEFAULT 0,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS virtual_objects (
    pool TEXT NOT NULL,
    logicalKey TEXT NOT NULL,
    alias TEXT NOT NULL,
    bucket TEXT NOT NULL,
    objectKey TEXT NOT NULL,
    sizeBytes INTEGER,
    contentType TEXT,
    mediaType TEXT NOT NULL DEFAULT 'other',
    sha256 TEXT,
    width INTEGER,
    height INTEGER,
    durationMs INTEGER,
    metadata TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (pool, logicalKey)
  );
  CREATE INDEX IF NOT EXISTS idx_virtual_objects_alias ON virtual_objects (alias, bucket);
  CREATE INDEX IF NOT EXISTS idx_virtual_objects_pool_updated ON virtual_objects (pool, updatedAt DESC);
  CREATE TABLE IF NOT EXISTS virtual_object_tags (
    pool TEXT NOT NULL,
    tag TEXT NOT NULL,
    logicalKey TEXT NOT NULL,
    PRIMARY KEY (pool, tag, logicalKey)
  );
  CREATE INDEX IF NOT EXISTS idx_virtual_object_tags_obj ON virtual_object_tags (pool, logicalKey);
  CREATE TABLE IF NOT EXISTS dispatch_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    createdAt INTEGER NOT NULL,
    pool TEXT NOT NULL,
    action TEXT NOT NULL,
    logicalKey TEXT,
    alias TEXT,
    bucket TEXT,
    strategy TEXT,
    sizeBytes INTEGER,
    status TEXT NOT NULL,
    reason TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dispatch_logs_created ON dispatch_logs (createdAt DESC);
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    keyHash TEXT NOT NULL UNIQUE,
    poolScope TEXT NOT NULL DEFAULT '*',
    permissions TEXT NOT NULL DEFAULT 'read,write,delete',
    createdAt INTEGER NOT NULL,
    lastUsedAt INTEGER
  );
`);

if (!db.prepare("SELECT 1 FROM pragma_table_info('dispatch_pools') WHERE name = 'publicRead'").get()) {
  db.exec('ALTER TABLE dispatch_pools ADD COLUMN publicRead INTEGER NOT NULL DEFAULT 0');
}
for (const [col, sql] of [
  ['mediaType', "ALTER TABLE virtual_objects ADD COLUMN mediaType TEXT NOT NULL DEFAULT 'other'"],
  ['sha256', 'ALTER TABLE virtual_objects ADD COLUMN sha256 TEXT'],
  ['width', 'ALTER TABLE virtual_objects ADD COLUMN width INTEGER'],
  ['height', 'ALTER TABLE virtual_objects ADD COLUMN height INTEGER'],
  ['durationMs', 'ALTER TABLE virtual_objects ADD COLUMN durationMs INTEGER'],
  ['metadata', 'ALTER TABLE virtual_objects ADD COLUMN metadata TEXT'],
]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('virtual_objects') WHERE name = ?").get(col)) {
    db.exec(sql);
  }
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_virtual_objects_pool_media ON virtual_objects (pool, mediaType, updatedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_virtual_objects_pool_sha256 ON virtual_objects (pool, sha256);
`);

export const STRATEGIES = ['sequential', 'most_free'];
export const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'other'];
const MAX_LOGS = 500;
const EXT_MEDIA = new Map([
  ['jpg', 'image'], ['jpeg', 'image'], ['png', 'image'], ['webp', 'image'], ['avif', 'image'], ['gif', 'image'], ['svg', 'image'], ['bmp', 'image'], ['heic', 'image'],
  ['mp4', 'video'], ['webm', 'video'], ['mkv', 'video'], ['mov', 'video'], ['m3u8', 'video'], ['ts', 'video'], ['avi', 'video'],
  ['mp3', 'audio'], ['flac', 'audio'], ['wav', 'audio'], ['ogg', 'audio'], ['m4a', 'audio'], ['aac', 'audio'], ['opus', 'audio'],
  ['pdf', 'document'], ['txt', 'document'], ['md', 'document'], ['json', 'document'], ['epub', 'document'], ['csv', 'document'],
]);

export function normalizePool(pool = 'default') {
  const value = typeof pool === 'string' && pool.trim() ? pool.trim().toLowerCase() : 'default';
  if (!aliasPattern.test(value))
    throw new UserError('存储池名称须为 1–40 个小写字母、数字、下划线或连字符，并以字母或数字开头。');
  return value;
}

function normalizeSizeBytes(sizeBytes) {
  if (sizeBytes === undefined || sizeBytes === null || sizeBytes === '') return 0;
  const num = Number(sizeBytes);
  if (!Number.isFinite(num) || num < 0 || num > WRITE_LIMIT_BYTES * 10 || !Number.isInteger(num))
    throw new UserError('预估文件大小须为非负整数（字节）。');
  return num;
}

export function normalizeContentType(contentType) {
  if (contentType === undefined || contentType === null || contentType === '') return null;
  if (typeof contentType !== 'string' || contentType.length > 256 || /[\r\n]/.test(contentType))
    throw new UserError('Content-Type 格式无效。');
  return contentType.trim() || null;
}

function inferMediaType(explicit, contentType, logicalKey) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const val = String(explicit).trim().toLowerCase();
    if (!MEDIA_TYPES.includes(val)) throw new UserError('mediaType 须为 image / video / audio / document / other。');
    return val;
  }
  if (contentType) {
    const lower = contentType.toLowerCase();
    if (lower.startsWith('image/')) return 'image';
    if (lower.startsWith('video/')) return 'video';
    if (lower.startsWith('audio/')) return 'audio';
    if (lower.startsWith('text/') || lower === 'application/pdf' || lower === 'application/json') return 'document';
  }
  if (logicalKey) {
    const ext = logicalKey.split('/').pop()?.split('.').pop()?.toLowerCase();
    if (ext && EXT_MEDIA.has(ext)) return EXT_MEDIA.get(ext);
  }
  return 'other';
}

function normalizeSha256(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value.trim()))
    throw new UserError('sha256 须为 64 位十六进制字符串。');
  return value.trim().toLowerCase();
}

function normalizeOptionalInt(value, fieldName, max = 1_000_000_000) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > max)
    throw new UserError(`${fieldName} 须为 0–${max} 的整数。`);
  return num;
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return null;
  const list = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(',').map(s => s.trim()).filter(Boolean)
      : null;
  if (!list) throw new UserError('tags 须为字符串数组或逗号分隔字符串。');
  const clean = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') throw new UserError('标签须为字符串。');
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if (tag.length > 48 || /[\s\x00-\x1f,]/.test(tag))
      throw new UserError('单个标签长度须为 1–48 个字符，且不能包含空白或逗号。');
    if (!seen.has(tag)) {
      seen.add(tag);
      clean.push(tag);
    }
    if (clean.length > 32) throw new UserError('单个对象最多允许 32 个标签。');
  }
  return clean;
}

function normalizeMetadata(metadata) {
  if (metadata === undefined) return undefined;
  if (metadata === null || metadata === '') return null;
  if (typeof metadata !== 'object' || Array.isArray(metadata))
    throw new UserError('metadata 须为 JSON 对象。');
  const encoded = JSON.stringify(metadata);
  if (Buffer.byteLength(encoded) > 4096)
    throw new UserError('metadata 序列化后不得超过 4096 字节。');
  return encoded;
}

function setObjectTags(pool, logicalKey, tags) {
  db.prepare('DELETE FROM virtual_object_tags WHERE pool=? AND logicalKey=?').run(pool, logicalKey);
  if (!tags?.length) return;
  const stmt = db.prepare('INSERT OR IGNORE INTO virtual_object_tags (pool, tag, logicalKey) VALUES (?, ?, ?)');
  for (const tag of tags) stmt.run(pool, tag, logicalKey);
}

function fetchTagsMap(pool, logicalKeys) {
  const map = new Map();
  if (!logicalKeys.length) return map;
  const placeholders = logicalKeys.map(() => '?').join(',');
  const rows = db.prepare(`SELECT logicalKey, tag FROM virtual_object_tags
    WHERE pool=? AND logicalKey IN (${placeholders}) ORDER BY tag ASC`).all(pool, ...logicalKeys);
  for (const row of rows) {
    if (!map.has(row.logicalKey)) map.set(row.logicalKey, []);
    map.get(row.logicalKey).push(row.tag);
  }
  return map;
}

function formatVirtualObject(row, tags = []) {
  let metadata = null;
  if (row.metadata) {
    try { metadata = JSON.parse(row.metadata); } catch { metadata = null; }
  }
  return {
    pool: row.pool,
    logicalKey: row.logicalKey,
    alias: row.alias,
    bucket: row.bucket,
    objectKey: row.objectKey,
    sizeBytes: row.sizeBytes,
    contentType: row.contentType,
    mediaType: row.mediaType || 'other',
    sha256: row.sha256 || null,
    width: row.width ?? null,
    height: row.height ?? null,
    durationMs: row.durationMs ?? null,
    tags,
    metadata,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function recordLog({ pool, action, logicalKey = null, alias = null, bucket = null, strategy = null, sizeBytes = null, status = 'ok', reason }) {
  const now = Date.now();
  db.prepare(`INSERT INTO dispatch_logs
      (createdAt, pool, action, logicalKey, alias, bucket, strategy, sizeBytes, status, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(now, pool, action, logicalKey, alias, bucket, strategy, sizeBytes, status, reason);
  db.prepare(`DELETE FROM dispatch_logs WHERE id <= (
    SELECT id FROM dispatch_logs ORDER BY id DESC LIMIT 1 OFFSET ?
  )`).run(MAX_LOGS);
}

export function getPoolConfig(pool = 'default') {
  const name = normalizePool(pool);
  const row = db.prepare('SELECT strategy, publicRead, updatedAt FROM dispatch_pools WHERE pool=?').get(name);
  return {
    pool: name,
    strategy: STRATEGIES.includes(row?.strategy) ? row.strategy : 'sequential',
    publicRead: Boolean(row?.publicRead),
    updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

export function getPoolStrategy(pool = 'default') {
  return getPoolConfig(pool).strategy;
}

export function setPoolStrategy(pool, strategy, options = {}) {
  const name = normalizePool(pool);
  const current = getPoolConfig(name);
  const nextStrategy = strategy === undefined ? current.strategy : strategy;
  if (!STRATEGIES.includes(nextStrategy))
    throw new UserError('调度策略须为 sequential（顺序串联填满）或 most_free（最大余量优先）。');
  const nextPublicRead = options.publicRead === undefined ? current.publicRead : Boolean(options.publicRead);
  const now = Date.now();
  db.prepare(`INSERT INTO dispatch_pools (pool, strategy, publicRead, updatedAt)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(pool) DO UPDATE SET strategy=excluded.strategy, publicRead=excluded.publicRead, updatedAt=excluded.updatedAt`)
    .run(name, nextStrategy, nextPublicRead ? 1 : 0, now);
  const changes = [];
  if (nextStrategy !== current.strategy || options.publicRead === undefined)
    changes.push(`写入策略「${nextStrategy === 'sequential' ? '顺序串联填满' : '最大余量优先'}」`);
  if (options.publicRead !== undefined)
    changes.push(`对外公开读取「${nextPublicRead ? '已开启' : '已关闭'}」`);
  recordLog({
    pool: name,
    action: 'policy',
    strategy: nextStrategy,
    status: 'ok',
    reason: `存储池配置已更新：${changes.join('，')}`,
  });
  return { pool: name, strategy: nextStrategy, publicRead: nextPublicRead, updatedAt: new Date(now).toISOString() };
}

function sortByStrategy(items, strategy) {
  return [...items].sort((a, b) => {
    if (strategy === 'most_free') {
      const aKnown = a.capacity != null ? 1 : 0;
      const bKnown = b.capacity != null ? 1 : 0;
      if (aKnown !== bKnown) return bKnown - aKnown;
      if (aKnown && bKnown && a.capacity.writableRemainingBytes !== b.capacity.writableRemainingBytes)
        return b.capacity.writableRemainingBytes - a.capacity.writableRemainingBytes;
    }
    if (a.dispatchPriority !== b.dispatchPriority) return a.dispatchPriority - b.dispatchPriority;
    return a.alias.localeCompare(b.alias);
  });
}

function evaluateCandidate(account, sizeBytes = 0, capacityError = null) {
  if (!account.dispatchEnabled) return { eligible: false, skipReason: '未启用调度' };
  if (!account.bucket) return { eligible: false, skipReason: '未配置默认桶' };
  if (capacityError) return { eligible: false, skipReason: capacityError };
  const cap = account.capacity;
  if (cap?.writeLocked)
    return { eligible: false, skipReason: `已达 9.9 GB 写锁线（已用 ${formatGb(cap.usedBytes)}）` };
  if (cap && sizeBytes > 0 && cap.writableRemainingBytes < sizeBytes)
    return {
      eligible: false,
      skipReason: `安全可写余量不足（剩余 ${formatGb(cap.writableRemainingBytes)} < 需 ${formatGb(sizeBytes)}）`,
    };
  return { eligible: true, skipReason: null };
}

async function evaluateWriteCandidates(accounts, { sizeBytes, existingRoute, strategy, rejectedAccounts }) {
  const checks = new Map();
  async function evaluate(account) {
    if (!account.dispatchEnabled || !account.bucket)
      return { ...account, ...evaluateCandidate(account, sizeBytes) };
    if (rejectedAccounts.has(account.accountId))
      return { ...account, ...evaluateCandidate(account, sizeBytes, '可写余量已被其他上传占用') };
    // Offline local capacity ledger gate first: skip full/insufficient nodes without waiting on cloud API.
    const localCheck = checkLocalWriteAdmission(account.accountId, sizeBytes);
    if (!localCheck.allowed) {
      return { ...account, capacity: localCheck.capacity, ...evaluateCandidate(account, sizeBytes, localCheck.reason) };
    }
    if (!checks.has(account.accountId))
      checks.set(account.accountId, fetchWriteCapacity(account.accountId, account.alias));
    try {
      const verified = { ...account, capacity: await checks.get(account.accountId) };
      return { ...verified, ...evaluateCandidate(verified, sizeBytes) };
    } catch (error) {
      const reason = error instanceof UserError && error.status === 409
        ? '未配置容量查询 Token' : '实时容量校验失败';
      return { ...account, capacity: null, ...evaluateCandidate(account, sizeBytes, reason) };
    }
  }

  if (strategy === 'sequential') {
    const pending = sortByStrategy(accounts, strategy);
    const preferred = pending.findIndex(item => item.alias === existingRoute?.alias && item.bucket === existingRoute.bucket);
    if (preferred >= 0) pending.unshift(...pending.splice(preferred, 1));
    const evaluated = [];
    for (const account of pending) {
      const candidate = await evaluate(account);
      evaluated.push(candidate);
      if (candidate.eligible) break;
    }
    return evaluated;
  }

  let cursor = 0;
  const evaluated = new Array(accounts.length);
  await Promise.all(Array.from({ length: Math.min(6, accounts.length) }, async () => {
    while (cursor < accounts.length) {
      const index = cursor++;
      evaluated[index] = await evaluate(accounts[index]);
    }
  }));
  return evaluated;
}

export function listPoolsOverview(options = {}) {
  const filterPool = options.pool ? normalizePool(options.pool) : null;
  const profiles = listProfiles();
  const poolRows = db.prepare('SELECT pool, strategy, publicRead, updatedAt FROM dispatch_pools').all();
  const objectStats = db.prepare(`SELECT pool, COUNT(*) AS objectCount, COALESCE(SUM(sizeBytes), 0) AS indexedBytes
    FROM virtual_objects GROUP BY pool`).all();

  const strategyMap = new Map(poolRows.map(row => [row.pool, row]));
  const statsMap = new Map(objectStats.map(row => [row.pool, row]));
  const poolNames = new Set(['default']);
  for (const profile of profiles) poolNames.add(profile.poolGroup || 'default');
  for (const row of poolRows) poolNames.add(row.pool);
  for (const row of objectStats) poolNames.add(row.pool);

  const targets = filterPool ? [filterPool] : [...poolNames].sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));

  return targets.map(pool => {
    const poolRow = strategyMap.get(pool);
    const strategy = STRATEGIES.includes(poolRow?.strategy) ? poolRow.strategy : 'sequential';
    const publicRead = Boolean(poolRow?.publicRead);
    const members = profiles.filter(profile => (profile.poolGroup || 'default') === pool);
    const evaluated = members.map(account => {
      const check = evaluateCandidate(account, 0);
      return { ...account, ...check };
    });
    const eligibleOrdered = sortByStrategy(evaluated.filter(item => item.eligible), strategy);
    const activeWriteAlias = eligibleOrdered[0]?.alias || null;
    const orderRank = new Map(eligibleOrdered.map((item, idx) => [item.alias, idx + 1]));

    const orderedAccounts = [
      ...eligibleOrdered,
      ...evaluated
        .filter(item => !item.eligible)
        .sort((a, b) => Number(b.dispatchEnabled) - Number(a.dispatchEnabled) || a.dispatchPriority - b.dispatchPriority || a.alias.localeCompare(b.alias)),
    ].map(item => ({
      alias: item.alias,
      label: item.label,
      accountId: item.accountId,
      jurisdiction: item.jurisdiction,
      bucket: item.bucket,
      dispatchEnabled: item.dispatchEnabled,
      poolGroup: item.poolGroup,
      dispatchPriority: item.dispatchPriority,
      hasMetricsToken: item.hasMetricsToken,
      capacity: item.capacity,
      eligible: item.eligible,
      skipReason: item.skipReason,
      rank: orderRank.get(item.alias) || null,
      isActiveWrite: item.alias === activeWriteAlias,
    }));

    const uniqueAccounts = new Map();
    for (const item of orderedAccounts) {
      if (!item.dispatchEnabled) continue;
      if (!uniqueAccounts.has(item.accountId)) uniqueAccounts.set(item.accountId, item.capacity);
    }
    let checkedCloudflareAccounts = 0;
    let totalUsedBytes = 0;
    let totalFreeBytes = 0;
    let totalRemainingBytes = 0;
    let totalWritableRemainingBytes = 0;
    for (const cap of uniqueAccounts.values()) {
      if (!cap) continue;
      checkedCloudflareAccounts++;
      totalUsedBytes += cap.usedBytes;
      totalFreeBytes += cap.freeBytes;
      totalRemainingBytes += cap.remainingBytes;
      totalWritableRemainingBytes += cap.writableRemainingBytes;
    }

    const objStat = statsMap.get(pool);
    return {
      pool,
      strategy,
      publicRead,
      activeWriteAlias,
      accounts: orderedAccounts,
      stats: {
        totalAccounts: orderedAccounts.length,
        enabledCount: orderedAccounts.filter(item => item.dispatchEnabled).length,
        eligibleCount: eligibleOrdered.length,
        lockedCount: orderedAccounts.filter(item => item.dispatchEnabled && item.capacity?.writeLocked).length,
        warningCount: orderedAccounts.filter(item => item.dispatchEnabled && item.capacity?.warning).length,
        checkedCloudflareAccounts,
        totalCloudflareAccounts: uniqueAccounts.size,
        totalUsedBytes,
        totalFreeBytes,
        totalRemainingBytes,
        totalWritableRemainingBytes,
        objectCount: Number(objStat?.objectCount || 0),
        indexedBytes: Number(objStat?.indexedBytes || 0),
      },
    };
  });
}

export async function pickWriteAccount(options = {}, rejectedAccounts = new Set()) {
  const pool = normalizePool(options.pool);
  const sizeBytes = normalizeSizeBytes(options.sizeBytes);
  const logicalKey = options.logicalKey ? validateObjectKey(options.logicalKey) : null;
  const strategy = getPoolStrategy(pool);

  const members = listProfiles().filter(profile => (profile.poolGroup || 'default') === pool);
  if (!members.length)
    throw new UserError(`存储池「${pool}」内还没有配置任何账号。`, 404);

  const existingRoute = logicalKey
    ? db.prepare('SELECT alias, bucket, objectKey FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey)
    : null;
  const evaluated = await evaluateWriteCandidates(members, { sizeBytes, existingRoute, strategy, rejectedAccounts });

  const skipped = evaluated
    .filter(item => !item.eligible)
    .map(item => ({ alias: item.alias, label: item.label, reason: item.skipReason }));

  const eligible = sortByStrategy(evaluated.filter(item => item.eligible), strategy);

  let selected = null;
  let failoverFrom = null;
  let reuseExisting = false;

  if (existingRoute) {
    const existingCandidate = eligible.find(item => item.alias === existingRoute.alias && item.bucket === existingRoute.bucket);
    if (existingCandidate) {
      selected = existingCandidate;
      reuseExisting = true;
    } else if (eligible.length) {
      selected = eligible[0];
      const existingEval = evaluated.find(item => item.alias === existingRoute.alias);
      failoverFrom = {
        alias: existingRoute.alias,
        bucket: existingRoute.bucket,
        objectKey: existingRoute.objectKey,
        reason: existingEval?.skipReason || '原账号不可用或已移出存储池',
      };
    }
  } else {
    selected = eligible[0] || null;
  }

  if (!selected) {
    const hasLocked = evaluated.some(item => item.dispatchEnabled && item.capacity?.writeLocked);
    const detail = skipped.length
      ? skipped.map(item => `${item.alias}(${item.reason})`).join('；')
      : '无可用账号';
    const message = `存储池「${pool}」当前没有可写入的账号：${detail}`;
    if (options._logFailure) {
      recordLog({
        pool,
        action: 'put',
        logicalKey,
        strategy,
        sizeBytes: sizeBytes || null,
        status: 'error',
        reason: message,
      });
    }
    throw new UserError(message, hasLocked ? 423 : 507);
  }

  const strategyLabel = strategy === 'sequential' ? '顺序串联填满' : '最大余量优先';
  const lockedSkipped = skipped.filter(item => item.reason.includes('写锁') || item.reason.includes('锁写') || item.reason.includes('余量不足'));
  let reason;
  if (reuseExisting) {
    reason = `复用既有路由「${selected.alias}」（同逻辑键原位覆盖）`;
  } else if (failoverFrom) {
    reason = `原路由「${failoverFrom.alias}」不可用（${failoverFrom.reason}），按${strategyLabel}故障转移至「${selected.alias}」`;
  } else if (lockedSkipped.length) {
    reason = `按${strategyLabel}跳过不可用账号（${lockedSkipped.map(s => s.alias).join(', ')}），自动切换至「${selected.alias}」`;
  } else {
    reason = `按${strategyLabel}命中「${selected.alias}」，安全可写 ${formatGb(selected.capacity.writableRemainingBytes)}`;
  }

  return {
    pool,
    strategy,
    selected: {
      alias: selected.alias,
      label: selected.label,
      accountId: selected.accountId,
      jurisdiction: selected.jurisdiction,
      bucket: selected.bucket,
      dispatchPriority: selected.dispatchPriority,
      capacity: selected.capacity,
      capacityUnknown: !selected.capacity,
    },
    skipped,
    failoverFrom,
    isFailover: Boolean(failoverFrom || lockedSkipped.length),
    reason,
  };
}

export async function admitToPool(options, work) {
  const rejectedAccounts = new Set();
  for (;;) {
    const decision = await pickWriteAccount(options, rejectedAccounts);
    try {
      return { decision, result: await work(decision.selected) };
    } catch (error) {
      if (!error.retryWriteAccount) throw error;
      rejectedAccounts.add(decision.selected.accountId);
    }
  }
}

export async function poolPutUrl(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const contentType = normalizeContentType(options.contentType);
  const mediaType = inferMediaType(options.mediaType, contentType, logicalKey);
  const sha256 = normalizeSha256(options.sha256);
  const width = normalizeOptionalInt(options.width, 'width', 100_000);
  const height = normalizeOptionalInt(options.height, 'height', 100_000);
  const durationMs = normalizeOptionalInt(options.durationMs, 'durationMs', 86_400_000 * 7);
  const tags = normalizeTags(options.tags);
  const metadata = normalizeMetadata(options.metadata);

  if (options.dedupe && sha256) {
    const existing = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND sha256=? ORDER BY updatedAt DESC LIMIT 1').get(pool, sha256);
    if (existing) {
      const existingTags = fetchTagsMap(pool, [existing.logicalKey]).get(existing.logicalKey) || [];
      return {
        deduplicated: true,
        pool,
        logicalKey: existing.logicalKey,
        alias: existing.alias,
        bucket: existing.bucket,
        objectKey: existing.objectKey,
        existing: formatVirtualObject(existing, existingTags),
        reason: `命中相同 SHA-256 索引（复用已有对象「${existing.logicalKey}」），跳过重复上传`,
      };
    }
  }

  const sizeBytes = requireWriteSize(options.sizeBytes);
  const objectKey = logicalKey;
  const { decision, result: signed } = await admitToPool({
    pool,
    sizeBytes,
    logicalKey,
    _logFailure: true,
  }, selection => runR2(selection.alias, 'url', {
    bucket: selection.bucket, key: objectKey, operation: 'put', sizeBytes,
  }, selection));

  const { alias, bucket } = decision.selected;

  const now = Date.now();
  const prevRow = db.prepare('SELECT metadata FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  const nextMetadata = metadata === undefined ? (prevRow?.metadata ?? null) : metadata;
  db.prepare(`INSERT INTO virtual_objects
      (pool, logicalKey, alias, bucket, objectKey, sizeBytes, contentType, mediaType, sha256, width, height, durationMs, metadata, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool, logicalKey) DO UPDATE SET
      alias=excluded.alias,
      bucket=excluded.bucket,
      objectKey=excluded.objectKey,
      sizeBytes=excluded.sizeBytes,
      contentType=COALESCE(excluded.contentType, virtual_objects.contentType),
      mediaType=excluded.mediaType,
      sha256=COALESCE(excluded.sha256, virtual_objects.sha256),
      width=COALESCE(excluded.width, virtual_objects.width),
      height=COALESCE(excluded.height, virtual_objects.height),
      durationMs=COALESCE(excluded.durationMs, virtual_objects.durationMs),
      metadata=excluded.metadata,
      updatedAt=excluded.updatedAt`)
    .run(pool, logicalKey, alias, bucket, objectKey, sizeBytes, contentType, mediaType, sha256, width, height, durationMs, nextMetadata, now, now);
  if (tags !== null) setObjectTags(pool, logicalKey, tags);

  recordLog({
    pool,
    action: decision.isFailover ? 'failover' : 'put',
    logicalKey,
    alias,
    bucket,
    strategy: decision.strategy,
    sizeBytes,
    status: 'ok',
    reason: decision.reason,
  });

  return {
    deduplicated: false,
    pool,
    logicalKey,
    alias,
    bucket,
    objectKey,
    sizeBytes,
    contentType,
    mediaType,
    sha256,
    width,
    height,
    durationMs,
    tags: tags ?? (fetchTagsMap(pool, [logicalKey]).get(logicalKey) || []),
    strategy: decision.strategy,
    reason: decision.reason,
    failoverFrom: decision.failoverFrom,
    skipped: decision.skipped,
    ...signed,
  };
}

export async function poolGetUrl(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const row = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  if (!row) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${logicalKey}」。`, 404);

  const signed = await runR2(row.alias, 'url', {
    bucket: row.bucket,
    key: row.objectKey,
    operation: 'get',
    ...(options.expiresIn !== undefined ? { expiresIn: options.expiresIn } : {}),
  });
  recordLog({
    pool,
    action: 'get',
    logicalKey,
    alias: row.alias,
    bucket: row.bucket,
    sizeBytes: row.sizeBytes,
    status: 'ok',
    reason: `按逻辑索引路由至「${row.alias}/${row.bucket}」签发下载链接`,
  });

  return {
    pool,
    logicalKey,
    alias: row.alias,
    bucket: row.bucket,
    objectKey: row.objectKey,
    sizeBytes: row.sizeBytes,
    contentType: row.contentType,
    updatedAt: new Date(row.updatedAt).toISOString(),
    ...signed,
  };
}

export async function poolDeleteObject(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const row = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  if (!row) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${logicalKey}」。`, 404);

  const deleted = await runR2(row.alias, 'delete', {
    bucket: row.bucket,
    key: row.objectKey,
    knownSizeBytes: Number.isSafeInteger(row.sizeBytes) && row.sizeBytes >= 0 ? row.sizeBytes : undefined,
    skipLocalAdjust: true,
  });
  const freedBytes = Number.isSafeInteger(row.sizeBytes) && row.sizeBytes > 0
    ? row.sizeBytes
    : (Number.isSafeInteger(deleted.deletedBytes) && deleted.deletedBytes > 0 ? deleted.deletedBytes : 0);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM virtual_object_tags WHERE pool=? AND logicalKey=?').run(pool, logicalKey);
    db.prepare('DELETE FROM virtual_objects WHERE pool=? AND logicalKey=?').run(pool, logicalKey);
    if (freedBytes > 0) adjustLocalCapacityByAliasRaw(row.alias, -freedBytes, 'pool-delete');
    recordLog({
      pool,
      action: 'delete',
      logicalKey,
      alias: row.alias,
      bucket: row.bucket,
      sizeBytes: freedBytes || row.sizeBytes,
      status: 'ok',
      reason: `已从「${row.alias}/${row.bucket}」删除物理对象并移除逻辑索引`,
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return {
    ok: true,
    pool,
    logicalKey,
    alias: row.alias,
    bucket: row.bucket,
    objectKey: row.objectKey,
  };
}

export function getVirtualObjectMeta(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const row = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  if (!row) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${logicalKey}」。`, 404);
  const tags = fetchTagsMap(pool, [logicalKey]).get(logicalKey) || [];
  return formatVirtualObject(row, tags);
}

export function updateVirtualObjectMeta(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const row = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  if (!row) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${logicalKey}」。`, 404);

  const sizeBytes = options.sizeBytes === undefined ? row.sizeBytes : (normalizeSizeBytes(options.sizeBytes) || null);
  const contentType = options.contentType === undefined ? row.contentType : normalizeContentType(options.contentType);
  const mediaType = options.mediaType === undefined && options.contentType === undefined
    ? row.mediaType
    : inferMediaType(options.mediaType, contentType, logicalKey);
  const sha256 = options.sha256 === undefined ? row.sha256 : normalizeSha256(options.sha256);
  const width = options.width === undefined ? row.width : normalizeOptionalInt(options.width, 'width', 100_000);
  const height = options.height === undefined ? row.height : normalizeOptionalInt(options.height, 'height', 100_000);
  const durationMs = options.durationMs === undefined ? row.durationMs : normalizeOptionalInt(options.durationMs, 'durationMs', 86_400_000 * 7);
  const metadata = options.metadata === undefined ? row.metadata : normalizeMetadata(options.metadata);
  const tags = normalizeTags(options.tags);
  const now = Date.now();

  db.prepare(`UPDATE virtual_objects
    SET sizeBytes=?, contentType=?, mediaType=?, sha256=?, width=?, height=?, durationMs=?, metadata=?, updatedAt=?
    WHERE pool=? AND logicalKey=?`)
    .run(sizeBytes, contentType, mediaType, sha256, width, height, durationMs, metadata, now, pool, logicalKey);
  if (tags !== null) setObjectTags(pool, logicalKey, tags);

  const updated = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  return formatVirtualObject(updated, fetchTagsMap(pool, [logicalKey]).get(logicalKey) || []);
}

export function registerVirtualObject(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const alias = typeof options.alias === 'string' ? options.alias.trim() : '';
  const profile = db.prepare('SELECT alias, bucket FROM profiles WHERE alias=?').get(alias);
  if (!profile) throw new UserError('目标账号别名不存在。', 404);
  const bucket = (typeof options.bucket === 'string' && options.bucket.trim()) ? options.bucket.trim() : profile.bucket;
  if (!bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket))
    throw new UserError('请提供有效的桶名称，或为该账号设置默认桶。');
  const objectKey = options.objectKey ? validateObjectKey(options.objectKey) : logicalKey;
  const sizeBytes = normalizeSizeBytes(options.sizeBytes) || null;
  const contentType = normalizeContentType(options.contentType);
  const mediaType = inferMediaType(options.mediaType, contentType, logicalKey);
  const sha256 = normalizeSha256(options.sha256);
  const width = normalizeOptionalInt(options.width, 'width', 100_000);
  const height = normalizeOptionalInt(options.height, 'height', 100_000);
  const durationMs = normalizeOptionalInt(options.durationMs, 'durationMs', 86_400_000 * 7);
  const metadata = normalizeMetadata(options.metadata) ?? null;
  const tags = normalizeTags(options.tags);
  const now = Date.now();

  db.prepare(`INSERT INTO virtual_objects
      (pool, logicalKey, alias, bucket, objectKey, sizeBytes, contentType, mediaType, sha256, width, height, durationMs, metadata, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool, logicalKey) DO UPDATE SET
      alias=excluded.alias, bucket=excluded.bucket, objectKey=excluded.objectKey,
      sizeBytes=excluded.sizeBytes, contentType=excluded.contentType, mediaType=excluded.mediaType,
      sha256=excluded.sha256, width=excluded.width, height=excluded.height,
      durationMs=excluded.durationMs, metadata=excluded.metadata, updatedAt=excluded.updatedAt`)
    .run(pool, logicalKey, alias, bucket, objectKey, sizeBytes, contentType, mediaType, sha256, width, height, durationMs, metadata, now, now);
  if (tags !== null) setObjectTags(pool, logicalKey, tags);
  recordLog({
    pool,
    action: 'index',
    logicalKey,
    alias,
    bucket,
    sizeBytes,
    status: 'ok',
    reason: `手动登记/同步逻辑索引至「${alias}/${bucket}」`,
  });
  const saved = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  return formatVirtualObject(saved, fetchTagsMap(pool, [logicalKey]).get(logicalKey) || []);
}

export function batchResolveObjects(options = {}) {
  const pool = normalizePool(options.pool);
  const keys = Array.isArray(options.logicalKeys) ? options.logicalKeys.map(validateObjectKey) : [];
  const hashes = Array.isArray(options.sha256s) ? options.sha256s.map(normalizeSha256).filter(Boolean) : [];
  if (!keys.length && !hashes.length)
    throw new UserError('请提供 logicalKeys 或 sha256s 数组（最多 100 条）。');
  if (keys.length + hashes.length > 100)
    throw new UserError('单次批量解析最多支持 100 条。');

  const rows = [];
  const seen = new Set();
  if (keys.length) {
    const ph = keys.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT * FROM virtual_objects WHERE pool=? AND logicalKey IN (${ph})`).all(pool, ...keys)) {
      if (!seen.has(row.logicalKey)) { seen.add(row.logicalKey); rows.push(row); }
    }
  }
  if (hashes.length) {
    const ph = hashes.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT * FROM virtual_objects WHERE pool=? AND sha256 IN (${ph})`).all(pool, ...hashes)) {
      if (!seen.has(row.logicalKey)) { seen.add(row.logicalKey); rows.push(row); }
    }
  }
  const tagsMap = fetchTagsMap(pool, rows.map(r => r.logicalKey));
  const items = rows.map(row => formatVirtualObject(row, tagsMap.get(row.logicalKey) || []));
  const foundKeys = new Set(items.map(i => i.logicalKey));
  return {
    pool,
    items,
    missingKeys: keys.filter(k => !foundKeys.has(k)),
  };
}

export function getPoolIndexStats(options = {}) {
  const pool = normalizePool(options.pool);
  const totals = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(sizeBytes), 0) AS totalBytes FROM virtual_objects WHERE pool=?').get(pool);
  const byMediaType = db.prepare(`SELECT mediaType, COUNT(*) AS count, COALESCE(SUM(sizeBytes), 0) AS bytes
    FROM virtual_objects WHERE pool=? GROUP BY mediaType ORDER BY count DESC`).all(pool);
  const byAlias = db.prepare(`SELECT alias, bucket, COUNT(*) AS count, COALESCE(SUM(sizeBytes), 0) AS bytes
    FROM virtual_objects WHERE pool=? GROUP BY alias, bucket ORDER BY count DESC`).all(pool);
  const topTags = db.prepare(`SELECT tag, COUNT(*) AS count
    FROM virtual_object_tags WHERE pool=? GROUP BY tag ORDER BY count DESC, tag ASC LIMIT 50`).all(pool);
  return {
    pool,
    totalObjects: Number(totals.count || 0),
    totalIndexedBytes: Number(totals.totalBytes || 0),
    byMediaType: byMediaType.map(r => ({ mediaType: r.mediaType, count: Number(r.count), bytes: Number(r.bytes) })),
    byAlias: byAlias.map(r => ({ alias: r.alias, bucket: r.bucket, count: Number(r.count), bytes: Number(r.bytes) })),
    topTags: topTags.map(r => ({ tag: r.tag, count: Number(r.count) })),
  };
}

export function moveVirtualObject(options = {}) {
  const pool = normalizePool(options.pool);
  const fromKey = validateObjectKey(options.fromKey ?? options.sourceKey ?? options.logicalKey);
  const toKey = validateObjectKey(options.toKey ?? options.targetKey ?? options.destinationKey);
  const overwrite = Boolean(options.overwrite);

  if (fromKey === toKey) {
    const existing = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, fromKey);
    if (!existing) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${fromKey}」。`, 404);
    return { pool, fromKey, toKey, moved: false, objectKey: existing.objectKey, alias: existing.alias, bucket: existing.bucket };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const src = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, fromKey);
    if (!src) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${fromKey}」。`, 404);

    const dest = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, toKey);
    if (dest) {
      if (!overwrite) {
        throw new UserError(`目标位置已存在同名文件「${toKey}」。`, 409);
      }
      if (/^\.drive-objects\/[0-9a-f]{32}$/.test(dest.objectKey) && dest.objectKey !== src.objectKey) {
        db.prepare('INSERT OR IGNORE INTO drive_retired(pool,alias,bucket,objectKey) VALUES(?,?,?,?)')
          .run(dest.pool, dest.alias, dest.bucket, dest.objectKey);
      }
      db.prepare('DELETE FROM virtual_object_tags WHERE pool=? AND logicalKey=?').run(pool, toKey);
      db.prepare('DELETE FROM virtual_objects WHERE pool=? AND logicalKey=?').run(pool, toKey);
    }

    const now = Date.now();
    const mediaType = inferMediaType(null, src.contentType, toKey);
    db.prepare('UPDATE virtual_objects SET logicalKey=?, mediaType=?, updatedAt=? WHERE pool=? AND logicalKey=?')
      .run(toKey, mediaType, now, pool, fromKey);
    db.prepare('UPDATE OR IGNORE virtual_object_tags SET logicalKey=? WHERE pool=? AND logicalKey=?')
      .run(toKey, pool, fromKey);
    db.prepare('DELETE FROM virtual_object_tags WHERE pool=? AND logicalKey=?').run(pool, fromKey);

    recordLog({
      pool,
      action: 'move',
      logicalKey: toKey,
      alias: src.alias,
      bucket: src.bucket,
      sizeBytes: src.sizeBytes,
      status: 'ok',
      reason: `逻辑路径移动：${fromKey} → ${toKey}${dest ? '（覆盖同名文件）' : ''}`,
    });
    db.exec('COMMIT');

    return {
      pool,
      fromKey,
      toKey,
      moved: true,
      overwritten: Boolean(dest),
      alias: src.alias,
      bucket: src.bucket,
      objectKey: src.objectKey,
      sizeBytes: src.sizeBytes,
      contentType: src.contentType,
      updatedAt: new Date(now).toISOString(),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function listVirtualObjects(options = {}) {
  const pool = normalizePool(options.pool);
  const prefix = typeof options.prefix === 'string' ? options.prefix : '';
  if (Buffer.byteLength(prefix) > 1024) throw new UserError('对象前缀无效。');
  const q = typeof options.q === 'string' ? options.q.trim() : '';
  if (q.length > 128) throw new UserError('搜索关键词过长。');
  const mediaType = options.mediaType ? String(options.mediaType).trim().toLowerCase() : '';
  if (mediaType && !MEDIA_TYPES.includes(mediaType))
    throw new UserError('mediaType 须为 image / video / audio / document / other。');
  const tag = typeof options.tag === 'string' && options.tag.trim() ? options.tag.trim().toLowerCase() : '';
  const sha256 = options.sha256 ? normalizeSha256(options.sha256) : null;
  const alias = typeof options.alias === 'string' && options.alias.trim() ? options.alias.trim() : '';
  const sortMap = {
    updated_desc: 'v.updatedAt DESC, v.logicalKey ASC',
    updated_asc: 'v.updatedAt ASC, v.logicalKey ASC',
    size_desc: 'COALESCE(v.sizeBytes, 0) DESC, v.logicalKey ASC',
    key_asc: 'v.logicalKey ASC',
  };
  const orderBy = sortMap[options.sort] || sortMap.updated_desc;
  const limit = Math.min(200, Math.max(1, Number.parseInt(options.limit, 10) || 50));
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);

  const where = ['v.pool = ?'];
  const params = [pool];
  let join = '';
  if (tag) {
    join = 'INNER JOIN virtual_object_tags t ON t.pool = v.pool AND t.logicalKey = v.logicalKey AND t.tag = ?';
    params.unshift(tag);
  }
  if (prefix) {
    where.push("v.logicalKey LIKE ? ESCAPE '\\'");
    params.push(prefix.replace(/[\\%_]/g, char => '\\' + char) + '%');
  }
  if (q) {
    where.push("(v.logicalKey LIKE ? ESCAPE '\\' OR COALESCE(v.metadata, '') LIKE ? ESCAPE '\\')");
    const pat = '%' + q.replace(/[\\%_]/g, char => '\\' + char) + '%';
    params.push(pat, pat);
  }
  if (mediaType) {
    where.push('v.mediaType = ?');
    params.push(mediaType);
  }
  if (sha256) {
    where.push('v.sha256 = ?');
    params.push(sha256);
  }
  if (alias) {
    where.push('v.alias = ?');
    params.push(alias);
  }

  const clause = `FROM virtual_objects v ${join} WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS count ${clause}`).get(...params).count;
  const rows = db.prepare(`SELECT v.* ${clause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const tagsMap = fetchTagsMap(pool, rows.map(r => r.logicalKey));

  return {
    pool,
    prefix,
    total: Number(total),
    offset,
    limit,
    nextOffset: offset + rows.length < Number(total) ? offset + rows.length : null,
    objects: rows.map(row => formatVirtualObject(row, tagsMap.get(row.logicalKey) || [])),
  };
}

export function listDispatchLogs(options = {}) {
  const pool = options.pool ? normalizePool(options.pool) : null;
  const limit = Math.min(200, Math.max(1, Number.parseInt(options.limit, 10) || 50));
  const rows = pool
    ? db.prepare('SELECT * FROM dispatch_logs WHERE pool=? ORDER BY id DESC LIMIT ?').all(pool, limit)
    : db.prepare('SELECT * FROM dispatch_logs ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(row => ({
    id: row.id,
    createdAt: new Date(row.createdAt).toISOString(),
    pool: row.pool,
    action: row.action,
    logicalKey: row.logicalKey,
    alias: row.alias,
    bucket: row.bucket,
    strategy: row.strategy,
    sizeBytes: row.sizeBytes,
    status: row.status,
    reason: row.reason,
  }));
}

export async function poolReadObjectStream(options = {}) {
  const pool = normalizePool(options.pool);
  const logicalKey = validateObjectKey(options.logicalKey);
  const row = db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?').get(pool, logicalKey);
  if (!row) throw new UserError(`存储池「${pool}」中未找到逻辑对象「${logicalKey}」。`, 404);
  const result = await readR2Object(row.alias, {
    bucket: row.bucket,
    key: row.objectKey,
    range: options.range,
    ifNoneMatch: options.ifNoneMatch,
    headOnly: Boolean(options.headOnly),
  });
  return {
    pool,
    logicalKey,
    alias: row.alias,
    bucket: row.bucket,
    objectKey: row.objectKey,
    contentType: row.contentType || result.contentType,
    ...result,
  };
}

const VALID_PERMS = new Set(['read', 'write', 'delete']);
const hashKey = value => createHash('sha256').update(value).digest('hex');

export function listApiKeys() {
  const rows = db.prepare('SELECT id, name, prefix, poolScope, permissions, createdAt, lastUsedAt FROM api_keys ORDER BY createdAt DESC').all();
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    poolScope: row.poolScope,
    permissions: row.permissions.split(',').filter(Boolean),
    createdAt: new Date(row.createdAt).toISOString(),
    lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
  }));
}

export function createApiKey(input = {}) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) throw new UserError('请输入 1–80 个字符的密钥名称。');
  const rawScope = typeof input.poolScope === 'string' && input.poolScope.trim() ? input.poolScope.trim().toLowerCase() : '*';
  const poolScope = rawScope === '*' ? '*' : normalizePool(rawScope);
  const rawPerms = Array.isArray(input.permissions)
    ? input.permissions
    : typeof input.permissions === 'string'
      ? input.permissions.split(',').map(s => s.trim()).filter(Boolean)
      : ['read', 'write', 'delete'];
  const perms = [...new Set(rawPerms)].filter(p => VALID_PERMS.has(p));
  if (!perms.length) throw new UserError('请至少选择一个权限（read / write / delete）。');

  const id = randomBytes(8).toString('hex');
  const token = 'r2k_' + randomBytes(24).toString('hex');
  const prefix = token.slice(0, 12);
  const now = Date.now();
  db.prepare(`INSERT INTO api_keys (id, name, prefix, keyHash, poolScope, permissions, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, name, prefix, hashKey(token), poolScope, perms.join(','), now);
  return {
    id,
    name,
    prefix,
    token,
    poolScope,
    permissions: perms,
    createdAt: new Date(now).toISOString(),
  };
}

export function deleteApiKey(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) throw new UserError('密钥 ID 无效。');
  if (!db.prepare('DELETE FROM api_keys WHERE id=?').run(id).changes)
    throw new UserError('API Key 不存在。', 404);
}

export function authenticateApiKey(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(r2k_[a-f0-9]{48})$/i);
  if (!match) return null;
  const row = db.prepare('SELECT id, name, prefix, poolScope, permissions FROM api_keys WHERE keyHash=?').get(hashKey(match[1]));
  if (!row) return null;
  db.prepare('UPDATE api_keys SET lastUsedAt=? WHERE id=?').run(Date.now(), row.id);
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    poolScope: row.poolScope,
    permissions: new Set(row.permissions.split(',').filter(Boolean)),
  };
}

export function assertApiKeyAccess(keyInfo, { pool = 'default', permission = 'read' } = {}) {
  if (!keyInfo) throw new UserError('缺少或无效的 API Key（需要 Authorization: Bearer r2k_...）。', 401);
  if (!keyInfo.permissions.has(permission))
    throw new UserError(`当前 API Key 缺少 ${permission} 权限。`, 403);
  if (pool && keyInfo.poolScope !== '*' && keyInfo.poolScope !== normalizePool(pool))
    throw new UserError(`当前 API Key 仅授权访问存储池「${keyInfo.poolScope}」。`, 403);
}

