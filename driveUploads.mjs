// A drive upload is private until R2 has committed and verified the object.
// Only control messages pass through the gateway. Parts use short-lived PUTs.
import { randomBytes } from 'node:crypto';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, HeadObjectCommand, ListPartsCommand, PutObjectCommand, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  adjustLocalCapacityByAlias,
  adjustLocalCapacityByAliasRaw,
  attachMultipartGrant,
  db,
  UserError,
  validateObjectKey,
  withUploadClient,
  WRITE_LIMIT_BYTES,
} from './core.mjs';
import { admitToPool, normalizePool, normalizeContentType, registerVirtualObject } from './scheduler.mjs';

const MiB = 1024 * 1024;
const PART_BYTES = 5 * MiB;
const DIRECT_PART_BYTES = 20 * MiB;
const MAX_BATCH_SIGN = 256;
const SIGN_EXPIRES_SEC = 3600;
const TTL = 6 * 86400_000;
function choosePartBytes(sizeBytes, route) {
  let part = route === 'direct'
    ? DIRECT_PART_BYTES
    : sizeBytes > 512 * MiB ? 16 * MiB : sizeBytes >= 64 * MiB ? 8 * MiB : PART_BYTES;
  if (sizeBytes > 0 && Math.ceil(sizeBytes / part) > 10000) {
    part = Math.ceil(sizeBytes / (10000 * MiB)) * MiB;
  }
  return part;
}
const missing = e => e?.name === 'NoSuchUpload' || e?.$metadata?.httpStatusCode === 404;
const send = (client, command) => client.send(command, { abortSignal: AbortSignal.timeout(25_000) });
const object = row => ({ Bucket: row.bucket, Key: row.objectKey });
const multipart = row => ({ ...object(row), UploadId: row.uploadId });
const count = row => Math.ceil(row.sizeBytes / row.partBytes);
const sizeOf = (row, n) => Math.min(row.partBytes, row.sizeBytes - (n - 1) * row.partBytes);
const version = row => row ? JSON.stringify([row.alias, row.bucket, row.objectKey, row.updatedAt]) : '';
const current = row => db.prepare('SELECT * FROM virtual_objects WHERE pool=? AND logicalKey=?')
  .get(row.pool, row.logicalKey);
const metadata = row => ({ ContentType: row.contentType, Metadata: { 'drive-upload': row.id } });
const capacityGrant = (row, seconds) => ({
  id: 'drive:' + row.id, bucket: row.bucket, objectKey: row.objectKey,
  uploadId: row.uploadId, sizeBytes: row.sizeBytes, ttlMs: (seconds + 30) * 1000,
});

function describe(row, parts = []) {
  return {
    id: row.id, key: row.logicalKey, sizeBytes: row.sizeBytes, partBytes: row.partBytes,
    completed: row.state === 'done', parts: parts.map(p => p.PartNumber), expiresAt: row.expiresAt,
  };
}

async function listParts(client, row) {
  if (!row.sizeBytes) return [];
  const accepted = new Map();
  let marker;
  do {
    const page = await send(client, new ListPartsCommand({
      ...multipart(row), PartNumberMarker: marker, MaxParts: 1000,
    }));
    for (const part of page.Parts || []) {
      const n = part.PartNumber;
      if (Number.isInteger(n) && n >= 1 && n <= count(row) && part.ETag && part.Size === sizeOf(row, n))
        accepted.set(n, { PartNumber: n, ETag: part.ETag });
    }
    if (!page.IsTruncated) break;
    const next = Number(page.NextPartNumberMarker);
    if (!Number.isSafeInteger(next) || next <= Number(marker || 0) || next > 10000)
      throw new UserError('存储节点未返回有效分片游标。', 502);
    marker = String(next);
  } while (true);
  return [...accepted.values()].sort((a, b) => a.PartNumber - b.PartNumber);
}

