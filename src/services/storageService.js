import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AwsClient } from "aws4fetch";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { logger } from "../utils/logger.js";
import {
  assertAllowedImageExtension,
  assertSellerOwnsMediaKey,
  assertSellerOwnsStorageKey,
  fileNameFromStorageKey,
  getMaxImageBytes,
  getMaxUploadBytes,
  normalizeMimeType,
  sellerMediaPrefix,
  validateAssetFile,
  validateImageFile,
} from "./filePolicy.js";

/**
 * Private R2/S3-compatible storage with a local-disk fallback for development
 * only (outside public/). Raw storage keys and bucket URLs are never returned
 * on public API responses.
 *
 * Production (NODE_ENV=production or any Vercel deployment) never writes to
 * local disk: Vercel's filesystem is per-instance and wiped between
 * invocations, so assets would silently disappear. Without R2/S3 configured,
 * storage calls fail with 503 instead.
 */

const STORAGE_UNAVAILABLE = "Private file storage is not configured";

/** True where local disk must not be used as permanent asset storage. */
export function isEphemeralRuntime() {
  return Boolean(process.env.VERCEL) || env.NODE_ENV === "production";
}

function assertLocalStorageAllowed() {
  if (isEphemeralRuntime()) {
    logger.error(
      "Private storage requested without R2/S3 configuration in a production runtime",
    );
    throw new ApiError(503, STORAGE_UNAVAILABLE);
  }
}

function getStorageConfig(overrides = {}) {
  const defaultLocalDir = env.LOCAL_UPLOAD_DIR;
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
  return Boolean(
    cfg.provider === "s3" &&
    cfg.bucket &&
    cfg.accessKeyId &&
    cfg.secretAccessKey,
  );
}

/** Strip directories and unsafe characters from an uploaded filename. */
export function sanitizeFileName(name) {
  const base = path
    .basename(String(name || "asset.bin"))
    .replace(/[^a-zA-Z0-9._-]+/g, "-");
  const trimmed = base.replace(/^-+|-+$/g, "");
  return trimmed ? trimmed.slice(0, 120) : "asset.bin";
}

export function isSafeStorageKey(storageKey) {
  if (typeof storageKey !== "string" || !storageKey.trim()) return false;
  if (storageKey.includes("\0") || storageKey.includes("\\")) return false;
  if (storageKey.startsWith("/") || storageKey.includes("..")) return false;
  return true;
}

export function buildPrivateStorageKey({ sellerId, fileName }) {
  const safeName = sanitizeFileName(fileName);
  const safeSeller = String(sellerId || "unknown").replace(
    /[^a-zA-Z0-9_-]/g,
    "",
  );
  return `private/sellers/${safeSeller}/${crypto.randomUUID()}-${safeName}`;
}

export function buildS3ObjectUrl(storageKey, overrides = {}) {
  const cfg = getStorageConfig(overrides);
  if (!isSafeStorageKey(storageKey))
    throw ApiError.badRequest("Invalid storage key");
  const encodedKey = storageKey.split("/").map(encodeURIComponent).join("/");

  if (cfg.endpoint) {
    const base = cfg.endpoint.replace(/\/+$/, "");
    if (cfg.forcePathStyle) {
      return `${base}/${encodeURIComponent(cfg.bucket)}/${encodedKey}`;
    }
    const u = new URL(base);
    u.hostname = `${cfg.bucket}.${u.hostname}`;
    return `${u.origin}/${encodedKey}`;
  }
  const region = cfg.region && cfg.region !== "auto" ? cfg.region : "us-east-1";
  return `https://${encodeURIComponent(cfg.bucket)}.s3.${region}.amazonaws.com/${encodedKey}`;
}

function createAwsClient(overrides = {}) {
  const cfg = getStorageConfig(overrides);
  return new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    service: "s3",
    region: cfg.region || "auto",
    retries: 1,
  });
}

