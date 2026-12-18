import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Order } from '../models/Order.js';
import { isS3Configured, createSignedDownloadUrl, openLocalFileStream } from './storageService.js';
import { ApiError } from '../utils/ApiError.js';

const DOWNLOAD_ISSUER = 'pixelmart';
const DOWNLOAD_AUDIENCE = 'pixelmart-download';

/** Order statuses whose (non-refunded) items may be downloaded. A full refund sets `refunded`. */
export const DOWNLOADABLE_ORDER_STATUSES = Object.freeze(['paid', 'fulfilled', 'partially_refunded']);

/**
 * Single source of truth for whether one purchased item can be downloaded.
 * @returns {{ downloadable: boolean, reason: string|null, status: string }}
 *   status: available | limit_reached | revoked | refunded | unpaid | no_files
 */
export function itemDownloadState(order, item, entitlement) {
  if (order.status === 'refunded' || item?.status === 'refunded') {
    return { downloadable: false, reason: 'This purchase was refunded, so downloads are no longer available', status: 'refunded' };
  }
  if (!DOWNLOADABLE_ORDER_STATUSES.includes(order.status)) {
    return { downloadable: false, reason: 'Order must be paid before downloading assets', status: 'unpaid' };
  }
  if (!entitlement || entitlement.revoked) {
    return { downloadable: false, reason: 'Download access has been revoked', status: 'revoked' };
  }
  if (entitlement.usedCount >= entitlement.maxDownloads) {
    return { downloadable: false, reason: 'Maximum download limit reached for this item', status: 'limit_reached' };
  }
  if (!(item.fileKeys || []).length) {
    return { downloadable: false, reason: 'This item has no downloadable files', status: 'no_files' };
  }
  return { downloadable: true, reason: null, status: 'available' };
}

/**
 * Buyer's download library: one entry per purchased item, keyed by
 * `orderId` + `itemId` (never productId). Includes refunded purchases so the
 * UI can show why they are unavailable. Never exposes storage keys.
 */
export async function listBuyerEntitlements(buyerId) {
  const orders = await Order.find({
    buyerId: new mongoose.Types.ObjectId(buyerId),
    status: { $in: [...DOWNLOADABLE_ORDER_STATUSES, 'refunded'] },
  })
    .sort({ paidAt: -1, createdAt: -1 })
    .lean();

  const library = [];
  for (const order of orders) {
    const entitlementByItem = new Map((order.downloads || []).map((d) => [String(d.itemId), d]));
    for (const item of order.items || []) {
      const ent = entitlementByItem.get(String(item._id));
      const state = itemDownloadState(order, item, ent);
      const maxDownloads = ent?.maxDownloads ?? 20;
      const usedCount = ent?.usedCount ?? 0;
      library.push({
        id: `${order._id}:${item._id}`,
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        orderStatus: order.status,
        itemId: String(item._id),
        productId: String(item.productId),
        title: item.title,
        slug: item.slug,
        thumbnailUrl: item.thumbnailUrl ?? '',
        version: item.version || null,
        purchasedAt: order.paidAt ?? order.createdAt,
        files: (item.fileKeys || []).map(({ fileName, sizeBytes, mimeType }, index) => ({
          index,
          fileName,
          sizeBytes,
          mimeType: mimeType || 'application/octet-stream',
        })),
        maxDownloads,
        usedCount,
        remainingDownloads: Math.max(0, maxDownloads - usedCount),
        revoked: Boolean(ent?.revoked),
        lastDownloadedAt: ent?.lastDownloadedAt ?? null,
        downloadable: state.downloadable,
        downloadStatus: state.status,
        unavailableReason: state.reason,
      });
    }
  }
  return library;
}

/** Absolute URL on this API's origin (download links must not resolve against the client domain). */
export function absoluteApiUrl(path, requestOrigin = '') {
  const base = String(env.API_PUBLIC_URL || requestOrigin || '').replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
}

/**
 * When an admin approves a new version of a product, every active purchase of
 * it is moved to the new files and its tokenVersion is bumped, so links minted
 * for the previous version stop working. Refunded/revoked purchases are left alone.
 * @returns {Promise<number>} number of orders updated
 */
export async function syncPurchasedFilesForProduct(product) {
  const productId = new mongoose.Types.ObjectId(String(product._id));
  const files = (product.files || []).map((f) => ({
    fileName: f.fileName,
    storageKey: f.storageKey,
    sizeBytes: f.sizeBytes,
    mimeType: f.mimeType || 'application/octet-stream',
  }));
  if (files.length === 0) return 0;
  const fingerprint = (list) => JSON.stringify((list || []).map((f) => [f.storageKey, f.fileName]));
  const next = fingerprint(files);

  const orders = await Order.find(
    { 'items.productId': productId, status: { $in: DOWNLOADABLE_ORDER_STATUSES } },
    { items: 1, downloads: 1 },
  ).lean();

  let updated = 0;
  for (const order of orders) {
    const stale = (order.items || []).filter(
      (i) => String(i.productId) === String(productId) && i.status !== 'refunded' && fingerprint(i.fileKeys) !== next,
    );
    if (stale.length === 0) continue;
    const itemIds = stale.map((i) => i._id);
    await Order.updateOne(
      { _id: order._id },
      {
        $set: { 'items.$[it].fileKeys': files, 'items.$[it].version': product.version ?? '' },
        $inc: { 'downloads.$[dl].tokenVersion': 1 },
      },
      { arrayFilters: [{ 'it._id': { $in: itemIds } }, { 'dl.itemId': { $in: itemIds }, 'dl.revoked': false }] },
    );
    updated += 1;
  }
  return updated;
}

