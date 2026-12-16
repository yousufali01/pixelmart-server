import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Order } from '../models/Order.js';
import { isS3Configured, createSignedDownloadUrl, openLocalFileStream } from './storageService.js';
import { ApiError } from '../utils/ApiError.js';

const DOWNLOAD_ISSUER = 'pixelmart';
const DOWNLOAD_AUDIENCE = 'pixelmart-download';

/** List purchased download entitlements for the authenticated buyer (never exposes storageKey). */
export async function listBuyerEntitlements(buyerId) {
  const orders = await Order.find({
    buyerId: new mongoose.Types.ObjectId(buyerId),
    status: { $in: ['paid', 'fulfilled'] },
  })
    .sort({ paidAt: -1, createdAt: -1 })
    .lean();

  const library = [];
  for (const order of orders) {
    const entitlementByItem = new Map((order.downloads || []).map((d) => [String(d.itemId), d]));
    for (const item of order.items || []) {
      const ent = entitlementByItem.get(String(item._id));
      library.push({
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        itemId: String(item._id),
        productId: String(item.productId),
        title: item.title,
        slug: item.slug,
        thumbnailUrl: item.thumbnailUrl ?? '',
        purchasedAt: order.paidAt ?? order.createdAt,
        files: (item.fileKeys || []).map(({ fileName, sizeBytes, mimeType }, index) => ({
          index,
          fileName,
          sizeBytes,
          mimeType: mimeType || 'application/octet-stream',
        })),
        maxDownloads: ent?.maxDownloads ?? 20,
        usedCount: ent?.usedCount ?? 0,
        revoked: Boolean(ent?.revoked),
        lastDownloadedAt: ent?.lastDownloadedAt ?? null,
      });
    }
  }
  return library;
}

/**
 * Mint a short-lived signed download token after verifying:
 *  - buyer owns the order
 *  - order is paid/fulfilled
 *  - entitlement is active (not revoked, within maxDownloads)
 */
export async function mintDownloadToken({ orderId, itemId, userId, fileIndex = 0 }) {
  if (!mongoose.isValidObjectId(orderId) || !mongoose.isValidObjectId(itemId)) {
    throw ApiError.notFound('Order item not found');
  }

  const order = await Order.findById(orderId).lean();
  if (!order) throw ApiError.notFound('Order not found');

  if (String(order.buyerId) !== String(userId)) {
    throw ApiError.forbidden('You do not own this purchase');
  }
  if (!['paid', 'fulfilled'].includes(order.status)) {
    throw ApiError.forbidden('Order must be paid before downloading assets');
  }

  const item = (order.items || []).find((i) => String(i._id) === String(itemId));
  if (!item) throw ApiError.notFound('Order item not found');

  const entitlement = (order.downloads || []).find((d) => String(d.itemId) === String(itemId));
  if (!entitlement) throw ApiError.forbidden('Download entitlement missing');
  if (entitlement.revoked) throw ApiError.forbidden('Download access has been revoked');
  if (entitlement.usedCount >= entitlement.maxDownloads) {
    throw ApiError.forbidden('Maximum download limit reached for this item');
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

  return {
    downloadUrl: `/download/${token}`,
    token,
    expiresAt,
    fileName: file.fileName,
    sizeBytes: file.sizeBytes,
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
  if (!['paid', 'fulfilled'].includes(order.status)) {
    throw ApiError.forbidden('Order is not in a downloadable state');
  }

  const item = (order.items || []).find((i) => String(i._id) === String(payload.itemId));
  if (!item) throw ApiError.forbidden('Purchased item not found');

  const entitlement = (order.downloads || []).find((d) => String(d.itemId) === String(payload.itemId));
  if (!entitlement || entitlement.revoked) {
    throw ApiError.forbidden('Download access has been revoked');
  }
  if (entitlement.tokenVersion !== payload.tokenVersion) {
    throw ApiError.forbidden('Download link has been invalidated');
  }
  if (entitlement.usedCount >= entitlement.maxDownloads) {
    throw ApiError.forbidden('Maximum download limit reached');
  }

  const fileIndex = Number.isInteger(payload.fileIndex) ? payload.fileIndex : 0;
  const file = (item.fileKeys || [])[fileIndex];
  if (!file) throw ApiError.notFound('Asset file not found');

  const consumed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: { $in: ['paid', 'fulfilled'] },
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
