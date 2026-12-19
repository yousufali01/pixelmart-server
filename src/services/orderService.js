import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { Payment } from '../models/Payment.js';
import { Product } from '../models/Product.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { getPagination, buildMeta } from '../utils/pagination.js';

function generateOrderNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `PM-${date}-${rand}`;
}

/** Strip private storageKey from order items before returning on API responses. */
export function sanitizeOrder(doc) {
  return {
    id: String(doc._id),
    orderNumber: doc.orderNumber,
    buyerId: String(doc.buyerId),
    items: (doc.items || []).map((item) => ({
      id: String(item._id),
      productId: String(item.productId),
      sellerId: String(item.sellerId),
      title: item.title,
      slug: item.slug,
      thumbnailUrl: item.thumbnailUrl ?? '',
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      lineTotal: item.lineTotal,
      platformFee: item.platformFee,
      sellerShare: item.sellerShare,
      files: (item.fileKeys || []).map(({ fileName, sizeBytes, mimeType }) => ({
        fileName,
        sizeBytes,
        mimeType: mimeType || 'application/octet-stream',
      })),
      status: item.status,
    })),
    subtotal: doc.subtotal,
    platformFee: doc.platformFee,
    sellerNet: doc.sellerNet,
    total: doc.total,
    currency: doc.currency ?? 'USD',
    status: doc.status,
    refundedAmount: doc.refundedAmount ?? 0,
    paymentId: doc.paymentId ? String(doc.paymentId) : null,
    downloads: (doc.downloads || []).map((d) => ({
      itemId: String(d.itemId),
      productId: String(d.productId),
      maxDownloads: d.maxDownloads,
      usedCount: d.usedCount,
      lastDownloadedAt: d.lastDownloadedAt ?? null,
      revoked: Boolean(d.revoked),
    })),
    billingDetails: doc.billingDetails ?? { name: '', email: '', country: '' },
    paidAt: doc.paidAt ?? null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

/**
 * Create a pending order strictly from server-side Product prices.
 * Client-supplied prices, totals, fees, or statuses are ignored.
 * Split: 10% platform commission, 90% seller earnings (cents-rounded).
 */
export async function createOrder({ buyerId, items, billingDetails }) {
  const merged = new Map();
  for (const item of items) {
    if (!mongoose.isValidObjectId(item.productId)) {
      throw ApiError.badRequest(`Invalid productId "${item.productId}"`);
    }
    const prev = merged.get(item.productId) || 0;
    const nextQty = prev + item.quantity;
    if (nextQty > 10) {
      throw ApiError.badRequest('Quantity per product cannot exceed 10');
    }
    merged.set(item.productId, nextQty);
  }

  const productIds = [...merged.keys()].map((id) => new mongoose.Types.ObjectId(id));
  const products = await Product.find({ _id: { $in: productIds }, status: 'approved' }).lean();

  if (products.length !== productIds.length) {
    throw ApiError.badRequest('One or more requested products are unavailable or not approved');
  }

  const productById = new Map(products.map((p) => [String(p._id), p]));

  let subtotalCents = 0;
  let platformFeeCentsTotal = 0;
  let sellerNetCentsTotal = 0;
  const orderItems = [];

  for (const [productId, quantity] of merged.entries()) {
    const product = productById.get(productId);
    if (String(product.sellerId) === String(buyerId)) {
      throw ApiError.badRequest('You cannot purchase your own product');
    }
    // `null`/missing stock means unlimited (digital goods default). Finite stock
    // is checked again at checkout and decremented atomically after payment.
    if (product.stock !== null && product.stock !== undefined && quantity > product.stock) {
      throw ApiError.badRequest(
        `Insufficient stock for "${product.title}" (only ${product.stock} left)`,
      );
    }

    const effectivePrice =
      product.salePrice !== null && product.salePrice !== undefined ? product.salePrice : product.price;
    const unitPriceCents = Math.round(effectivePrice * 100);
    const lineTotalCents = unitPriceCents * quantity;
    const platformFeeCents = Math.round(lineTotalCents * 0.1);
    const sellerShareCents = lineTotalCents - platformFeeCents;

    subtotalCents += lineTotalCents;
    platformFeeCentsTotal += platformFeeCents;
    sellerNetCentsTotal += sellerShareCents;

    orderItems.push({
      productId: product._id,
      sellerId: product.sellerId,
      title: product.title,
      slug: product.slug,
      thumbnailUrl: product.thumbnailUrl ?? '',
      unitPrice: unitPriceCents / 100,
      quantity,
      lineTotal: lineTotalCents / 100,
      platformFee: platformFeeCents / 100,
      sellerShare: sellerShareCents / 100,
      fileKeys: (product.files || []).map((f) => ({
        fileName: f.fileName,
        storageKey: f.storageKey,
        sizeBytes: f.sizeBytes,
        mimeType: f.mimeType || 'application/octet-stream',
      })),
      version: product.version ?? '',
      status: 'pending',
    });
  }

  const buyer = await User.findById(buyerId, 'name email').lean();
  const billing = {
    name: billingDetails?.name || buyer?.name || '',
    email: billingDetails?.email || buyer?.email || '',
    country: billingDetails?.country || '',
  };

  const [created] = await Order.create([
    {
      orderNumber: generateOrderNumber(),
      buyerId: new mongoose.Types.ObjectId(buyerId),
      items: orderItems,
      subtotal: subtotalCents / 100,
      platformFee: platformFeeCentsTotal / 100,
      sellerNet: sellerNetCentsTotal / 100,
      total: subtotalCents / 100,
      currency: 'USD',
      status: 'pending',
      billingDetails: billing,
    },
  ]);

  return sanitizeOrder(created.toObject());
}

export async function getRawOrderById(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Order.findById(id).lean();
}

/**
 * Transaction summary for an order's payment, safe for the buyer: no Stripe
 * identifiers. `null` when checkout was never started.
 */
function transactionSummary(payment) {
  if (!payment) return null;
  return {
    id: String(payment._id),
    status: payment.status,
    amount: payment.amount,
    currency: payment.currency ?? 'USD',
    refundedAmount: payment.refund?.amount ?? 0,
    refundedAt: payment.refund?.refundedAt ?? null,
    failureMessage: payment.failureMessage || '',
    createdAt: payment.createdAt ?? null,
    updatedAt: payment.updatedAt ?? null,
  };
}

/** Orders with their latest payment attached as `transaction`. */
async function withTransactions(orders) {
  if (orders.length === 0) return [];
  const payments = await Payment.find({ orderId: { $in: orders.map((o) => o._id) } })
    .sort({ createdAt: -1 })
    .lean();
  const byId = new Map(payments.map((p) => [String(p._id), p]));
  const latestByOrder = new Map();
  for (const p of payments) if (!latestByOrder.has(String(p.orderId))) latestByOrder.set(String(p.orderId), p);
  return orders.map((o) => ({
    ...sanitizeOrder(o),
    // The payment that paid the order wins; otherwise the latest attempt.
    transaction: transactionSummary(byId.get(String(o.paymentId)) ?? latestByOrder.get(String(o._id)) ?? null),
  }));
}

export async function getOrderById(id) {
  const order = await getRawOrderById(id);
  if (!order) throw ApiError.notFound('Order not found');
  const [withTx] = await withTransactions([order]);
  return withTx;
}

export async function listBuyerOrders(buyerId, query = {}) {
  const filter = { buyerId: new mongoose.Types.ObjectId(buyerId) };
  if (query.status) filter.status = query.status;

  const pagination = getPagination(query);
  const [items, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Order.countDocuments(filter),
  ]);
  return { items: await withTransactions(items), meta: buildMeta(total, pagination) };
}

/** Seller orders: only orders with seller's items, projecting strictly that seller's items. */
/** Orders a seller sees by default: verified (paid) sales, including refunded ones for the record. */
const SELLER_VISIBLE_STATUSES = ['paid', 'fulfilled', 'partially_refunded', 'refunded'];

export async function listSellerOrders(sellerId, query = {}) {
  const sellerObjId = new mongoose.Types.ObjectId(sellerId);
  const filter = {
    'items.sellerId': sellerObjId,
    // Unpaid checkouts are not sales; a seller only sees them when asking for a status explicitly.
    status: query.status ? query.status : { $in: SELLER_VISIBLE_STATUSES },
  };

  const pagination = getPagination(query);
  const [orders, total] = await Promise.all([
    Order.find(filter).sort({ paidAt: -1, createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Order.countDocuments(filter),
  ]);
  const buyers = orders.length
    ? await User.find({ _id: { $in: [...new Set(orders.map((o) => String(o.buyerId)))] } }, { name: 1 }).lean()
    : [];
  const buyerName = new Map(buyers.map((b) => [String(b._id), b.name ?? '']));

  const items = orders.map((order) => {
    const clean = sanitizeOrder(order);
    const ownItems = clean.items.filter((i) => i.sellerId === String(sellerId));
    const sum = (key) => ownItems.reduce((acc, i) => acc + Math.round(i[key] * 100), 0);
    const grossCents = sum('lineTotal');
    const feeCents = sum('platformFee');
    const netCents = sum('sellerShare');
    // Refunds reduce gross, the 10% fee and the 90% share proportionally (same rule as the dashboard).
    const keptShare =
      order.status === 'refunded' ? 0 : order.total > 0 ? Math.max(0, 1 - (order.refundedAmount || 0) / order.total) : 1;
    return {
      id: clean.id,
      orderNumber: clean.orderNumber,
      buyerId: clean.buyerId,
      buyer: { name: buyerName.get(clean.buyerId) ?? '' },
      status: clean.status,
      items: ownItems,
      sellerGross: grossCents / 100,
      platformFee: feeCents / 100,
      sellerNet: netCents / 100,
      refundedShare: Math.round(grossCents * (1 - keptShare)) / 100,
      netGross: Math.round(grossCents * keptShare) / 100,
      netPlatformFee: Math.round(feeCents * keptShare) / 100,
      netSellerEarnings: Math.round(netCents * keptShare) / 100,
      paidAt: clean.paidAt,
      createdAt: clean.createdAt,
    };
  });

  return { items, meta: buildMeta(total, pagination) };
}

/** Seller marks their own paid item as fulfilled. */
export async function fulfillSellerOrderItem({ orderId, itemId, sellerId, isAdmin = false }) {
  if (!mongoose.isValidObjectId(orderId) || !mongoose.isValidObjectId(itemId)) {
    throw ApiError.notFound('Order or item not found');
  }

  const order = await Order.findById(orderId).lean();
  if (!order) throw ApiError.notFound('Order not found');
  if (order.status !== 'paid') {
    throw ApiError.conflict(`Cannot fulfill item on an order with status "${order.status}"`);
  }

  const item = (order.items || []).find((i) => String(i._id) === String(itemId));
  if (!item) throw ApiError.notFound('Order item not found');
  if (!isAdmin && String(item.sellerId) !== String(sellerId)) {
    throw ApiError.forbidden('You do not own this order item');
  }
  if (item.status !== 'paid') {
    throw ApiError.conflict(`Item is already ${item.status}`);
  }

  const updated = await Order.findOneAndUpdate(
    { _id: order._id, 'items._id': item._id },
    { $set: { 'items.$.status': 'fulfilled' } },
    { returnDocument: 'after' },
  ).lean();

  return sanitizeOrder(updated);
}