/**
 * Mint a short-lived signed download token after verifying:
 *  - buyer owns the order
 *  - order is paid/fulfilled
 *  - entitlement is active (not revoked, within maxDownloads)
 */
export async function mintDownloadToken({ orderId, itemId, userId, fileIndex = 0, requestOrigin = '' }) {
  if (!mongoose.isValidObjectId(orderId) || !mongoose.isValidObjectId(itemId)) {
    throw ApiError.notFound('Order item not found');
  }

  const order = await Order.findById(orderId).lean();
  if (!order) throw ApiError.notFound('Order not found');

  if (String(order.buyerId) !== String(userId)) {
    throw ApiError.forbidden('You do not own this purchase');
  }

  const item = (order.items || []).find((i) => String(i._id) === String(itemId));
  if (!item) throw ApiError.notFound('Order item not found');

  const entitlement = (order.downloads || []).find((d) => String(d.itemId) === String(itemId));
  const state = itemDownloadState(order, item, entitlement);
  if (!state.downloadable) {
    throw new ApiError(state.status === 'no_files' ? 404 : 403, state.reason);
  }

  const files = item.fileKeys || [];
  const file = files[fileIndex];
  if (!file) throw ApiError.notFound('Requested asset file does not exist');

  const token = jwt.sign(
    {
      sub: String(order.buyerId),
      orderId: String(order._id),
      itemId: String(item._id),
      tokenVersion: entitlement.tokenVersion,
      fileIndex,
      jti: crypto.randomUUID(),
      purpose: 'download',
    },
    env.JWT_DOWNLOAD_SECRET,
    {
      expiresIn: env.JWT_DOWNLOAD_TTL,
      issuer: DOWNLOAD_ISSUER,
      audience: DOWNLOAD_AUDIENCE,
    },
  );

  const decoded = jwt.decode(token);
  const expiresAt = decoded?.exp ? new Date(decoded.exp * 1000).toISOString() : null;

  const downloadPath = `/download/${token}`;
  return {
    // Absolute URL on the API origin; open it directly (the client must not prefix its own domain).
    downloadUrl: absoluteApiUrl(downloadPath, requestOrigin),
    downloadPath,
    token,
    expiresAt,
    fileName: file.fileName,
    sizeBytes: file.sizeBytes,
    remainingDownloads: Math.max(0, entitlement.maxDownloads - entitlement.usedCount),
  };
}

/**
 * Verify a signed download token, re-check purchase/revocation/quota in DB,
 * increment download counter atomically, and return delivery stream or R2/S3 URL.
 * Rejects expired, tampered, foreign, or revoked tokens with 403.
 */
export async function verifyAndConsumeDownloadToken(token, { callerUserId = null } = {}) {
  let payload;
  try {
    payload = jwt.verify(token, env.JWT_DOWNLOAD_SECRET, {
      issuer: DOWNLOAD_ISSUER,
      audience: DOWNLOAD_AUDIENCE,
    });
  } catch {
    throw ApiError.forbidden('Download link is invalid or expired');
  }

  if (payload?.purpose !== 'download' || !payload.orderId || !payload.itemId || !payload.sub) {
    throw ApiError.forbidden('Download link is invalid');
  }
  if (callerUserId && String(callerUserId) !== String(payload.sub)) {
    throw ApiError.forbidden('You do not own this download link');
  }
  if (!mongoose.isValidObjectId(payload.orderId) || !mongoose.isValidObjectId(payload.itemId)) {
    throw ApiError.forbidden('Download link is invalid');
  }

  const order = await Order.findById(payload.orderId).lean();
  if (!order) throw ApiError.forbidden('Purchase record not found');
  if (String(order.buyerId) !== String(payload.sub)) {
    throw ApiError.forbidden('You do not own this purchase');
  }
  const item = (order.items || []).find((i) => String(i._id) === String(payload.itemId));
  if (!item) throw ApiError.forbidden('Purchased item not found');

  const entitlement = (order.downloads || []).find((d) => String(d.itemId) === String(payload.itemId));
  const state = itemDownloadState(order, item, entitlement);
  if (!state.downloadable) throw ApiError.forbidden(state.reason);
  if (entitlement.tokenVersion !== payload.tokenVersion) {
    throw ApiError.forbidden('Download link has been invalidated; request a new one');
  }

  const fileIndex = Number.isInteger(payload.fileIndex) ? payload.fileIndex : 0;
  const file = (item.fileKeys || [])[fileIndex];
  if (!file) throw ApiError.notFound('Asset file not found');

  const consumed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: { $in: DOWNLOADABLE_ORDER_STATUSES },
      items: { $elemMatch: { _id: item._id, status: { $ne: 'refunded' } } },
      downloads: {
        $elemMatch: {
          itemId: item._id,
          revoked: false,
          tokenVersion: payload.tokenVersion,
          usedCount: { $lt: entitlement.maxDownloads },
        },
      },
    },
    {
      $inc: { 'downloads.$.usedCount': 1 },
      $set: { 'downloads.$.lastDownloadedAt': new Date() },
    },
    { returnDocument: 'after' },
  ).lean();

  if (!consumed) {
    throw ApiError.forbidden('Download access denied or limit reached');
  }

  if (isS3Configured()) {
    const signedUrl = await createSignedDownloadUrl(file.storageKey, { fileName: file.fileName });
    return { mode: 'redirect', url: signedUrl, file };
  }

  const { stream, sizeBytes } = await openLocalFileStream(file.storageKey);
  return { mode: 'stream', stream, sizeBytes, file };
}
