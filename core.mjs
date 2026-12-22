import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { S3Client, ListBucketsCommand, ListObjectsV2Command, ListMultipartUploadsCommand, ListPartsCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, DeleteObjectCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

process.umask(0o077);
const directory = resolve(process.env.R2_MANAGER_DATA_DIR || fileURLToPath(new URL('./.r2-data', import.meta.url)));
mkdirSync(directory, { recursive: true, mode: 0o700 });
const keyPath = join(directory, 'vault.key');
function loadKey() {
  try { return readFileSync(keyPath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = join(directory, randomBytes(16).toString('hex'));
  writeFileSync(temporary, randomBytes(32), { flag: 'wx', mode: 0o600 });
  try { linkSync(temporary, keyPath); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { unlinkSync(temporary); }
  return readFileSync(keyPath);
}
const vaultKey = loadKey();
export const db = new DatabaseSync(join(directory, 'accounts.sqlite'));
db.exec(`PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS profiles (
    alias TEXT PRIMARY KEY, label TEXT NOT NULL, accountId TEXT NOT NULL,
    jurisdiction TEXT NOT NULL, bucket TEXT NOT NULL, credentials TEXT NOT NULL, metricsToken TEXT,
    dispatchEnabled INTEGER NOT NULL DEFAULT 0,
    poolGroup TEXT NOT NULL DEFAULT 'default',
    dispatchPriority INTEGER NOT NULL DEFAULT 100
  );
  CREATE TABLE IF NOT EXISTS account_capacity (
    accountId TEXT PRIMARY KEY, usedBytes INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS account_local_capacity (
    accountId TEXT PRIMARY KEY,
    usedBytes INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'delta',
    updatedAt INTEGER NOT NULL,
    reconciledAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS write_capacity_grants (
    id TEXT PRIMARY KEY, accountId TEXT NOT NULL, bucket TEXT NOT NULL, objectKey TEXT NOT NULL,
    uploadId TEXT, sizeBytes INTEGER NOT NULL, expiresAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS write_capacity_grants_account ON write_capacity_grants(accountId, expiresAt)`);

function hasProfileColumn(name) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('profiles') WHERE name = ?").get(name));
}
const migrations = [
  ['metricsToken', 'ALTER TABLE profiles ADD COLUMN metricsToken TEXT'],
  ['dispatchEnabled', 'ALTER TABLE profiles ADD COLUMN dispatchEnabled INTEGER NOT NULL DEFAULT 0'],
  ['poolGroup', "ALTER TABLE profiles ADD COLUMN poolGroup TEXT NOT NULL DEFAULT 'default'"],
  ['dispatchPriority', 'ALTER TABLE profiles ADD COLUMN dispatchPriority INTEGER NOT NULL DEFAULT 100'],
];
if (migrations.some(([name]) => !hasProfileColumn(name))) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [name, sql] of migrations) {
      if (!hasProfileColumn(name)) db.exec(sql);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export const aliasPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const bucketPattern = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const jurisdictions = ['', 'eu', 'fedramp', 'us'];
const configuredDefaultBucket = (process.env.R2_DEFAULT_BUCKET || 'r2-pool').trim().toLowerCase();
if (!bucketPattern.test(configuredDefaultBucket)) {
  throw new Error('Invalid R2_DEFAULT_BUCKET: must be a valid S3/R2 bucket name (3-63 chars, lowercase alphanumeric and hyphens).');
}

export function validateObjectKey(key) {
  if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 1024 ||
      key.split('/').some(segment => segment === '.' || segment === '..'))
    throw new UserError('对象键无效。');
  return key;
}

function seal(alias, credentials) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vaultKey, nonce);
  cipher.setAAD(Buffer.from(alias));
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64');
}
function unseal(alias, credentials) {
  const data = Buffer.from(credentials, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', vaultKey, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(alias));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
}
export const FREE_BYTES = 10_000_000_000;
export const SAFETY_RESERVE_BYTES = 100_000_000;
export const WRITE_LIMIT_BYTES = FREE_BYTES - SAFETY_RESERVE_BYTES;
export const WARN_BYTES = 9_000_000_000;
export const CAPACITY_CACHE_TTL_MS = 60_000;
export const DEFAULT_BUCKET = configuredDefaultBucket;

export function formatGb(bytes) {
  return (bytes / 1e9).toFixed(2).replace(/\.?0+$/, '') + ' GB';
}

export function buildCapacity(usedBytes, updatedAtMs) {
  const remainingBytes = Math.max(0, FREE_BYTES - usedBytes);
  const writableRemainingBytes = Math.max(0, WRITE_LIMIT_BYTES - usedBytes);
  const writeLocked = usedBytes >= WRITE_LIMIT_BYTES;
  const warning = usedBytes >= WARN_BYTES;
  const status = writeLocked ? 'locked' : warning ? 'warning' : 'ok';
  return {
    usedBytes,
    freeBytes: FREE_BYTES,
    safetyReserveBytes: SAFETY_RESERVE_BYTES,
    writeLimitBytes: WRITE_LIMIT_BYTES,
    remainingBytes,
    writableRemainingBytes,
    usageRatio: Number((usedBytes / FREE_BYTES).toFixed(4)),
    status,
    warning,
    writeLocked,
    updatedAt: new Date(updatedAtMs).toISOString(),
  };
}

export function getCachedCapacity(accountId) {
  const row = db.prepare('SELECT usedBytes, updatedAt FROM account_capacity WHERE accountId=?').get(accountId);
  if (!row) return null;
  return { ...buildCapacity(row.usedBytes, row.updatedAt), updatedAtMs: row.updatedAt };
}

function saveCachedCapacity(accountId, usedBytes, updatedAtMs = Date.now()) {
  db.prepare(`INSERT INTO account_capacity (accountId, usedBytes, updatedAt)
    VALUES (?, ?, ?)
    ON CONFLICT(accountId) DO UPDATE SET usedBytes=excluded.usedBytes, updatedAt=excluded.updatedAt`)
    .run(accountId, usedBytes, updatedAtMs);
  return buildCapacity(usedBytes, updatedAtMs);
}

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function indexedBytesForAccount(accountId) {
  if (!hasTable('virtual_objects')) return 0;
  const row = db.prepare(`SELECT COALESCE(SUM(v.sizeBytes), 0) AS bytes
    FROM virtual_objects v
    INNER JOIN profiles p ON p.alias = v.alias
    WHERE p.accountId = ?`).get(accountId);
  return Math.max(0, Number(row?.bytes || 0));
}

export function getLocalCapacity(accountId) {
  const row = db.prepare('SELECT usedBytes, source, updatedAt, reconciledAt FROM account_local_capacity WHERE accountId=?').get(accountId);
  if (!row) return null;
  return {
    usedBytes: Math.max(0, Number(row.usedBytes || 0)),
    source: row.source || 'delta',
    updatedAtMs: Number(row.updatedAt || 0),
    updatedAt: new Date(Number(row.updatedAt || 0)).toISOString(),
    reconciledAt: row.reconciledAt ? new Date(Number(row.reconciledAt)).toISOString() : null,
    reconciledAtMs: row.reconciledAt ? Number(row.reconciledAt) : null,
    seeded: true,
  };
}

function effectiveLocalBase(accountId) {
  const local = getLocalCapacity(accountId);
  if (local) return local;
  const cloud = db.prepare('SELECT usedBytes, updatedAt FROM account_capacity WHERE accountId=?').get(accountId);
  const indexed = indexedBytesForAccount(accountId);
  const usedBytes = Math.max(Number(cloud?.usedBytes || 0), indexed);
  const updatedAtMs = Number(cloud?.updatedAt || Date.now());
  return {
    usedBytes,
    source: 'bootstrap',
    updatedAtMs,
    updatedAt: new Date(updatedAtMs).toISOString(),
    reconciledAt: null,
    reconciledAtMs: null,
    seeded: false,
  };
}

export function setLocalCapacity(accountId, usedBytes, options = {}) {
  const { source = 'scan', reconciled = true } = options;
  const safeBytes = Math.max(0, Math.floor(Number(usedBytes) || 0));
  const now = Date.now();
  const reconciledAt = reconciled ? now : null;
  db.prepare(`INSERT INTO account_local_capacity (accountId, usedBytes, source, updatedAt, reconciledAt)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(accountId) DO UPDATE SET
      usedBytes=excluded.usedBytes,
      source=excluded.source,
      updatedAt=excluded.updatedAt,
      reconciledAt=COALESCE(excluded.reconciledAt, account_local_capacity.reconciledAt)`)
    .run(accountId, safeBytes, source, now, reconciledAt);
  return getLocalCapacity(accountId);
}

export function adjustLocalCapacityRaw(accountId, deltaBytes, source = 'delta') {
  const delta = Math.trunc(Number(deltaBytes) || 0);
  const base = effectiveLocalBase(accountId);
  const next = Math.max(0, base.usedBytes + delta);
  const now = Date.now();
  db.prepare(`INSERT INTO account_local_capacity (accountId, usedBytes, source, updatedAt, reconciledAt)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(accountId) DO UPDATE SET
      usedBytes=excluded.usedBytes,
      source=excluded.source,
      updatedAt=excluded.updatedAt`)
    .run(accountId, next, source, now, base.reconciledAtMs ?? null);
  return getLocalCapacity(accountId);
}

export function adjustLocalCapacity(accountId, deltaBytes, source = 'delta') {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = adjustLocalCapacityRaw(accountId, deltaBytes, source);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function adjustLocalCapacityByAliasRaw(alias, deltaBytes, source = 'delta') {
  const row = db.prepare('SELECT accountId FROM profiles WHERE alias=?').get(alias);
  if (!row) return null;
  return adjustLocalCapacityRaw(row.accountId, deltaBytes, source);
}

export function adjustLocalCapacityByAlias(alias, deltaBytes, source = 'delta') {
  const row = db.prepare('SELECT accountId FROM profiles WHERE alias=?').get(alias);
  if (!row) return null;
  return adjustLocalCapacity(row.accountId, deltaBytes, source);
}

export function sumActiveGrants(accountId, skipId = null) {
  const rows = db.prepare('SELECT id, sizeBytes FROM write_capacity_grants WHERE accountId=? AND expiresAt>?')
    .all(accountId, Date.now());
  return rows.reduce((sum, row) => row.id === skipId ? sum : sum + Math.max(0, Number(row.sizeBytes || 0)), 0);
}

export function buildMergedCapacity(accountId, cloudCap) {
  const localRow = getLocalCapacity(accountId);
  if (!cloudCap && !localRow) return null;
  const local = localRow || effectiveLocalBase(accountId);
  const reservedBytes = sumActiveGrants(accountId);
  const cloudUsedBytes = cloudCap ? Math.max(0, Number(cloudCap.usedBytes || 0)) : null;
  const baseUsed = Math.max(cloudUsedBytes ?? 0, local.usedBytes);
  const effectiveUsed = baseUsed + reservedBytes;
  const updatedMs = Math.max(
    cloudCap ? Date.parse(cloudCap.updatedAt) || 0 : 0,
    local.updatedAtMs || 0,
  ) || Date.now();
  return {
    ...buildCapacity(effectiveUsed, updatedMs),
    cloudUsedBytes,
    localUsedBytes: local.usedBytes,
    localSeeded: local.seeded,
    localReconciledAt: local.reconciledAt,
    reservedBytes,
    capacitySource: cloudUsedBytes === null || local.usedBytes > cloudUsedBytes ? 'local' : 'cloud',
  };
}

export function checkLocalWriteAdmission(accountId, sizeBytes = 0, skipId = null) {
  const needed = Math.max(0, Math.trunc(Number(sizeBytes) || 0));
  const local = effectiveLocalBase(accountId);
  const reservedBytes = sumActiveGrants(accountId, skipId);
  const effectiveUsed = local.usedBytes + reservedBytes;
  const cloudRow = db.prepare('SELECT usedBytes FROM account_capacity WHERE accountId=?').get(accountId);
  const cloudUsedBytes = cloudRow ? Math.max(0, Number(cloudRow.usedBytes || 0)) : null;
  const cap = {
    ...buildCapacity(Math.max(cloudUsedBytes ?? 0, local.usedBytes) + reservedBytes, local.updatedAtMs || Date.now()),
    cloudUsedBytes,
    localUsedBytes: local.usedBytes,
    localSeeded: local.seeded,
    localReconciledAt: local.reconciledAt,
    reservedBytes,
    capacitySource: 'local',
  };
  const localCap = buildCapacity(effectiveUsed, local.updatedAtMs || Date.now());
  if (localCap.writeLocked) {
    return {
      allowed: false,
      reason: `本地离线账本已达 9.9 GB 写锁线（已用 ${formatGb(local.usedBytes)}${reservedBytes ? ` + 在途预留 ${formatGb(reservedBytes)}` : ''}）`,
      capacity: cap,
    };
  }
  if (localCap.writableRemainingBytes < needed) {
    return {
      allowed: false,
      reason: `本地离线账本安全可写余量不足（剩余 ${formatGb(localCap.writableRemainingBytes)} < 需 ${formatGb(needed)}）`,
      capacity: cap,
    };
  }
  return { allowed: true, reason: null, capacity: cap };
}

function pruneOrphanCapacities() {
  db.exec('DELETE FROM account_capacity WHERE accountId NOT IN (SELECT DISTINCT accountId FROM profiles)');
  db.exec('DELETE FROM account_local_capacity WHERE accountId NOT IN (SELECT DISTINCT accountId FROM profiles)');
}

export function listTokenCandidates(accountId, preferredAlias) {
  return db.prepare(`SELECT alias, metricsToken FROM profiles
    WHERE accountId=? AND metricsToken IS NOT NULL
    ORDER BY CASE WHEN alias=? THEN 0 ELSE 1 END, alias`).all(accountId, preferredAlias || '');
}

function parseDispatchOptions(input, existing) {
  const rawEnabled = input?.dispatchEnabled;
  let dispatchEnabled;
  if (rawEnabled === undefined) {
    dispatchEnabled = existing ? Boolean(existing.dispatchEnabled) : false;
  } else if (typeof rawEnabled === 'boolean') {
    dispatchEnabled = rawEnabled;
  } else if (rawEnabled === 1 || rawEnabled === '1' || rawEnabled === 'true' || rawEnabled === 'on') {
    dispatchEnabled = true;
  } else if (rawEnabled === 0 || rawEnabled === '0' || rawEnabled === 'false' || rawEnabled === '') {
    dispatchEnabled = false;
  } else {
    throw new UserError('调度开关参数无效。');
  }

  const rawGroup = input?.poolGroup;
  const poolGroup = rawGroup === undefined
    ? (existing?.poolGroup || 'default')
    : (typeof rawGroup === 'string' && rawGroup.trim() ? rawGroup.trim().toLowerCase() : 'default');
  if (!aliasPattern.test(poolGroup))
    throw new UserError('调度分组须为 1–40 个小写字母、数字、下划线或连字符，并以字母或数字开头。');

  const rawPriority = input?.dispatchPriority;
  let dispatchPriority;
  if (rawPriority === undefined || rawPriority === '') {
    dispatchPriority = existing ? Number(existing.dispatchPriority) : 100;
  } else {
    const parsed = Number(rawPriority);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 9999)
      throw new UserError('调度优先级须为 0–9999 的整数（越小越优先）。');
    dispatchPriority = parsed;
  }
  return { dispatchEnabled, poolGroup, dispatchPriority };
}

export function listProfiles() {
  const rows = db.prepare(`SELECT p.alias, p.label, p.accountId, p.jurisdiction, p.bucket,
      p.dispatchEnabled, p.poolGroup, p.dispatchPriority,
      (p.metricsToken IS NOT NULL) AS hasOwnMetricsToken,
      c.usedBytes, c.updatedAt
    FROM profiles p
    LEFT JOIN account_capacity c ON c.accountId = p.accountId
    ORDER BY p.alias`).all();
  const accountsWithToken = new Set(rows.filter(row => row.hasOwnMetricsToken).map(row => row.accountId));
  return rows.map(row => ({
    alias: row.alias,
    label: row.label,
    accountId: row.accountId,
    jurisdiction: row.jurisdiction,
    bucket: row.bucket,
    dispatchEnabled: Boolean(row.dispatchEnabled),
    poolGroup: row.poolGroup || 'default',
    dispatchPriority: Number(row.dispatchPriority ?? 100),
    hasMetricsToken: accountsWithToken.has(row.accountId),
    capacity: buildMergedCapacity(row.accountId, row.usedBytes != null ? buildCapacity(row.usedBytes, row.updatedAt) : null),
  }));
}
export function saveProfile(input, editingAlias) {
  const { alias, label, accountId, jurisdiction, bucket, accessKeyId, secretAccessKey, metricsToken = '' } = input ?? {};
  if (typeof alias !== 'string' || !aliasPattern.test(alias) || (editingAlias && alias !== editingAlias))
    throw new UserError('别名须为 1–40 个小写字母、数字、下划线或连字符，并以字母或数字开头。');
  if (typeof label !== 'string' || !label.trim() || label.trim().length > 80)
    throw new UserError('请输入 1–80 个字符的显示名称。');
  if (typeof accountId !== 'string' || !/^[a-f0-9]{32}$/i.test(accountId))
    throw new UserError('Account ID 须为 32 位十六进制字符。');
  if (!jurisdictions.includes(jurisdiction) || typeof bucket !== 'string' || (bucket && !bucketPattern.test(bucket)))
    throw new UserError('检查辖区和默认桶名称。');
  const resolvedBucket = (!editingAlias && !bucket) ? DEFAULT_BUCKET : bucket;
  const existing = editingAlias
    ? db.prepare('SELECT dispatchEnabled, poolGroup, dispatchPriority FROM profiles WHERE alias=?').get(editingAlias)
    : null;
  if (editingAlias && !existing) throw new UserError('账号不存在。', 404);
  const dispatch = parseDispatchOptions(input, existing);
  const profile = {
    alias, label: label.trim(), accountId: accountId.toLowerCase(), jurisdiction, bucket: resolvedBucket,
    dispatchEnabled: dispatch.dispatchEnabled,
    poolGroup: dispatch.poolGroup,
    dispatchPriority: dispatch.dispatchPriority,
  };
  const unchanged = editingAlias && accessKeyId === '' && secretAccessKey === '';
  if (!unchanged && (![accessKeyId, secretAccessKey].every(value => typeof value === 'string' && /^\S{1,256}$/.test(value))))
    throw new UserError('请同时填写 Access Key ID 和 Secret Access Key。');
  if (typeof metricsToken !== 'string' || (metricsToken && !/^[A-Za-z0-9_-]{1,256}$/.test(metricsToken)))
    throw new UserError('Cloudflare API Token 格式无效。');
  const token = metricsToken ? seal('metrics:' + alias, metricsToken) : null;
  const credentials = unchanged ? null : seal(alias, { accessKeyId, secretAccessKey });
  const values = [
    profile.label, profile.accountId, jurisdiction, resolvedBucket, credentials,
    dispatch.dispatchEnabled ? 1 : 0, dispatch.poolGroup, dispatch.dispatchPriority,
  ];
  if (editingAlias) {
    const result = db.prepare(`UPDATE profiles
      SET label=?, accountId=?, jurisdiction=?, bucket=?, credentials=COALESCE(?, credentials),
          dispatchEnabled=?, poolGroup=?, dispatchPriority=?,
          metricsToken=COALESCE(?, CASE WHEN accountId=? THEN metricsToken END)
      WHERE alias=?`).run(...values, token, profile.accountId, alias);
    if (!result.changes) throw new UserError('账号不存在。', 404);
    pruneOrphanCapacities();
  } else {
    const result = db.prepare(`INSERT INTO profiles
        (alias, label, accountId, jurisdiction, bucket, credentials, dispatchEnabled, poolGroup, dispatchPriority, metricsToken)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(alias) DO NOTHING`).run(alias, ...values, token);
    if (!result.changes) throw new UserError('别名已存在。', 409);
  }
  const hasMetricsToken = listTokenCandidates(profile.accountId, alias).length > 0;
  const cached = getCachedCapacity(profile.accountId);
  return {
    ...profile,
    hasMetricsToken,
    capacity: buildMergedCapacity(profile.accountId, cached ? (({ updatedAtMs: _ignore, ...rest }) => rest)(cached) : null),
  };
}
export function updateProfileDispatch(alias, input) {
  const existing = db.prepare('SELECT alias, label, accountId, jurisdiction, bucket, dispatchEnabled, poolGroup, dispatchPriority FROM profiles WHERE alias=?').get(alias);
  if (!existing) throw new UserError('账号不存在。', 404);
  const dispatch = parseDispatchOptions(input, existing);
  db.prepare('UPDATE profiles SET dispatchEnabled=?, poolGroup=?, dispatchPriority=? WHERE alias=?')
    .run(dispatch.dispatchEnabled ? 1 : 0, dispatch.poolGroup, dispatch.dispatchPriority, alias);
  const hasMetricsToken = listTokenCandidates(existing.accountId, alias).length > 0;
  const cached = getCachedCapacity(existing.accountId);
  return {
    alias: existing.alias,
    label: existing.label,
    accountId: existing.accountId,
    jurisdiction: existing.jurisdiction,
    bucket: existing.bucket,
    dispatchEnabled: dispatch.dispatchEnabled,
    poolGroup: dispatch.poolGroup,
    dispatchPriority: dispatch.dispatchPriority,
    hasMetricsToken,
    capacity: buildMergedCapacity(existing.accountId, cached ? (({ updatedAtMs: _ignore, ...rest }) => rest)(cached) : null),
  };
}
export function deleteProfile(alias) {
  if (!db.prepare('DELETE FROM profiles WHERE alias=?').run(alias).changes)
    throw new UserError('账号不存在。', 404);
  pruneOrphanCapacities();
}

async function queryCloudflareUsage(accountId, token) {
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/metrics`, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 401 || response.status === 403)
      throw new UserError('Cloudflare 拒绝查询。请检查 Token 是否有效且有此账号的 R2 读取权限。', 403);

    const data = response.ok ? await response.json() : null;
    if (!data?.success || !data.result || typeof data.result !== 'object' || Array.isArray(data.result))
      throw new Error('Invalid storage metrics');
    const standard = data.result.standard;
    if (standard !== undefined && (!standard || typeof standard !== 'object' || Array.isArray(standard)))
      throw new Error('Invalid storage class');
    const sizes = ['published', 'uploaded'].flatMap(state =>
      ['payloadSize', 'metadataSize'].map(field => standard?.[state]?.[field] ?? 0));
    if (!sizes.every(size => Number.isFinite(size) && size >= 0))
      throw new Error('Invalid storage size');
    return sizes.reduce((total, size) => total + size, 0);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError('暂时无法获取 Cloudflare 存储用量，请重试。', 502);
  }
}

export async function fetchAccountCapacity(accountId, preferredAlias) {
  const candidates = listTokenCandidates(accountId, preferredAlias);
  if (!candidates.length)
    throw new UserError('请编辑账号，填写有 R2 读取权限的 Cloudflare API Token。', 409);
  let lastError;
  for (const candidate of candidates) {
    const token = unseal('metrics:' + candidate.alias, candidate.metricsToken);
    try {
      const usedBytes = await queryCloudflareUsage(accountId, token);
      return saveCachedCapacity(accountId, usedBytes);
    } catch (error) {
      lastError = error;
      if (!(error instanceof UserError) || error.status !== 403) throw error;
    }
  }
  throw lastError;
}

export async function storageCapacity(alias, options = {}) {
  const { refresh = true } = options;
  const profile = db.prepare('SELECT alias, label, accountId FROM profiles WHERE alias=?').get(alias);
  if (!profile) throw new UserError('账号不存在。', 404);
  if (!refresh) {
    const cached = getCachedCapacity(profile.accountId);
    const merged = buildMergedCapacity(profile.accountId, cached ? (({ updatedAtMs: _ignore, ...rest }) => rest)(cached) : null);
    if (merged) {
      return { alias: profile.alias, label: profile.label, accountId: profile.accountId, ...merged };
    }
  }
  const cloudCap = await fetchAccountCapacity(profile.accountId, profile.alias);
  const capacity = buildMergedCapacity(profile.accountId, cloudCap);
  return { alias: profile.alias, label: profile.label, accountId: profile.accountId, ...capacity };
}

export async function refreshAllCapacities(options = {}) {
  const { refresh = true } = options;
  const profiles = db.prepare('SELECT alias, label, accountId FROM profiles ORDER BY alias').all();
  const byAccount = new Map();
  for (const profile of profiles) {
    if (!byAccount.has(profile.accountId)) byAccount.set(profile.accountId, []);
    byAccount.get(profile.accountId).push(profile);
  }
  const accountResults = new Map();
  const accountEntries = [...byAccount.entries()];
  const concurrency = Math.min(4, accountEntries.length || 1);
  let index = 0;

  async function worker() {
    while (index < accountEntries.length) {
      const [accountId, group] = accountEntries[index++];
      const hasToken = listTokenCandidates(accountId, group[0].alias).length > 0;
      const cachedRow = getCachedCapacity(accountId);
      const cached = buildMergedCapacity(accountId, cachedRow ? (({ updatedAtMs: _ignore, ...rest }) => rest)(cachedRow) : null);
      if (!refresh) {
        if (cached) {
          accountResults.set(accountId, { ok: true, configured: hasToken, capacity: cached });
        } else {
          accountResults.set(accountId, {
            ok: false,
            configured: hasToken,
            error: hasToken ? '尚未刷新存储用量。' : '未配置 Cloudflare API Token。',
            cached: null,
          });
        }
        continue;
      }
      if (!hasToken) {
        accountResults.set(accountId, {
          ok: false,
          configured: false,
          error: '未配置 Cloudflare API Token。',
          cached,
        });
        continue;
      }
      try {
        const cloudCap = await fetchAccountCapacity(accountId, group[0].alias);
        const capacity = buildMergedCapacity(accountId, cloudCap);
        accountResults.set(accountId, { ok: true, configured: true, capacity });
      } catch (error) {
        accountResults.set(accountId, {
          ok: false,
          configured: true,
          error: error instanceof UserError ? error.message : '暂时无法获取 Cloudflare 存储用量，请重试。',
          cached,
        });
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  const accounts = profiles.map(profile => {
    const result = accountResults.get(profile.accountId);
    if (result.ok) {
      return {
        alias: profile.alias,
        label: profile.label,
        accountId: profile.accountId,
        ok: true,
        configured: result.configured,
        ...result.capacity,
      };
    }
    return {
      alias: profile.alias,
      label: profile.label,
      accountId: profile.accountId,
      ok: false,
      configured: result.configured,
      error: result.error,
      ...(result.cached ? { ...result.cached, stale: true } : {}),
    };
  });

  let checkedCloudflareAccounts = 0;
  let warningCloudflareAccounts = 0;
  let lockedCloudflareAccounts = 0;
  let totalUsedBytes = 0;
  let totalFreeBytes = 0;
  let totalRemainingBytes = 0;
  let totalWritableRemainingBytes = 0;
  for (const result of accountResults.values()) {
    const cap = result.ok ? result.capacity : result.cached;
    if (!cap) continue;
    checkedCloudflareAccounts++;
    if (cap.warning) warningCloudflareAccounts++;
    if (cap.writeLocked) lockedCloudflareAccounts++;
    totalUsedBytes += cap.usedBytes;
    totalFreeBytes += cap.freeBytes;
    totalRemainingBytes += cap.remainingBytes;
    totalWritableRemainingBytes += cap.writableRemainingBytes;
  }

  return {
    accounts,
    summary: {
      totalAliases: profiles.length,
      totalCloudflareAccounts: byAccount.size,
      checkedCloudflareAccounts,
      warningAliases: accounts.filter(item => item.warning).length,
      lockedAliases: accounts.filter(item => item.writeLocked).length,
      warningCloudflareAccounts,
      lockedCloudflareAccounts,
      totalUsedBytes,
      totalFreeBytes,
      totalRemainingBytes,
      totalWritableRemainingBytes,
      safetyReserveBytes: SAFETY_RESERVE_BYTES,
      writeLimitBytes: WRITE_LIMIT_BYTES,
      warnBytes: WARN_BYTES,
      refreshedAt: new Date().toISOString(),
    },
  };
}

export function requireWriteSize(value) {
  const size = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isSafeInteger(size) || size < 0)
    throw new UserError('写入请求必须提供准确的文件大小（非负整数，单位为字节）。');
  return size;
}

const activeWriteCapacityChecks = new Map();
const writeFootprint = Symbol('writeFootprint');
const accountGrants = db.prepare('SELECT * FROM write_capacity_grants WHERE accountId=? AND expiresAt>?');
const expireGrants = db.prepare('DELETE FROM write_capacity_grants WHERE expiresAt<=?');
const saveGrant = db.prepare(`INSERT INTO write_capacity_grants(id,accountId,bucket,objectKey,uploadId,sizeBytes,expiresAt)
  VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET uploadId=COALESCE(excluded.uploadId,write_capacity_grants.uploadId),
  expiresAt=MAX(write_capacity_grants.expiresAt,excluded.expiresAt)`);

function outstandingBytes(grant, footprint) {
  if (!grant.uploadId) return grant.sizeBytes;
  const published = footprint.objects.get(JSON.stringify([grant.bucket, grant.objectKey]));
  if (published === grant.sizeBytes) return 0;
  const uploaded = footprint.parts.get(JSON.stringify([grant.bucket, grant.objectKey, grant.uploadId])) || 0;
  return Math.max(0, grant.sizeBytes - uploaded);
}

function hasActiveUntrackedWrites(accountId) {
  const pendingPut = db.prepare('SELECT 1 FROM write_capacity_grants WHERE accountId=? AND uploadId IS NULL AND expiresAt>? LIMIT 1')
    .get(accountId, Date.now());
  if (pendingPut) return true;
  if (hasTable('drive_uploads')) {
    const committing = db.prepare(`SELECT 1 FROM drive_uploads d
      INNER JOIN profiles p ON p.alias = d.alias
      WHERE p.accountId=? AND d.state='committing' LIMIT 1`).get(accountId);
    if (committing) return true;
  }
  return false;
}

function computeTrackedPartsBytes(accountId, footprint) {
  let tracked = 0;
  for (const grant of accountGrants.all(accountId, Date.now())) {
    if (!grant.uploadId) continue;
    const published = footprint.objects.get(JSON.stringify([grant.bucket, grant.objectKey]));
    if (published === grant.sizeBytes) continue;
    tracked += footprint.parts.get(JSON.stringify([grant.bucket, grant.objectKey, grant.uploadId])) || 0;
  }
  return tracked;
}

function reconcileLocalFromScan(accountId, actualUsedBytes, footprint, localBeforeMs) {
  const trackedPartsBytes = computeTrackedPartsBytes(accountId, footprint);
  const localTarget = Math.max(0, actualUsedBytes - trackedPartsBytes);
  const current = getLocalCapacity(accountId);
  if (!current || localTarget > current.usedBytes) {
    return setLocalCapacity(accountId, localTarget, { source: 'scan', reconciled: true });
  }
  if (localTarget < current.usedBytes && current.updatedAtMs === localBeforeMs && !hasActiveUntrackedWrites(accountId)) {
    return setLocalCapacity(accountId, localTarget, { source: 'scan', reconciled: true });
  }
  return current;
}

function capacityWithGrants(accountId, current, skipId) {
  const local = effectiveLocalBase(accountId);
  const footprint = current[writeFootprint];
  const reportedUsedBytes = current.reportedUsedBytes ?? current.usedBytes ?? 0;
  const actualUsedBytes = current.actualUsedBytes ?? null;
  const baseUsed = Math.max(reportedUsedBytes, actualUsedBytes ?? 0, local.usedBytes);
  const reservedBytes = footprint
    ? accountGrants.all(accountId, Date.now()).reduce((sum, grant) =>
        grant.id === skipId ? sum : sum + outstandingBytes(grant, footprint), 0)
    : sumActiveGrants(accountId, skipId);
  return {
    ...current,
    ...buildCapacity(baseUsed + reservedBytes, Date.parse(current.updatedAt)),
    cloudUsedBytes: reportedUsedBytes,
    reportedUsedBytes,
    ...(actualUsedBytes !== null ? { actualUsedBytes } : {}),
    localUsedBytes: local.usedBytes,
    localSeeded: local.seeded,
    localReconciledAt: local.reconciledAt,
    reservedBytes,
  };
}

export function fetchWriteCapacity(accountId, alias) {
  const profile = db.prepare('SELECT * FROM profiles WHERE accountId=? AND alias=?').get(accountId, alias);
  if (!profile) throw new UserError('存储节点配置已变化。', 409);
  const identity = JSON.stringify([accountId, profile.jurisdiction, alias]);
  let task = activeWriteCapacityChecks.get(identity);
  if (!task) {
    task = verifyWriteCapacity(profile).finally(() => activeWriteCapacityChecks.delete(identity));
    activeWriteCapacityChecks.set(identity, task);
  }
  return task.then(capacity => capacityWithGrants(accountId, capacity));
}

export async function reconcileAccountLocalCapacity(alias) {
  const profile = db.prepare('SELECT * FROM profiles WHERE alias=?').get(alias);
  if (!profile) throw new UserError('账号不存在。', 404);
  const localBefore = getLocalCapacity(profile.accountId)?.updatedAtMs ?? null;
  const client = createStorageClient(profile);
  const signal = AbortSignal.timeout(30000);
  const send = command => client.send(command, { abortSignal: signal });
  try {
    const names = new Set([profile.bucket]);
    let cursor;
    do {
      const page = await send(new ListBucketsCommand({ ContinuationToken: cursor }));
      for (const bucket of page.Buckets || []) names.add(bucket.Name);
      cursor = page.ContinuationToken;
    } while (cursor);
    const footprint = { objects: new Map(), parts: new Map() };
    const totals = await Promise.all([...names].filter(Boolean).map(bucket => scanBucketBytes(send, bucket, footprint)));
    const actualUsedBytes = totals.reduce((total, bytes) => total + bytes, 0);
    const local = reconcileLocalFromScan(profile.accountId, actualUsedBytes, footprint, localBefore);
    return {
      alias: profile.alias,
      accountId: profile.accountId,
      actualUsedBytes,
      localUsedBytes: local.usedBytes,
      reconciledAt: local.reconciledAt,
      buckets: [...names].filter(Boolean),
    };
  } finally {
    client.destroy();
  }
}

async function verifyWriteCapacity(profile) {
  const reported = await fetchAccountCapacity(profile.accountId, profile.alias);
  if (reported.writeLocked) {
    const local = effectiveLocalBase(profile.accountId);
    return {
      ...reported,
      reportedUsedBytes: reported.usedBytes,
      cloudUsedBytes: reported.usedBytes,
      localUsedBytes: local.usedBytes,
      localSeeded: local.seeded,
      localReconciledAt: local.reconciledAt,
    };
  }
  const localBefore = getLocalCapacity(profile.accountId)?.updatedAtMs ?? null;
  const client = createStorageClient(profile);
  const signal = AbortSignal.timeout(15000);
  const send = command => client.send(command, { abortSignal: signal });
  try {
    const names = new Set([profile.bucket]);
    let cursor;
    do {
      const page = await send(new ListBucketsCommand({ ContinuationToken: cursor }));
      for (const bucket of page.Buckets || []) names.add(bucket.Name);
      cursor = page.ContinuationToken;
    } while (cursor);

    const footprint = { objects: new Map(), parts: new Map() };
    const totals = await Promise.all([...names].filter(Boolean).map(bucket => scanBucketBytes(send, bucket, footprint)));
    const actualUsedBytes = totals.reduce((total, bytes) => total + bytes, 0);
    const local = reconcileLocalFromScan(profile.accountId, actualUsedBytes, footprint, localBefore);
    const baseUsed = Math.max(reported.usedBytes, actualUsedBytes, local.usedBytes);
    return {
      ...buildCapacity(baseUsed, Date.now()),
      reportedUsedBytes: reported.usedBytes,
      cloudUsedBytes: reported.usedBytes,
      actualUsedBytes,
      localUsedBytes: local.usedBytes,
      localSeeded: local.seeded,
      localReconciledAt: local.reconciledAt,
      [writeFootprint]: footprint,
    };
  } finally {
    client.destroy();
  }
}

async function scanBucketBytes(send, bucket, footprint) {
  const uploads = [];
  let keyMarker, uploadMarker;
  do {
    const page = await send(new ListMultipartUploadsCommand({
      Bucket: bucket, KeyMarker: keyMarker, UploadIdMarker: uploadMarker,
    }));
    uploads.push(...(page.Uploads || []));
    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker) throw new Error('Missing multipart upload marker');
    keyMarker = page.NextKeyMarker;
    uploadMarker = page.NextUploadIdMarker;
  } while (true);

  let total = 0;
  let nextUpload = 0;
  await Promise.all(Array.from({ length: Math.min(4, uploads.length) }, async () => {
    while (nextUpload < uploads.length) {
      const upload = uploads[nextUpload++];
      let marker;
      let bytes = 0;
      try {
        do {
          const page = await send(new ListPartsCommand({
            Bucket: bucket, Key: upload.Key, UploadId: upload.UploadId, PartNumberMarker: marker,
          }));
          for (const part of page.Parts || []) bytes += requireWriteSize(part.Size);
          if (!page.IsTruncated) break;
          if (!page.NextPartNumberMarker) throw new Error('Missing multipart part marker');
          marker = page.NextPartNumberMarker;
        } while (true);
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 404) throw error;
        continue;
      }
      total += bytes;
      footprint.parts.set(JSON.stringify([bucket, upload.Key, upload.UploadId]), bytes);
    }
  }));

  // List published objects last so any multipart upload completed during the scan is counted.
  let cursor;
  do {
    const page = await send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: cursor, MaxKeys: 1000 }));
    for (const object of page.Contents || []) {
      total += requireWriteSize(object.Size);
      if (object.Key.startsWith('.drive-objects/'))
        footprint.objects.set(JSON.stringify([bucket, object.Key]), object.Size);
    }
    if (page.IsTruncated && !page.NextContinuationToken) throw new Error('Missing object continuation token');
    cursor = page.NextContinuationToken;
  } while (cursor);
  return total;
}

function writeLockMessage(alias, usedBytes) {
  return `账号「${alias}」已用 ${formatGb(usedBytes)} / 10 GB，已达到 9.9 GB 写入保护线（保留 100 MB 安全空间），写入已锁定；空出空间降至 9.9 GB 以下后自动恢复。`;
}

async function readWriteCapacity(profile, selection) {
  let current = selection?.accountId === profile.accountId && selection.alias === profile.alias
    ? selection.capacity : null;
  if (!current) {
    try {
      current = await fetchWriteCapacity(profile.accountId, profile.alias);
    } catch {
      throw new UserError('暂时无法实时校验该账号存储余量。', 503);
    }
  }
  return current;
}

function assertWritable(profile, capacity, sizeBytes) {
  if (capacity.writeLocked) throw new UserError(writeLockMessage(profile.alias, capacity.usedBytes), 423);
  if (capacity.writableRemainingBytes < sizeBytes)
    throw new UserError(`账号「${profile.alias}」安全可写余量不足（剩余 ${formatGb(capacity.writableRemainingBytes)} < 需 ${formatGb(sizeBytes)}）。`, 507);
}

async function admitWrite(profile, sizeBytes, selection, grant) {
  // Fast offline gate: reject immediately using local capacity ledger + in-flight grants.
  const localCheck = checkLocalWriteAdmission(profile.accountId, sizeBytes, grant?.id ?? null);
  if (!localCheck.allowed) {
    const error = new UserError(localCheck.reason, localCheck.capacity.writeLocked ? 423 : 507);
    error.retryWriteAccount = true;
    throw error;
  }
  const current = await readWriteCapacity(profile, selection);
  if (!grant) {
    assertWritable(profile, capacityWithGrants(profile.accountId, current), sizeBytes);
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    expireGrants.run(now);
    const capacity = capacityWithGrants(profile.accountId, current, grant.id);
    const toReserve = current[writeFootprint] ? outstandingBytes(grant, current[writeFootprint]) : sizeBytes;
    assertWritable(profile, capacity, toReserve);
    saveGrant.run(grant.id, profile.accountId, grant.bucket, grant.objectKey, grant.uploadId || null, grant.sizeBytes, now + grant.ttlMs);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (error instanceof UserError && (error.status === 423 || error.status === 507))
      error.retryWriteAccount = true;
    throw error;
  }
}

export function attachMultipartGrant(id, uploadId) {
  db.prepare('UPDATE write_capacity_grants SET uploadId=? WHERE id=?').run(uploadId, id);
}

function createStorageClient(profile) {
  const location = profile.jurisdiction ? '.' + profile.jurisdiction : '';
  return new S3Client({
    region: 'auto', forcePathStyle: true,
    endpoint: `https://${profile.accountId}${location}.r2.cloudflarestorage.com`,
    credentials: unseal(profile.alias, profile.credentials),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  });
}