/** Run an R2/S3 request; network failures become a generic 502 (no provider details leak). */
async function storageFetch(client, url, init, action) {
  try {
    return await client.fetch(url, init);
  } catch (err) {
    logger.error(
      { err: { name: err?.name, message: err?.message }, action },
      "Private storage request failed",
    );
    throw new ApiError(502, "Private file storage is temporarily unavailable");
  }
}

function resolveLocalPath(storageKey, localDir) {
  if (!isSafeStorageKey(storageKey))
    throw ApiError.badRequest("Invalid storage key");
  const root = path.resolve(localDir);
  const target = path.resolve(root, storageKey);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw ApiError.badRequest("Invalid storage path");
  }
  return target;
}

/** Upload a private file buffer to R2/S3 (if configured) or private local disk. */
export async function uploadPrivateFile(
  { buffer, fileName, mimeType = "application/octet-stream", sellerId },
  options = {},
) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw ApiError.badRequest("Uploaded file must not be empty");
  }
  const cfg = getStorageConfig(options);
  const safeName = sanitizeFileName(fileName);
  ({ mimeType } = validateAssetFile({
    fileName: safeName,
    mimeType,
    sizeBytes: buffer.length,
    maxBytes: options.maxBytes ?? getMaxUploadBytes(),
  }));
  const storageKey = buildPrivateStorageKey({ sellerId, fileName: safeName });

  if (isS3Configured(cfg)) {
    const client = options.awsClient ?? createAwsClient(cfg);
    const url = buildS3ObjectUrl(storageKey, cfg);
    const res = await storageFetch(
      client,
      url,
      {
        method: "PUT",
        headers: {
          "Content-Type": mimeType,
          "Content-Length": String(buffer.length),
        },
        body: buffer,
      },
      "upload",
    );
    if (!res.ok) {
      logger.error({ status: res.status }, "Private storage upload rejected");
      throw new ApiError(502, "Private file storage upload failed");
    }
    return {
      fileName: safeName,
      storageKey,
      sizeBytes: buffer.length,
      mimeType,
      provider: "s3",
    };
  }

  assertLocalStorageAllowed();
  const target = resolveLocalPath(storageKey, cfg.localDir);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, buffer);

  return {
    fileName: safeName,
    storageKey,
    sizeBytes: buffer.length,
    mimeType,
    provider: "local",
  };
}

/**
 * Create an R2/S3 presigned PUT URL for a direct-to-bucket private upload.
 * The server chooses the key inside the caller's own namespace, validates the
 * declared type/MIME/size, and signs the Content-Type the client must send.
 * Size cannot be enforced by the signature, so confirmSellerUpload() re-checks
 * the stored object before it can be attached to a product.
 */
export async function createPresignedUpload(
  {
    sellerId,
    fileName,
    mimeType = "application/octet-stream",
    sizeBytes,
    expiresInSeconds = env.STORAGE_PRESIGN_TTL_SECONDS,
  },
  options = {},
) {
  const cfg = getStorageConfig(options);
  if (!isS3Configured(cfg)) {
    throw new ApiError(
      503,
      `${STORAGE_UNAVAILABLE}; use multipart POST /api/v1/seller/uploads in local development`,
    );
  }

  const safeName = sanitizeFileName(fileName);
  const maxBytes = options.maxBytes ?? getMaxUploadBytes();
  const { mimeType: contentType } = validateAssetFile({
    fileName: safeName,
    mimeType,
    sizeBytes,
    maxBytes,
  });
  const storageKey = buildPrivateStorageKey({ sellerId, fileName: safeName });
  const baseUrl = buildS3ObjectUrl(storageKey, cfg);
  const url = `${baseUrl}?X-Amz-Expires=${expiresInSeconds}`;

  const client = options.awsClient ?? createAwsClient(cfg);
  const signed = await client.sign(url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    aws: { signQuery: true },
  });

  return {
    fileName: safeName,
    storageKey,
    sizeBytes,
    mimeType: contentType,
    uploadUrl: signed.url,
    method: "PUT",
    headers: { "Content-Type": contentType },
    maxSizeBytes: maxBytes,
    expiresIn: expiresInSeconds,
  };
}

