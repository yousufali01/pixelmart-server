import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { Payment } from '../models/Payment.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { getPagination, buildMeta } from '../utils/pagination.js';
import { sanitizeOrder } from './orderService.js';
import { PLATFORM_COMMISSION_RATE, maskStripeId } from './paymentService.js';

/**
 * Read-only admin views of orders and payments. There is deliberately no way
 * to set an order or payment to paid from here: only a verified Stripe event
 * (webhook or server-side session retrieve) does that.
 */

const PAID_ORDER_STATUSES = ['paid', 'fulfilled', 'partially_refunded', 'refunded'];
const PAID_PAYMENT_STATUSES = ['succeeded', 'partially_refunded', 'refunded'];
const cents = (v) => Math.round(Number(v || 0) * 100);
const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseProfile(raw) {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Whether Stripe confirmed this payment and it matches its order:
 * verified | pending | failed | mismatch.
 */
export function verificationState(payment, order) {
  if (!payment) return 'pending';
  if (payment.needsReview) return 'mismatch';
  if (PAID_PAYMENT_STATUSES.includes(payment.status)) {
    if (!payment.stripePaymentIntentId) return 'mismatch';
    if (order && cents(order.total) !== cents(payment.amount)) return 'mismatch';
    if (order && !PAID_ORDER_STATUSES.includes(order.status)) return 'mismatch';
    return 'verified';
  }
  if (payment.status === 'failed' || payment.status === 'expired') return 'failed';
  return 'pending';
}

/** Payment as admins see it: masked Stripe references, no card data, no checkout URL. */
export function adminPaymentView(payment, order = null, buyer = null) {
  const refundedAmount = (payment.refunds || []).reduce((a, r) => a + cents(r.amount), 0) / 100 || payment.refund?.amount || 0;
  return {
    id: String(payment._id),
    orderId: String(payment.orderId),
    orderNumber: order?.orderNumber ?? null,
    buyer: buyer ? { id: String(buyer._id), name: buyer.name ?? '', email: buyer.email ?? '' } : { id: String(payment.buyerId), name: '', email: '' },
    provider: payment.provider ?? 'stripe',
    checkoutRef: maskStripeId(payment.stripeCheckoutSessionId),
    paymentIntentRef: maskStripeId(payment.stripePaymentIntentId),
    amount: payment.amount,
    currency: payment.currency ?? 'USD',
    status: payment.status,
    commission: payment.commission,
    sellerNet: Math.round(cents(payment.amount) - cents(payment.commission)) / 100,
    refundedAmount,
    refunds: (payment.refunds || []).map((r) => ({
      amount: r.amount,
      reason: r.reason ?? '',
      source: r.source,
      createdAt: r.createdAt ?? null,
    })),
    failureMessage: payment.failureMessage || '',
    needsReview: Boolean(payment.needsReview),
    reviewReason: payment.reviewReason || '',
    verification: verificationState(payment, order),
    verifiedBy: PAID_PAYMENT_STATUSES.includes(payment.status)
      ? (payment.stripeEventIds || []).length > 0
        ? 'stripe_webhook'
        : 'stripe_session'
      : null,
    createdAt: payment.createdAt ?? null,
    updatedAt: payment.updatedAt ?? null,
  };
}

function dateRange(from, to) {
  if (!from && !to) return null;
  const range = {};
  if (from) range.$gte = new Date(from);
  if (to) range.$lte = new Date(to);
  return range;
}

async function usersById(ids, projection = { name: 1, email: 1, status: 1 }) {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (unique.length === 0) return new Map();
  const users = await User.find({ _id: { $in: unique } }, projection).lean();
  return new Map(users.map((u) => [String(u._id), u]));
}

async function paymentsForOrders(orders) {
  if (orders.length === 0) return new Map();
  const payments = await Payment.find({ orderId: { $in: orders.map((o) => o._id) } }).sort({ createdAt: -1 }).lean();
  const byId = new Map(payments.map((p) => [String(p._id), p]));
  const latest = new Map();
  for (const p of payments) if (!latest.has(String(p.orderId))) latest.set(String(p.orderId), p);
  return new Map(orders.map((o) => [String(o._id), byId.get(String(o.paymentId)) ?? latest.get(String(o._id)) ?? null]));
}

function txSummary(payment, order) {
  if (!payment) return null;
  const view = adminPaymentView(payment, order);
  return {
    id: view.id,
    status: view.status,
    amount: view.amount,
    refundedAmount: view.refundedAmount,
    needsReview: view.needsReview,
    verification: view.verification,
  };
}

/** GET /admin/orders — search (order number, buyer name/email), status, date range. */
export async function listAdminOrders(query = {}) {
  const filter = {};
  if (query.status) filter.status = query.status;
  const range = dateRange(query.from, query.to);
  if (range) filter.createdAt = range;
  if (query.sellerId) {
    if (!mongoose.isValidObjectId(query.sellerId)) return { items: [], meta: buildMeta(0, getPagination(query)) };
    filter['items.sellerId'] = new mongoose.Types.ObjectId(query.sellerId);
  }
  if (query.q) {
    const rx = new RegExp(escapeRegex(query.q), 'i');
    const buyerIds = await User.find({ $or: [{ name: rx }, { email: rx }] }).distinct('_id');
    filter.$or = [{ orderNumber: rx }, { buyerId: { $in: buyerIds } }];
  }

  const pagination = getPagination(query);
  const [orders, total, statusAgg] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Order.countDocuments(filter),
    Order.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const [buyers, sellers, payments] = await Promise.all([
    usersById(orders.map((o) => o.buyerId)),
    usersById(orders.flatMap((o) => o.items.map((i) => i.sellerId)), { name: 1, sellerProfile: 1 }),
    paymentsForOrders(orders),
  ]);

  const items = orders.map((o) => {
    const buyer = buyers.get(String(o.buyerId));
    return {
      id: String(o._id),
      orderNumber: o.orderNumber,
      status: o.status,
      buyer: { id: String(o.buyerId), name: buyer?.name ?? '', email: buyer?.email ?? '' },
      items: o.items.map((i) => {
        const seller = sellers.get(String(i.sellerId));
        return {
          id: String(i._id),
          productId: String(i.productId),
          title: i.title,
          sellerId: String(i.sellerId),
          seller: { name: seller?.name ?? '', shopName: parseProfile(seller?.sellerProfile)?.shopName ?? '' },
          quantity: i.quantity,
          lineTotal: i.lineTotal,
          status: i.status,
        };
      }),
      itemsCount: o.items.reduce((a, i) => a + i.quantity, 0),
      subtotal: o.subtotal,
      total: o.total,
      platformFee: o.platformFee,
      sellerNet: o.sellerNet,
      refundedAmount: o.refundedAmount ?? 0,
      currency: o.currency ?? 'USD',
      paidAt: o.paidAt ?? null,
      createdAt: o.createdAt ?? null,
      transaction: txSummary(payments.get(String(o._id)), o),
    };
  });

  const statusCounts = {};
  for (const s of statusAgg) statusCounts[s._id] = s.n;
  return { items, meta: { ...buildMeta(total, pagination), statusCounts } };
}

/** GET /admin/orders/:id — full order with buyer, sellers, downloads and all payment attempts. */
export async function getAdminOrder(id) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Order not found');
  const order = await Order.findById(id).lean();
  if (!order) throw ApiError.notFound('Order not found');
  const [buyers, sellers, payments] = await Promise.all([
    usersById([order.buyerId]),
    usersById(order.items.map((i) => i.sellerId), { name: 1, email: 1, sellerProfile: 1 }),
    Payment.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
  ]);
  const clean = sanitizeOrder(order);
  const buyer = buyers.get(String(order.buyerId));
  const current = payments.find((p) => String(p._id) === String(order.paymentId)) ?? payments[0] ?? null;
  return {
    ...clean,
    buyer: { id: clean.buyerId, name: buyer?.name ?? '', email: buyer?.email ?? '', status: buyer?.status ?? 'deleted' },
    items: clean.items.map((i) => {
      const seller = sellers.get(i.sellerId);
      return {
        ...i,
        seller: {
          id: i.sellerId,
          name: seller?.name ?? '',
          email: seller?.email ?? '',
          shopName: parseProfile(seller?.sellerProfile)?.shopName ?? '',
        },
      };
    }),
    transaction: current ? adminPaymentView(current, order, buyer) : null,
    paymentAttempts: payments.map((p) => adminPaymentView(p, order, buyer)),
  };
}