// Keep account credentials and the write lock inside the gateway.
export async function withUploadClient({ alias, bucket, pool }, write, work) {
  const profile = db.prepare('SELECT * FROM profiles WHERE alias=?').get(alias);
  if (!profile || profile.bucket !== bucket || profile.poolGroup !== pool || !profile.dispatchEnabled)
    throw new UserError('上传节点配置已变化，请重新选择文件。', 409);
  if (write) await admitWrite(profile, requireWriteSize(write.sizeBytes), write.selection, write.grant);
  const client = createStorageClient(profile);
  try {
    return await work(client);
  } finally {
    client.destroy();
  }
}

export async function runR2(alias, action, options = {}, selection) {
  const profile = db.prepare('SELECT * FROM profiles WHERE alias=?').get(alias);
  if (!profile) throw new UserError('账号不存在。', 404);
  const bucket = options.bucket || profile.bucket;
  if (bucket && (typeof bucket !== 'string' || !bucketPattern.test(bucket))) throw new UserError('桶名称无效。');
  const client = createStorageClient(profile);
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(10000) });
  try {
    if (action === 'buckets' || (action === 'test' && !bucket)) {
      const result = await send(new ListBucketsCommand({}));
      return { buckets: (result.Buckets || []).map(item => item.Name) };
    }
    if (!bucket) throw new UserError('请指定桶，或为账号设置默认桶。');
    if (action === 'objects' || action === 'test') {
      const { prefix, cursor } = options;
      if (prefix !== undefined && (typeof prefix !== 'string' || Buffer.byteLength(prefix) > 1024))
        throw new UserError('对象前缀无效。');
      if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 8192))
        throw new UserError('分页游标无效。');
      const result = await send(new ListObjectsV2Command({
        Bucket: bucket, Prefix: prefix, ContinuationToken: cursor, MaxKeys: action === 'test' ? 1 : 50,
      }));
      if (action === 'test') return { bucket, ok: true };
      return {
        bucket, cursor: result.NextContinuationToken || null,
        objects: (result.Contents || []).map(item => ({ key: item.Key, size: item.Size, modified: item.LastModified })),
      };
    }
    if (action === 'url') {
      const { key, operation } = options;
      validateObjectKey(key);
      if (operation !== 'get' && operation !== 'put') throw new UserError('操作须为 get 或 put。');
      let sizeBytes;
      if (operation === 'put') {
        sizeBytes = requireWriteSize(options.sizeBytes);
        await admitWrite(profile, sizeBytes, selection, {
          id: 'put:' + randomBytes(16).toString('hex'), bucket, objectKey: key, sizeBytes, ttlMs: 330_000,
        });
      }
      const command = operation === 'get' ? GetObjectCommand : PutObjectCommand;
      const requestedTtl = Number(options.expiresIn);
      const expiresIn =
        operation === 'get' && Number.isFinite(requestedTtl)
          ? Math.max(60, Math.min(3600, Math.floor(requestedTtl)))
          : 300;
      const input = { Bucket: bucket, Key: key };
      if (operation === 'put') input.ContentLength = sizeBytes;
      const url = await getSignedUrl(client, new command(input), { expiresIn });
      return { url, method: operation === 'get' ? 'GET' : 'PUT', expiresIn };
    }
    if (action === 'delete') {
      const key = validateObjectKey(options.key);
      let deletedBytes = Number.isSafeInteger(options.knownSizeBytes) && options.knownSizeBytes >= 0
        ? options.knownSizeBytes
        : null;
      if (deletedBytes === null) {
        try {
          const head = await send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
          if (Number.isSafeInteger(head.ContentLength) && head.ContentLength >= 0) {
            deletedBytes = head.ContentLength;
          }
        } catch (headError) {
          if (headError.$metadata?.httpStatusCode === 404) deletedBytes = 0;
        }
      }
      await send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      if (!options.skipLocalAdjust && deletedBytes && deletedBytes > 0) {
        adjustLocalCapacity(profile.accountId, -deletedBytes, 'direct-delete');
      }
      return { bucket, key, deleted: true, deletedBytes };
    }
    throw new UserError('操作不存在。', 404);
  } catch (error) {
    if (error instanceof UserError) throw error;
    const status = error.$metadata?.httpStatusCode;
    if (status === 403 || status === 401)
      throw new UserError('R2 拒绝访问。请检查密钥、辖区和桶权限。', 403);
    if (status === 404) throw new UserError('R2 找不到指定的桶。', 404);
    throw new UserError('无法完成 R2 请求。请检查网络和账号配置后重试。', 502);
  } finally {
    client.destroy();
  }
}