/**
 * Size and Content-Type of a stored private object, or null when it does not exist.
 * @returns {Promise<{ sizeBytes: number, mimeType: string } | null>}
 */
export async function headPrivateObject(storageKey, options = {}) {
  if (!isSafeStorageKey(storageKey))
    throw ApiError.badRequest("Invalid storage key");
  const cfg = getStorageConfig(options);

  if (isS3Configured(cfg)) {
    const client = options.awsClient ?? createAwsClient(cfg);
    const res = await storageFetch(
      client,
      buildS3ObjectUrl(storageKey, cfg),
      { method: "HEAD" },
      "head",
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      logger.error(
        { status: res.status },
        "Private storage metadata lookup rejected",
      );
      throw new ApiError(
        502,
        "Private file storage is temporarily unavailable",
      );
    }
    return {
      sizeBytes: Number(res.headers.get("content-length") ?? 0),
      mimeType: normalizeMimeType(res.headers.get("content-type")),
    };
  }

  assertLocalStorageAllowed();
  try {
    const stat = await fsp.stat(resolveLocalPath(storageKey, cfg.localDir));
    return stat.isFile()
      ? { sizeBytes: stat.size, mimeType: "application/octet-stream" }
      : null;
  } catch {
    return null;
  }
}

/**
 * Confirm a presigned upload finished: the key must be in the seller's own
 * namespace and the stored object must exist, be non-empty, within the size
 * limit and of an allowed type. Oversized or disallowed objects are deleted.
 * @returns {Promise<{ fileName: string, storageKey: string, sizeBytes: number, mimeType: string }>}
 */
export async function confirmSellerUpload(
  { storageKey, sellerId },
  options = {},
) {
  assertSellerOwnsStorageKey(storageKey, sellerId);
  const fileName = fileNameFromStorageKey(storageKey);
  const object = await headPrivateObject(storageKey, options);
  if (!object)
    throw ApiError.notFound(
      "Upload not found: PUT the file to the presigned uploadUrl first",
    );

  try {
    const { mimeType } = validateAssetFile({
      fileName,
      mimeType: object.mimeType,
      sizeBytes: object.sizeBytes,
      maxBytes: options.maxBytes ?? getMaxUploadBytes(),
    });
    return { fileName, storageKey, sizeBytes: object.sizeBytes, mimeType };
  } catch (err) {
    await deletePrivateFile(storageKey, options).catch(() => false);
    throw err;
  }
}

/**
 * Validate the `files` a seller attaches to a product before they are stored.
 * Files already on the product (same storageKey) are kept as-is. Every new key
 * must be in the owner's namespace and pass the file policy; with R2/S3 the
 * object must exist and its real size/Content-Type replace client-sent values.
 * Local development skips the existence check so fixtures keep working.
 */
export async function verifyProductFiles(
  files,
  { sellerId, existingFiles = [] } = {},
  options = {},
) {
  if (!Array.isArray(files)) return files;
  const existingByKey = new Map(existingFiles.map((f) => [f.storageKey, f]));
  const s3 = isS3Configured(getStorageConfig(options));

  return Promise.all(
    files.map(async (file) => {
      const existing = existingByKey.get(file.storageKey);
      if (existing) {
        return {
          ...file,
          sizeBytes: existing.sizeBytes,
          mimeType: existing.mimeType || file.mimeType,
        };
      }
      assertSellerOwnsStorageKey(file.storageKey, sellerId);
      const { mimeType } = validateAssetFile({
        fileName: file.fileName,
        mimeType: file.mimeType,
      });
      validateAssetFile({
        fileName: fileNameFromStorageKey(file.storageKey),
        mimeType,
      });
      if (!s3) return { ...file, mimeType };

      const object = await headPrivateObject(file.storageKey, options);
      if (!object)
        throw ApiError.badRequest(
          `Uploaded file "${file.fileName}" was not found in storage`,
        );
      validateAssetFile({
        fileName: file.fileName,
        mimeType: object.mimeType,
        sizeBytes: object.sizeBytes,
      });
      return {
        ...file,
        sizeBytes: object.sizeBytes,
        mimeType:
          object.mimeType === "application/octet-stream"
            ? mimeType
            : object.mimeType,
      };
    }),
  );
}

