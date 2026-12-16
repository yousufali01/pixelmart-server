import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { AwsClient } from 'aws4fetch';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Private R2/S3-compatible storage with safe local-disk fallback (outside public/).
 * Raw storage keys and bucket URLs are never returned on public API responses.
 */

function getStorageConfig(overrides = {}) {
  const defaultLocalDir =
    process.env.VERCEL && env.LOCAL_UPLOAD_DIR === 'uploads' ? '/tmp/uploads' : env.LOCAL_UPLOAD_DIR;
  return {
    provider: overrides.provider ?? env.STORAGE_PROVIDER,
    endpoint: overrides.endpoint ?? env.S3_ENDPOINT,
    region: overrides.region ?? env.S3_REGION,
    bucket: overrides.bucket ?? env.S3_BUCKET,
    accessKeyId: overrides.accessKeyId ?? env.S3_ACCESS_KEY_ID,
    secretAccessKey: overrides.secretAccessKey ?? env.S3_SECRET_ACCESS_KEY,
    forcePathStyle: overrides.forcePathStyle ?? env.S3_FORCE_PATH_STYLE,
    localDir: overrides.localDir ?? defaultLocalDir,
  };
}

export function isS3Configured(overrides = {}) {
  const cfg = getStorageConfig(overrides);
  return Boolean(cfg.provider === 's3' && cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey);
}

/** Strip directories and unsafe characters from an uploaded filename. */
export function sanitizeFileName(name) {
  const base = path.basename(String(name || 'asset.bin')).replace(/[^a-zA-Z0-9._-]+/g, '-');
  const trimmed = base.replace(/^-+|-+$/g, '');
  return trimmed ? trimmed.slice(0, 120) : 'asset.bin';
}

export function isSafeStorageKey(storageKey) {
  if (typeof storageKey !== 'string' || !storageKey.trim()) return false;
  if (storageKey.includes('\0') || storageKey.includes('\\')) return false;
  if (storageKey.startsWith('/') || storageKey.includes('..')) return false;
  return true;
}

export function buildPrivateStorageKey({ sellerId, fileName }) {
  const safeName = sanitizeFileName(fileName);
  const safeSeller = String(sellerId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
  return `private/sellers/${safeSeller}/${crypto.randomUUID()}-${safeName}`;
}

export function buildS3ObjectUrl(storageKey, overrides = {}) {
  const cfg = getStorageConfig(overrides);
  if (!isSafeStorageKey(storageKey)) throw ApiError.badRequest('Invalid storage key');
  const encodedKey = storageKey.split('/').map(encodeURIComponent).join('/');

  if (cfg.endpoint) {
    const base = cfg.endpoint.replace(/\/+$/, '');
    if (cfg.forcePathStyle) {
      return `${base}/${encodeURIComponent(cfg.bucket)}/${encodedKey}`;
    }
    const u = new URL(base);
    u.hostname = `${cfg.bucket}.${u.hostname}`;
    return `${u.origin}/${encodedKey}`;
  }
  const region = cfg.region && cfg.region !== 'auto' ? cfg.region : 'us-east-1';
  return `https://${encodeURIComponent(cfg.bucket)}.s3.${region}.amazonaws.com/${encodedKey}`;
}

function createAwsClient(overrides = {}) {
  const cfg = getStorageConfig(overrides);
  return new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    service: 's3',
    region: cfg.region || 'auto',
    retries: 1,
  });
}

function resolveLocalPath(storageKey, localDir) {
  if (!isSafeStorageKey(storageKey)) throw ApiError.badRequest('Invalid storage key');
  const root = path.resolve(localDir);
  const target = path.resolve(root, storageKey);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw ApiError.badRequest('Invalid storage path');
  }
  return target;
}