export async function readR2Object(alias, options = {}) {
  const profile = db.prepare('SELECT * FROM profiles WHERE alias=?').get(alias);
  if (!profile) throw new UserError('账号不存在。', 404);
  const bucket = options.bucket || profile.bucket;
  if (!bucket || typeof bucket !== 'string' || !bucketPattern.test(bucket))
    throw new UserError('桶名称无效。');
  const key = validateObjectKey(options.key);
  const location = profile.jurisdiction ? '.' + profile.jurisdiction : '';
  const client = new S3Client({
    region: 'auto', forcePathStyle: true,
    endpoint: `https://${profile.accountId}${location}.r2.cloudflarestorage.com`,
    credentials: unseal(alias, profile.credentials),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  });
  const params = { Bucket: bucket, Key: key };
  if (typeof options.range === 'string' && options.range.trim()) params.Range = options.range.trim();
  if (typeof options.ifNoneMatch === 'string' && options.ifNoneMatch.trim()) params.IfNoneMatch = options.ifNoneMatch.trim();
  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(), 30000);
  try {
    const command = options.headOnly ? new HeadObjectCommand(params) : new GetObjectCommand(params);
    const result = await client.send(command, { abortSignal: controller.signal });
    clearTimeout(headerTimer);
    const body = options.headOnly ? null : result.Body;
    if (body && typeof body.on === 'function') {
      const cleanup = () => client.destroy();
      body.once('end', cleanup);
      body.once('close', cleanup);
      body.once('error', cleanup);
    } else {
      client.destroy();
    }
    return {
      status: result.$metadata?.httpStatusCode || (result.ContentRange ? 206 : 200),
      body,
      contentType: result.ContentType || 'application/octet-stream',
      contentLength: result.ContentLength,
      contentRange: result.ContentRange || null,
      etag: result.ETag || null,
      lastModified: result.LastModified ? result.LastModified.toUTCString() : null,
      acceptRanges: result.AcceptRanges || 'bytes',
    };
  } catch (error) {
    clearTimeout(headerTimer);
    client.destroy();
    if (error instanceof UserError) throw error;
    const status = error.$metadata?.httpStatusCode;
    if (status === 304) return { status: 304, body: null, etag: options.ifNoneMatch || null };
    if (status === 404) throw new UserError('R2 中未找到该对象。', 404);
    if (status === 416) throw new UserError('请求的 Range 超出对象范围。', 416);
    if (status === 401 || status === 403) throw new UserError('R2 拒绝访问该对象。', 403);
    throw new UserError('暂时无法从 R2 读取对象，请重试。', 502);
  }
}

