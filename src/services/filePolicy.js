import path from 'node:path';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Digital-asset upload policy: which file types sellers may store, which MIME
 * types each extension may declare, how large a file may be, and which storage
 * namespace a seller owns. Used by every upload path (multipart, presign,
 * confirm) and by product create/update before a storage key is persisted.
 */

const OCTET = 'application/octet-stream';
const ZIP_MIMES = ['application/zip', 'application/x-zip-compressed', 'application/x-zip', 'multipart/x-zip'];

/** Extension → MIME types a client may declare for it (octet-stream is always accepted). */
export const ALLOWED_FILE_TYPES = Object.freeze({
  // Archives (code templates, bundles)
  zip: ZIP_MIMES,
  rar: ['application/vnd.rar', 'application/x-rar-compressed', 'application/x-rar'],
  '7z': ['application/x-7z-compressed'],
  tar: ['application/x-tar'],
  gz: ['application/gzip', 'application/x-gzip'],
  tgz: ['application/gzip', 'application/x-gzip', 'application/x-compressed-tar'],
  // Design sources
  fig: [],
  sketch: [],
  xd: ['application/vnd.adobe.xd'],
  psd: ['image/vnd.adobe.photoshop', 'application/x-photoshop', 'application/photoshop', 'image/x-photoshop'],
  ai: ['application/postscript', 'application/illustrator', 'application/pdf'],
  eps: ['application/postscript', 'application/eps', 'image/x-eps'],
  afdesign: [],
  // Images
  svg: ['image/svg+xml'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  webp: ['image/webp'],
  gif: ['image/gif'],
  // Documents
  pdf: ['application/pdf'],
  // Fonts
  ttf: ['font/ttf', 'application/x-font-ttf', 'application/font-sfnt'],
  otf: ['font/otf', 'application/x-font-otf', 'application/font-sfnt'],
  woff: ['font/woff', 'application/font-woff'],
  woff2: ['font/woff2'],
  // 3D
  blend: ['application/x-blender'],
  fbx: [],
  obj: ['model/obj', 'text/plain'],
  glb: ['model/gltf-binary'],
  gltf: ['model/gltf+json', 'application/json'],
  stl: ['model/stl', 'application/sla', 'application/vnd.ms-pki.stl'],
  c4d: [],
  usdz: ['model/vnd.usdz+zip'],
  // Audio / video
  mp3: ['audio/mpeg'],
  wav: ['audio/wav', 'audio/x-wav', 'audio/wave'],
  mp4: ['video/mp4'],
  mov: ['video/quicktime'],
  // Lottie
  json: ['application/json'],
  lottie: ['application/zip', 'application/json'],
});

/** Max size for direct-to-bucket (presigned) uploads, from STORAGE_MAX_UPLOAD_MB. */
export function getMaxUploadBytes() {
  return env.STORAGE_MAX_UPLOAD_MB * 1024 * 1024;
}

/** Max size for multipart uploads that pass through the API (memory-buffered). */
export const MAX_MULTIPART_FILE_BYTES = 50 * 1024 * 1024;

/** Lowercased extension without the dot (`Kit.ZIP` → `zip`), or '' when absent. */
export function getFileExtension(fileName) {
  return path.extname(String(fileName || '')).replace(/^\./, '').toLowerCase();
}

/** `Application/ZIP; charset=binary` → `application/zip`; empty → octet-stream. */
export function normalizeMimeType(mimeType) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return base || OCTET;
}

/** 400 unless the extension is allowed; returns the extension. */
export function assertAllowedExtension(fileName) {
  const ext = getFileExtension(fileName);
  if (!ext || !Object.hasOwn(ALLOWED_FILE_TYPES, ext)) {
    throw ApiError.badRequest(
      `File type "${ext ? `.${ext}` : 'unknown'}" is not allowed. Allowed: ${Object.keys(ALLOWED_FILE_TYPES)
        .map((e) => `.${e}`)
        .join(', ')}`,
    );
  }
  return ext;
}

/**
 * Validate a digital asset's name, declared MIME type and size.
 * @returns {{ ext: string, mimeType: string }} normalized values
 * @throws {ApiError} 400 bad type/MIME/size, 413 too large
 */
export function validateAssetFile({ fileName, mimeType, sizeBytes, maxBytes = getMaxUploadBytes() }) {
  const ext = assertAllowedExtension(fileName);
  const mime = normalizeMimeType(mimeType);
  if (mime !== OCTET && !ALLOWED_FILE_TYPES[ext].includes(mime)) {
    throw ApiError.badRequest(`MIME type "${mime}" does not match a .${ext} file`);
  }
  if (sizeBytes !== undefined) {
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
      throw ApiError.badRequest('File size must be a positive number of bytes');
    }
    if (sizeBytes > maxBytes) {
      throw new ApiError(413, `File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB upload limit`);
    }
  }
  return { ext, mimeType: mime };
}

/** Storage prefix owned by a seller: `private/sellers/<sellerId>/`. */
export function sellerStoragePrefix(sellerId) {
  const safeSeller = String(sellerId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeSeller) throw ApiError.forbidden('Missing seller identity for storage access');
  return `private/sellers/${safeSeller}/`;
}

/** 403 unless `storageKey` lives inside the seller's own namespace (no traversal). */
export function assertSellerOwnsStorageKey(storageKey, sellerId) {
  const key = String(storageKey || '');
  const prefix = sellerStoragePrefix(sellerId);
  const rest = key.slice(prefix.length);
  if (!key.startsWith(prefix) || !rest || rest.includes('/') || rest.includes('..') || key.includes('\\') || key.includes('\0')) {
    throw ApiError.forbidden('Storage key does not belong to your seller account');
  }
  return key;
}

/** Original file name from a generated key (`.../<uuid>-kit.zip` → `kit.zip`). */
export function fileNameFromStorageKey(storageKey) {
  const base = path.posix.basename(String(storageKey || ''));
  return base.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '') || base;
}
