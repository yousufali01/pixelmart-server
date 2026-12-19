import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { User } from '../models/User.js';

/**
 * Denormalised sales counters (products.stats, users.stats) rebuilt from
 * verified orders with aggregation pipelines. The payment webhook increments
 * them for speed; after a refund they are recomputed here so best-selling,
 * trending and profile totals never include refunded sales.
 *
 * Verified = order paid by a confirmed Stripe payment: paid, fulfilled or
 * partially_refunded. Fully refunded orders count for nothing; partially
 * refunded ones keep their units but only the kept share of the money.
 */
export const SOLD_ORDER_STATUSES = Object.freeze(['paid', 'fulfilled', 'partially_refunded']);

/** Share of an order's money that was not refunded (1 when no refund). */
const KEPT_SHARE = {
  $cond: [
    { $gt: ['$total', 0] },
    { $max: [0, { $subtract: [1, { $divide: [{ $ifNull: ['$refundedAmount', 0] }, '$total'] }] }] },
    1,
  ],
};
const round2 = (v) => Math.round((v || 0) * 100) / 100;
const toIds = (ids) => [...new Set(ids.map(String))].filter(mongoose.isValidObjectId).map((id) => new mongoose.Types.ObjectId(id));

/** Recompute products.stats.salesCount / revenue for the given products. */
export async function syncProductSalesStats(productIds, { session } = {}) {
  const ids = toIds(productIds);
  if (ids.length === 0) return [];
  const rows = await Order.aggregate(
    [
      { $match: { status: { $in: SOLD_ORDER_STATUSES }, 'items.productId': { $in: ids } } },
      { $addFields: { _kept: KEPT_SHARE } },
      { $unwind: '$items' },
      { $match: { 'items.productId': { $in: ids } } },
      {
        $group: {
          _id: '$items.productId',
          salesCount: { $sum: '$items.quantity' },
          revenue: { $sum: { $multiply: ['$items.lineTotal', '$_kept'] } },
        },
      },
    ],
    { session },
  );
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  await Product.bulkWrite(
    ids.map((id) => {
      const r = byId.get(String(id));
      return {
        updateOne: {
          filter: { _id: id },
          update: { $set: { 'stats.salesCount': r?.salesCount ?? 0, 'stats.revenue': round2(r?.revenue) } },
        },
      };
    }),
    { session },
  );
  return ids.map((id) => ({ productId: String(id), salesCount: byId.get(String(id))?.salesCount ?? 0, revenue: round2(byId.get(String(id))?.revenue) }));
}

/** Recompute users.stats for buyers (totalOrders, totalSpent) and sellers (totalSold). */
export async function syncUserSalesStats({ buyerIds = [], sellerIds = [] } = {}, { session } = {}) {
  const buyers = toIds(buyerIds);
  const sellers = toIds(sellerIds);
  const [buyerRows, sellerRows] = await Promise.all([
    buyers.length
      ? Order.aggregate(
          [
            { $match: { buyerId: { $in: buyers }, status: { $in: SOLD_ORDER_STATUSES } } },
            { $group: { _id: '$buyerId', totalOrders: { $sum: 1 }, totalSpent: { $sum: { $multiply: ['$total', KEPT_SHARE] } } } },
          ],
          { session },
        )
      : [],
    sellers.length
      ? Order.aggregate(
          [
            { $match: { 'items.sellerId': { $in: sellers }, status: { $in: SOLD_ORDER_STATUSES } } },
            { $unwind: '$items' },
            { $match: { 'items.sellerId': { $in: sellers } } },
            { $group: { _id: '$items.sellerId', totalSold: { $sum: '$items.quantity' } } },
          ],
          { session },
        )
      : [],
  ]);
  const b = new Map(buyerRows.map((r) => [String(r._id), r]));
  const s = new Map(sellerRows.map((r) => [String(r._id), r]));
  const ops = [
    ...buyers.map((id) => ({
      updateOne: {
        filter: { _id: id },
        update: { $set: { 'stats.totalOrders': b.get(String(id))?.totalOrders ?? 0, 'stats.totalSpent': round2(b.get(String(id))?.totalSpent) } },
      },
    })),
    ...sellers.map((id) => ({
      updateOne: { filter: { _id: id }, update: { $set: { 'stats.totalSold': s.get(String(id))?.totalSold ?? 0 } } },
    })),
  ];
  if (ops.length) await User.bulkWrite(ops, { session });
}

/** Recompute every counter touched by one order (after a refund). */
export async function syncStatsForOrder(orderId, { session } = {}) {
  const order = await Order.findById(orderId, { buyerId: 1, 'items.productId': 1, 'items.sellerId': 1 }, { session }).lean();
  if (!order) return;
  await syncProductSalesStats(order.items.map((i) => i.productId), { session });
  await syncUserSalesStats({ buyerIds: [order.buyerId], sellerIds: order.items.map((i) => i.sellerId) }, { session });
}