export async function ensureDefaultBucket(alias, options = {}) {
  const bucketName = options.bucket || DEFAULT_BUCKET;
  if (typeof bucketName !== 'string' || !bucketPattern.test(bucketName))
    throw new UserError('桶名称无效。');
  const profile = db.prepare('SELECT * FROM profiles WHERE alias=?').get(alias);
  if (!profile) throw new UserError('账号不存在。', 404);

  const location = profile.jurisdiction ? '.' + profile.jurisdiction : '';
  const client = new S3Client({
    region: 'auto', forcePathStyle: true,
    endpoint: `https://${profile.accountId}${location}.r2.cloudflarestorage.com`,
    credentials: unseal(alias, profile.credentials),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  });
  let created = false;
  let existed = false;
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucketName }), { abortSignal: AbortSignal.timeout(10000) });
    created = true;
  } catch (error) {
    const code = error.name || error.Code || '';
    const status = error.$metadata?.httpStatusCode;
    if (status === 409 || code === 'BucketAlreadyOwnedByYou' || code === 'BucketAlreadyExists') {
      existed = true;
    } else if (status === 401 || status === 403) {
      return { alias, accountId: profile.accountId, bucket: bucketName, ok: false, created: false, existed: false, error: '当前 S3 凭据无创建桶权限（403）' };
    } else {
      return { alias, accountId: profile.accountId, bucket: bucketName, ok: false, created: false, existed: false, error: error.message || '创建默认桶失败' };
    }
  } finally {
    client.destroy();
  }

  const shouldSetDefault = options.setAsDefault === true || (!profile.bucket && options.setAsDefault !== false);
  if (shouldSetDefault && profile.bucket !== bucketName) {
    db.prepare('UPDATE profiles SET bucket=? WHERE alias=?').run(bucketName, alias);
  }
  return {
    alias,
    accountId: profile.accountId,
    bucket: bucketName,
    ok: true,
    created,
    existed,
    defaultBucketUpdated: shouldSetDefault && profile.bucket !== bucketName,
  };
}

export async function ensureAllDefaultBuckets(options = {}) {
  const bucketName = options.bucket || DEFAULT_BUCKET;
  const profiles = db.prepare('SELECT alias, accountId, bucket FROM profiles ORDER BY alias').all();
  const results = [];
  for (const profile of profiles) {
    const res = await ensureDefaultBucket(profile.alias, {
      bucket: bucketName,
      setAsDefault: options.setAsDefault === true ? true : (!profile.bucket),
    });
    results.push(res);
  }
  return { bucket: bucketName, results };
}