/* ------------------------------------------------- product images (public media) */

/**
 * Thumbnails and preview images are shown to everyone, so they live in a
 * separate public media bucket (S3_MEDIA_BUCKET, served from
 * S3_MEDIA_PUBLIC_URL) — never in the private bucket that holds purchasable
 * files. Same S3_* credentials; keys are `media/sellers/<sellerId>/<uuid>-name`.
 */
function getMediaOptions(options = {}) {
  return {
    ...options,
    bucket: options.mediaBucket ?? env.S3_MEDIA_BUCKET,
    publicUrl: String(
      options.mediaPublicUrl ?? env.S3_MEDIA_PUBLIC_URL,
    ).replace(/\/+$/, ""),
  };
}

export function isMediaConfigured(options = {}) {
  const media = getMediaOptions(options);
  return Boolean(media.publicUrl) && isS3Configured(media);
}

/** Public URL of a media key (`<S3_MEDIA_PUBLIC_URL>/<key>`). */
export function mediaPublicUrl(storageKey, options = {}) {
  if (!isSafeStorageKey(storageKey))
    throw ApiError.badRequest("Invalid storage key");
  const { publicUrl } = getMediaOptions(options);
  return `${publicUrl}/${storageKey.split("/").map(encodeURIComponent).join("/")}`;
}

/** Media key for a URL served from S3_MEDIA_PUBLIC_URL, or null for any other URL. */
export function mediaKeyFromUrl(url, options = {}) {
  const { publicUrl } = getMediaOptions(options);
  if (!publicUrl || typeof url !== "string" || !url.startsWith(`${publicUrl}/`))
    return null;
  try {
    return url
      .slice(publicUrl.length + 1)
      .split("?")[0]
      .split("/")
      .map(decodeURIComponent)
      .join("/");
  } catch {
    return "";
  }
}

/** Presigned PUT for a thumbnail / preview image in the seller's own media namespace. */
export async function createPresignedImageUpload(
  {
    sellerId,
    fileName,
    mimeType,
    sizeBytes,
    purpose = "thumbnail",
    expiresInSeconds = env.STORAGE_PRESIGN_TTL_SECONDS,
  },
  options = {},
) {
  const media = getMediaOptions(options);
  if (!isMediaConfigured(options)) {
    throw new ApiError(
      503,
      "Product image storage is not configured; use an external https image URL instead",
    );
  }
  const safeName = sanitizeFileName(fileName);
  const maxBytes = options.maxBytes ?? getMaxImageBytes();
  const { mimeType: contentType } = validateImageFile({
    fileName: safeName,
    mimeType,
    sizeBytes,
    maxBytes,
  });
  const storageKey = `${sellerMediaPrefix(sellerId)}${crypto.randomUUID()}-${safeName}`;
  const url = `${buildS3ObjectUrl(storageKey, media)}?X-Amz-Expires=${expiresInSeconds}`;
  const client = options.awsClient ?? createAwsClient(media);
  const signed = await client.sign(url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    aws: { signQuery: true },
  });
  return {
    purpose,
    fileName: safeName,
    storageKey,
    sizeBytes,
    mimeType: contentType,
    uploadUrl: signed.url,
    method: "PUT",
    headers: { "Content-Type": contentType },
    maxSizeBytes: maxBytes,
    expiresIn: expiresInSeconds,
    publicUrl: mediaPublicUrl(storageKey, media),
  };
}