/** GET /admin/payments — status, needsReview, verification, search by order number or buyer email/name. */
export async function listAdminPayments(query = {}) {
  const filter = {};
  if (query.status) filter.status = query.status;
  if (query.needsReview !== undefined) filter.needsReview = query.needsReview;
  const range = dateRange(query.from, query.to);
  if (range) filter.createdAt = range;
  if (query.q) {
    const rx = new RegExp(escapeRegex(query.q), 'i');
    const [buyerIds, orderIds] = await Promise.all([
      User.find({ $or: [{ name: rx }, { email: rx }] }).distinct('_id'),
      Order.find({ orderNumber: rx }).distinct('_id'),
    ]);
    filter.$or = [{ buyerId: { $in: buyerIds } }, { orderId: { $in: orderIds } }];
  }

  const pagination = getPagination(query);
  const [payments, total, statusAgg, needsReviewCount] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Payment.countDocuments(filter),
    Payment.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    Payment.countDocuments({ needsReview: true }),
  ]);
  const [orders, buyers] = await Promise.all([
    payments.length ? Order.find({ _id: { $in: payments.map((p) => p.orderId) } }).lean() : [],
    usersById(payments.map((p) => p.buyerId)),
  ]);
  const orderMap = new Map(orders.map((o) => [String(o._id), o]));
  let items = payments.map((p) => adminPaymentView(p, orderMap.get(String(p.orderId)), buyers.get(String(p.buyerId))));
  // verification is derived, so it filters the current page only; combine with status for exact counts.
  if (query.verification) items = items.filter((p) => p.verification === query.verification);

  const statusCounts = {};
  for (const s of statusAgg) statusCounts[s._id] = s.n;
  return { items, meta: { ...buildMeta(total, pagination), statusCounts, needsReviewCount } };
}

/** GET /admin/payments/:id */
export async function getAdminPayment(id) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Payment not found');
  const payment = await Payment.findById(id).lean();
  if (!payment) throw ApiError.notFound('Payment not found');
  const [order, buyers] = await Promise.all([Order.findById(payment.orderId).lean(), usersById([payment.buyerId])]);
  return adminPaymentView(payment, order, buyers.get(String(payment.buyerId)));
}

/** GET /admin/commission — the platform commission is fixed in code (read-only). */
export function getCommissionSettings() {
  return {
    rate: PLATFORM_COMMISSION_RATE,
    percent: Math.round(PLATFORM_COMMISSION_RATE * 100),
    sellerShare: 1 - PLATFORM_COMMISSION_RATE,
    sellerPercent: Math.round((1 - PLATFORM_COMMISSION_RATE) * 100),
    editable: false,
    source: 'fixed',
    appliesTo: 'Each order line: commission = round(lineTotal × rate) to the cent; the seller receives the rest.',
  };
}