/** Upload a private file buffer to R2/S3 (if configured) or private local disk. */
export async function uploadPrivateFile({ buffer, fileName, mimeType = 'application/octet-stream', sellerId }, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw ApiError.badRequest('Uploaded file must not be empty');
  }
  const cfg = getStorageConfig(options);
  const safeName = sanitizeFileName(fileName);
  const storageKey = buildPrivateStorageKey({ sellerId, fileName: safeName });

  if (isS3Configured(cfg)) {
    const client = options.awsClient ?? createAwsClient(cfg);
    const url = buildS3ObjectUrl(storageKey, cfg);
    const res = await client.fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(buffer.length),
      },
      body: buffer,
    });
    if (!res.ok) {
      throw new ApiError(502, `Private object storage upload failed (${res.status})`);
    }
    return {
      fileName: safeName,
      storageKey,
      sizeBytes: buffer.length,
      mimeType,
      provider: 's3',
    };
  }

  const target = resolveLocalPath(storageKey, cfg.localDir);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, buffer);

  return {
    fileName: safeName,
    storageKey,
    sizeBytes: buffer.length,
    mimeType,
    provider: 'local',
  };
}

/** Create an R2/S3 presigned PUT URL for direct-to-bucket private uploads. */
export async function createPresignedUpload(
  { sellerId, fileName, mimeType = 'application/octet-stream', sizeBytes, expiresInSeconds = 300 },
  options = {},
) {
  const cfg = getStorageConfig(options);
  if (!isS3Configured(cfg)) {
    throw new ApiError(503, 'S3/R2 storage is not configured; use multipart POST /api/v1/seller/uploads');
  }

  const safeName = sanitizeFileName(fileName);
  const storageKey = buildPrivateStorageKey({ sellerId, fileName: safeName });
  const baseUrl = buildS3ObjectUrl(storageKey, cfg);
  const url = `${baseUrl}?X-Amz-Expires=${expiresInSeconds}`;

  const client = options.awsClient ?? createAwsClient(cfg);
  const signed = await client.sign(url, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType },
    aws: { signQuery: true },
  });

  return {
    fileName: safeName,
    storageKey,
    sizeBytes,
    mimeType,
    uploadUrl: signed.url,
    method: 'PUT',
    expiresIn: expiresInSeconds,
  };
}

/** Create a short-lived R2/S3 presigned GET URL with attachment disposition. */
export async function createSignedDownloadUrl(storageKey, { fileName, expiresInSeconds = 120 } = {}, options = {}) {
  const cfg = getStorageConfig(options);
  if (!isS3Configured(cfg)) {
    throw new ApiError(503, 'S3/R2 storage is not configured');
  }
  const safeName = sanitizeFileName(fileName || path.basename(storageKey));
  const baseUrl = buildS3ObjectUrl(storageKey, cfg);
  const params = new URLSearchParams({
    'X-Amz-Expires': String(expiresInSeconds),
    'response-content-disposition': `attachment; filename="${safeName}"`,
  });
  const client = options.awsClient ?? createAwsClient(cfg);
  const signed = await client.sign(`${baseUrl}?${params.toString()}`, {
    method: 'GET',
    aws: { signQuery: true },
  });
  return signed.url;
}

/** Open a private local file stream for authorized downloads. */
export async function openLocalFileStream(storageKey, options = {}) {
  const cfg = getStorageConfig(options);
  const target = resolveLocalPath(storageKey, cfg.localDir);
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw ApiError.notFound('Asset file not found in storage');
  }
  if (!stat.isFile()) throw ApiError.notFound('Asset file not found in storage');
  return { stream: fs.createReadStream(target), sizeBytes: stat.size };
}

/** Delete a private file from R2/S3 or local disk (best effort). */
export async function deletePrivateFile(storageKey, options = {}) {
  const cfg = getStorageConfig(options);
  if (!isSafeStorageKey(storageKey)) return false;

  if (isS3Configured(cfg)) {
    const client = options.awsClient ?? createAwsClient(cfg);
    const res = await client.fetch(buildS3ObjectUrl(storageKey, cfg), { method: 'DELETE' });
    return res.ok;
  }

  const target = resolveLocalPath(storageKey, cfg.localDir);
  try {
    await fsp.unlink(target);
    return true;
  } catch {
    return false;
  }
}