/** Confirm an uploaded image: own namespace, exists, real image type, within limit (else deleted). */
export async function confirmSellerImageUpload(
  { storageKey, sellerId },
  options = {},
) {
  assertSellerOwnsMediaKey(storageKey, sellerId);
  if (!isMediaConfigured(options))
    throw new ApiError(503, "Product image storage is not configured");
  const media = getMediaOptions(options);
  const object = await headPrivateObject(storageKey, media);
  if (!object)
    throw ApiError.notFound(
      "Upload not found: PUT the image to the presigned uploadUrl first",
    );
  const fileName = fileNameFromStorageKey(storageKey);
  try {
    const { mimeType } = validateImageFile({
      fileName,
      mimeType: object.mimeType,
      sizeBytes: object.sizeBytes,
      maxBytes: options.maxBytes ?? getMaxImageBytes(),
    });
    return {
      kind: "image",
      fileName,
      storageKey,
      sizeBytes: object.sizeBytes,
      mimeType,
      url: mediaPublicUrl(storageKey, media),
    };
  } catch (err) {
    await deletePrivateFile(storageKey, media).catch(() => false);
    throw err;
  }
}

/**
 * Check product image URLs before saving. External http(s) URLs keep working
 * (existing contract). URLs on our media domain must point into the product
 * owner's namespace and, when new, to an object that exists.
 */
export async function verifyProductImageUrls(
  urls,
  { sellerId, existingUrls = [] } = {},
  options = {},
) {
  const known = new Set(existingUrls.filter(Boolean));
  const media = getMediaOptions(options);
  for (const url of urls) {
    if (!url || known.has(url)) continue;
    const key = mediaKeyFromUrl(url, media);
    if (key === null) continue;
    assertSellerOwnsMediaKey(key, sellerId);
    assertAllowedImageExtension(key);
    if (isMediaConfigured(options) && !(await headPrivateObject(key, media))) {
      throw ApiError.badRequest(
        "Product image was not found in storage; upload and confirm it first",
      );
    }
  }
}

/** Create a short-lived R2/S3 presigned GET URL with attachment disposition. */
export async function createSignedDownloadUrl(
  storageKey,
  { fileName, expiresInSeconds = 120 } = {},
  options = {},
) {
  const cfg = getStorageConfig(options);
  if (!isS3Configured(cfg)) {
    throw new ApiError(503, "S3/R2 storage is not configured");
  }
  const safeName = sanitizeFileName(fileName || path.basename(storageKey));
  const baseUrl = buildS3ObjectUrl(storageKey, cfg);
  const params = new URLSearchParams({
    "X-Amz-Expires": String(expiresInSeconds),
    "response-content-disposition": `attachment; filename="${safeName}"`,
  });
  const client = options.awsClient ?? createAwsClient(cfg);
  const signed = await client.sign(`${baseUrl}?${params.toString()}`, {
    method: "GET",
    aws: { signQuery: true },
  });
  return signed.url;
}

/** Open a private local file stream for authorized downloads. */
export async function openLocalFileStream(storageKey, options = {}) {
  assertLocalStorageAllowed();
  const cfg = getStorageConfig(options);
  const target = resolveLocalPath(storageKey, cfg.localDir);
  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw ApiError.notFound("Asset file not found in storage");
  }
  if (!stat.isFile())
    throw ApiError.notFound("Asset file not found in storage");
  return { stream: fs.createReadStream(target), sizeBytes: stat.size };
}

/** Delete a private file from R2/S3 or local disk (best effort). */
export async function deletePrivateFile(storageKey, options = {}) {
  const cfg = getStorageConfig(options);
  if (!isSafeStorageKey(storageKey)) return false;

  if (isS3Configured(cfg)) {
    const client = options.awsClient ?? createAwsClient(cfg);
    const res = await storageFetch(
      client,
      buildS3ObjectUrl(storageKey, cfg),
      { method: "DELETE" },
      "delete",
    );
    return res.ok;
  }

  if (isEphemeralRuntime()) return false;
  const target = resolveLocalPath(storageKey, cfg.localDir);
  try {
    await fsp.unlink(target);
    return true;
  } catch {
    return false;
  }
}