async function head(client, row) {
  try {
    const result = await send(client, new HeadObjectCommand(object(row)));
    if (result.Metadata?.['drive-upload'] !== row.id || result.ContentLength !== row.sizeBytes)
      throw new UserError('存储节点返回的文件标识或大小不匹配，未发布。', 502);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function assertUnchanged(row) {
  const previous = current(row);
  if (version(previous) !== row.baseVersion)
    throw new UserError('上传期间同名文件已更改，请重新选择文件并确认覆盖。', 409);
  return previous;
}

// No network awaits inside this transaction. A retry after a lost response
// either observes "done" or recovers the already committed object via HEAD.
function publish(row) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = assertUnchanged(row);
    registerVirtualObject({
      pool: row.pool, logicalKey: row.logicalKey, alias: row.alias, bucket: row.bucket,
      objectKey: row.objectKey, sizeBytes: row.sizeBytes, contentType: row.contentType,
      metadata: previous?.metadata ? JSON.parse(previous.metadata) : null,
    });
    if (previous && /^\.drive-objects\/[0-9a-f]{32}$/.test(previous.objectKey)) {
      db.prepare('INSERT OR IGNORE INTO drive_retired(pool,alias,bucket,objectKey) VALUES(?,?,?,?)')
        .run(previous.pool, previous.alias, previous.bucket, previous.objectKey);
    }
    if (row.sizeBytes > 0) {
      adjustLocalCapacityByAliasRaw(row.alias, row.sizeBytes, 'drive-publish');
    }
    db.prepare('DELETE FROM write_capacity_grants WHERE id=?').run('drive:' + row.id);
    db.prepare("UPDATE drive_uploads SET state='done' WHERE id=?").run(row.id);
    db.exec('COMMIT');
    return describe({ ...row, state: 'done' });
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function finish(client, row) {
  assertUnchanged(row);
  if (row.state === 'committing' && await head(client, row)) return publish(row);
  let parts;
  try {
    parts = await listParts(client, row);
  } catch (error) {
    if (!missing(error)) throw error;
    if (await head(client, row)) return publish(row);
    throw new UserError('分片已过期，请重新上传。', 410);
  }
  if (parts.length !== count(row))
    throw new UserError('文件分片不完整，请重新选择原文件续传。', 422);
  db.prepare("UPDATE drive_uploads SET state='committing' WHERE id=?").run(row.id);
  if (row.sizeBytes === 0) {
    await send(client, new PutObjectCommand({ ...object(row), ...metadata(row), Body: Buffer.alloc(0) }));
  } else {
    await send(client, new CompleteMultipartUploadCommand({
      ...multipart(row), MultipartUpload: { Parts: parts },
    }));
  }
  if (!await head(client, row)) throw new UserError('文件尚未在存储节点确认，正在重试。', 502);
  return publish(row);
}

async function begin(body, scope) {
  const logicalKey = validateObjectKey(body.key);
  const sizeBytes = body.sizeBytes;
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > WRITE_LIMIT_BYTES)
    throw new UserError('文件大小无效或超过单节点容量。');
  if (typeof body.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(body.fingerprint))
    throw new UserError('文件标识无效。');
  const contentType = normalizeContentType(body.contentType) || 'application/octet-stream';
  const route = body.route === 'direct' ? 'direct' : 'relay';
  const row = {
    ...scope, logicalKey, sizeBytes, contentType, fingerprint: body.fingerprint, partBytes: choosePartBytes(sizeBytes, route),
    objectKey: '.drive-objects/' + randomBytes(16).toString('hex'),
    state: 'open', uploadId: '', expiresAt: Date.now() + TTL,
  };
  row.baseVersion = version(current(row));
  await admitToPool({ pool: row.pool, logicalKey, sizeBytes }, async selection => {
    row.alias = selection.alias;
    row.bucket = selection.bucket;
    if (!sizeBytes) return;
    const grant = capacityGrant(row, 600);
    const result = await withUploadClient(row, { sizeBytes, selection, grant }, client =>
      send(client, new CreateMultipartUploadCommand({ ...object(row), ...metadata(row) })));
    if (!result.UploadId) throw new UserError('存储节点未创建分片会话。', 502);
    row.uploadId = result.UploadId;
    attachMultipartGrant(grant.id, row.uploadId);
  });
  db.prepare(`INSERT INTO drive_uploads
    (id,owner,pool,logicalKey,sizeBytes,contentType,fingerprint,partBytes,objectKey,state,
     uploadId,expiresAt,baseVersion,alias,bucket)
    VALUES ($id,$owner,$pool,$logicalKey,$sizeBytes,$contentType,$fingerprint,$partBytes,$objectKey,
            $state,$uploadId,$expiresAt,$baseVersion,$alias,$bucket)`).run(row);
  return describe(row);
}

async function processAction(action, body, scope) {
  const row = db.prepare('SELECT * FROM drive_uploads WHERE id=?').get(scope.id);
  if (!row && action === 'init') return begin(body, scope);
  if (!row || row.owner !== scope.owner || row.pool !== scope.pool)
    throw new UserError('上传会话不存在。', 410);
  if (row.expiresAt <= Date.now()) throw new UserError('上传会话已过期。', 410);
  if (action === 'init' && (row.logicalKey !== body.key || row.sizeBytes !== body.sizeBytes ||
      row.fingerprint !== body.fingerprint))
    throw new UserError('上传文件与已有分片不匹配。', 409);
  if (row.state === 'done') {
    if (current(row)?.objectKey !== row.objectKey) throw new UserError('文件已被替换或删除。', 410);
    return describe(row);
  }
  assertUnchanged(row);
  if (action === 'sign') {
    if (Array.isArray(body.parts)) {
      const totalParts = count(row);
      const unique = [...new Set(body.parts)]
        .filter(n => Number.isInteger(n) && n >= 1 && n <= totalParts)
        .slice(0, MAX_BATCH_SIGN);
      if (!unique.length) throw new UserError('分片序号无效。');
      const tickets = {};
      const sizeBytes = unique.reduce((total, n) => total + sizeOf(row, n), 0);
      await withUploadClient(row, { sizeBytes, grant: capacityGrant(row, SIGN_EXPIRES_SEC) }, async client => {
        await Promise.all(unique.map(async n => {
          const bytes = sizeOf(row, n);
          const url = await getSignedUrl(client, new UploadPartCommand({
            ...multipart(row), PartNumber: n, ContentLength: bytes,
          }), { expiresIn: SIGN_EXPIRES_SEC });
          tickets[String(n)] = { url, bytes };
        }));
      });
      return { tickets, expiresIn: SIGN_EXPIRES_SEC };
    }
    const n = body.part;
    if (!Number.isInteger(n) || n < 1 || n > count(row)) throw new UserError('分片序号无效。');
    const bytes = sizeOf(row, n);
    const url = await withUploadClient(row, { sizeBytes: bytes, grant: capacityGrant(row, 900) }, client => getSignedUrl(client, new UploadPartCommand({
      ...multipart(row), PartNumber: n, ContentLength: bytes,
    }), { expiresIn: 900 }));
    return { url, bytes };
  }
  const write = action === 'complete' && !row.sizeBytes ? { sizeBytes: 0 } : false;
  return withUploadClient(row, write, async client => {
    if (action === 'complete') return finish(client, row);
    if (row.state === 'committing' && await head(client, row)) return publish(row);
    try {
      return describe(row, await listParts(client, row));
    } catch (error) {
      if (missing(error)) throw new UserError('分片已过期。', 410);
      throw error;
    }
  });
}

// Bound housekeeping to a few rows per upload. Never remove a legacy object,
// a live route, or another application's object based on its name alone.
async function sweep(active) {
  db.prepare("DELETE FROM drive_uploads WHERE state='done' AND expiresAt<=?").run(Date.now());
  for (const row of db.prepare('SELECT * FROM drive_uploads WHERE expiresAt<=? LIMIT 4').all(Date.now())) {
    if (active.has(row.id)) continue;
    if (row.uploadId) {
      try {
        await withUploadClient(row, false, client =>
          send(client, new AbortMultipartUploadCommand(multipart(row))));
      } catch (error) {
        if (!missing(error)) continue;
      }
    }
    if (row.state === 'committing') {
      db.prepare('INSERT OR IGNORE INTO drive_retired(pool,alias,bucket,objectKey) VALUES(?,?,?,?)')
        .run(row.pool, row.alias, row.bucket, row.objectKey);
    }
    db.prepare("DELETE FROM drive_uploads WHERE id=? AND state!='done'").run(row.id);
  }
  for (const row of db.prepare('SELECT * FROM drive_retired LIMIT 4').all()) {
    if (db.prepare('SELECT 1 FROM virtual_objects WHERE alias=? AND bucket=? AND objectKey=?')
        .get(row.alias, row.bucket, row.objectKey)) continue;
    try {
      await withUploadClient(row, false, async client => {
        const info = await send(client, new HeadObjectCommand(object(row)));
        if (/^[a-f0-9]{32}$/.test(info.Metadata?.['drive-upload'] || '')) {
          await send(client, new DeleteObjectCommand(object(row)));
          if (Number.isSafeInteger(info.ContentLength) && info.ContentLength > 0) {
            adjustLocalCapacityByAlias(row.alias, -info.ContentLength, 'drive-retired-delete');
          }
        }
      });
    } catch (error) {
      if (!missing(error)) continue;
    }
    db.prepare('DELETE FROM drive_retired WHERE objectKey=?').run(row.objectKey);
  }
}

export function installDriveUploads(app, requireApiKey) {
  db.exec(`CREATE TABLE IF NOT EXISTS drive_uploads (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, pool TEXT NOT NULL, logicalKey TEXT NOT NULL,
      sizeBytes INTEGER NOT NULL, contentType TEXT NOT NULL, fingerprint TEXT NOT NULL,
      partBytes INTEGER NOT NULL, objectKey TEXT NOT NULL, state TEXT NOT NULL,
      uploadId TEXT NOT NULL, expiresAt INTEGER NOT NULL, baseVersion TEXT NOT NULL,
      alias TEXT NOT NULL, bucket TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drive_expires ON drive_uploads(expiresAt);
    CREATE TABLE IF NOT EXISTS drive_retired (
      pool TEXT NOT NULL, alias TEXT NOT NULL, bucket TEXT NOT NULL, objectKey TEXT PRIMARY KEY
    );`);
  const active = new Map();
  let cleaning;
  app.post('/v1/pools/:pool/drive-uploads/:action', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const pool = normalizePool(request.params.pool);
    const apiKey = requireApiKey(request, { pool, permission: 'write' });
    const { action } = request.params;
    const body = request.body || {};
    const id = body.id;
    if (!['init', 'sign', 'complete'].includes(action) ||
        typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
        typeof body.actor !== 'string' || !/^[a-f0-9]{64}$/.test(body.actor))
      throw new UserError('无效的上传请求。');
    const scope = { id, pool, owner: apiKey.id + ':' + body.actor };
    // Serialize only the short control operations of the same upload.
    const chain = (active.get(id) || Promise.resolve()).catch(() => {}).then(() =>
      processAction(action, body, scope));
    active.set(id, chain);
    const startedAt = Date.now();
    try {
      const response = await chain;
      const ms = Date.now() - startedAt;
      if (ms >= 1500) {
        console.warn('[drive-uploads] slow', JSON.stringify({ action, id: id.slice(0, 8), key: body.key, ms }));
      }
      if (action !== 'sign' && !cleaning) {
        cleaning = sweep(active).catch(() => app.log.warn('上传清理稍后重试'))
          .finally(() => { cleaning = null; });
      }
      return response;
    } catch (error) {
      const ms = Date.now() - startedAt;
      console.warn('[drive-uploads] error', JSON.stringify({
        action, id: id.slice(0, 8), key: body.key, ms,
        status: error.status || error.$metadata?.httpStatusCode,
        name: error.name, message: error.message,
      }));
      if (error instanceof UserError) throw error;
      app.log.warn({ name: error.name, status: error.$metadata?.httpStatusCode }, '存储分片请求失败');
      throw new UserError('存储节点暂时不可用，已保留上传进度。', 502);
    } finally {
      if (active.get(id) === chain) active.delete(id);
    }
  });
  app.addHook('onClose', async () => { await cleaning; });
}
