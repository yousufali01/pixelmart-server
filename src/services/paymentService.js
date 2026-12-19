import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { getStripeClient, getStripeWebhookSecret } from '../config/stripe.js';
import { Order } from '../models/Order.js';
import { Payment } from '../models/Payment.js';
import { Product } from '../models/Product.js';
import { StripeEvent } from '../models/StripeEvent.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { runTransaction } from '../utils/transaction.js';
import { syncStatsForOrder } from './salesStatsService.js';

/** Platform commission on every sale; sellers receive the remaining 90%. */
export const PLATFORM_COMMISSION_RATE = 0.1;

/** Stripe's minimum Checkout Session lifetime is 30 minutes. */
const CHECKOUT_TTL_SECONDS = 30 * 60;
/** How long one checkout request may hold the per-order lock. */
const CHECKOUT_LOCK_MS = 30 * 1000;
/** A `processing` event claim older than this is treated as abandoned (crashed worker). */
const STALE_EVENT_CLAIM_MS = 5 * 60 * 1000;

/** Raised inside the paid-order transaction when a finite-stock product cannot be decremented. */
class StockShortageError extends Error {
  constructor(productId) {
    super(`Insufficient stock for product ${productId}`);
    this.name = 'StockShortageError';
    this.productId = String(productId);
  }
}

const toCents = (amount) => Math.round(Number(amount || 0) * 100);
const fromCents = (cents) => Math.round(cents) / 100;

/**
 * Payment as shown to admins. Raw Stripe events, checkout URLs and the
 * internal refund lock are never returned.
 */
/** Last 4 characters of a Stripe id, e.g. `pi_…a1B2`; enough to match it in the Stripe Dashboard. */
export function maskStripeId(id) {
  if (!id) return null;
  const s = String(id);
  const prefix = s.includes('_') ? s.slice(0, s.indexOf('_') + 1) : '';
  return `${prefix}…${s.slice(-4)}`;
}

export function sanitizePayment(doc) {
  return {
    id: String(doc._id),
    orderId: String(doc.orderId),
    buyerId: String(doc.buyerId),
    provider: doc.provider,
    // Full Stripe identifiers are never sent to the browser; masked references only.
    checkoutRef: maskStripeId(doc.stripeCheckoutSessionId),
    paymentIntentRef: maskStripeId(doc.stripePaymentIntentId),
    amount: doc.amount,
    currency: doc.currency ?? 'USD',
    status: doc.status,
    commission: doc.commission,
    refund: doc.refund ?? null,
    refunds: (doc.refunds || []).map((r) => ({
      refundRef: maskStripeId(r.stripeRefundId),
      amount: r.amount,
      reason: r.reason ?? '',
      source: r.source,
      createdAt: r.createdAt ?? null,
    })),
    failureMessage: doc.failureMessage || '',
    needsReview: Boolean(doc.needsReview),
    reviewReason: doc.reviewReason || '',
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

/** Payment as shown to the buyer who owns it: no Stripe identifiers or internal review notes. */
export function sanitizePaymentForBuyer(doc) {
  return {
    id: String(doc._id),
    orderId: String(doc.orderId),
    amount: doc.amount,
    currency: doc.currency ?? 'USD',
    status: doc.status,
    failureMessage: doc.failureMessage || '',
    refundedAmount: doc.refund?.amount ?? 0,
    refundedAt: doc.refund?.refundedAt ?? null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

/** Append query params to a URL without disturbing Stripe's `{CHECKOUT_SESSION_ID}` template. */
function withQuery(url, params) {
  const query = new URLSearchParams(params).toString();
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

/** Deployment hosts that serve this API, never the browser-facing checkout app. */
function apiDeploymentHosts() {
  return new Set(
    [env.API_PUBLIC_URL, process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL]
      .filter(Boolean)
      .map((host) => String(host).replace(/^https?:\/\//i, '').replace(/\/+$/, '').split('/')[0]),
  );
}

function hostOf(value) {
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

/**
 * Browser origin for the checkout success/cancel pages. Prefer a deployed
 * frontend from CLIENT_ORIGIN and never fall back to this API's deployment host.
 */
function resolveFrontendOrigin() {
  const apiHosts = apiDeploymentHosts();
  const candidates = env.CORS_ORIGINS.filter((origin) => origin && origin !== '*');
  const browserOrigins = candidates.filter((origin) => {
    const host = hostOf(origin);
    return Boolean(host) && !apiHosts.has(host);
  });
  const deployed = browserOrigins.find((origin) => !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(origin));
  return deployed || browserOrigins[0] || candidates[0] || 'http://localhost:5173';
}

function resolveCheckoutUrls(orderId) {
  const origin = resolveFrontendOrigin();
  const apiHosts = apiDeploymentHosts();
  // An explicitly configured return URL wins unless it points at this API's
  // deployment (a misconfiguration that would strand the buyer on the backend).
  const configuredSuccess = env.STRIPE_SUCCESS_URL && !apiHosts.has(hostOf(env.STRIPE_SUCCESS_URL))
    ? env.STRIPE_SUCCESS_URL
    : null;
  const configuredCancel = env.STRIPE_CANCEL_URL && !apiHosts.has(hostOf(env.STRIPE_CANCEL_URL))
    ? env.STRIPE_CANCEL_URL
    : null;

  const successBase = configuredSuccess || `${origin}/checkout/success`;
  // Stripe replaces this exact literal; URLSearchParams would percent-encode it.
  const successUrl = successBase.includes('{CHECKOUT_SESSION_ID}')
    ? successBase
    : `${successBase}${successBase.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`;

  return {
    successUrl,
    // The cancel page gets the order id so it can show the order's real state.
    cancelUrl: withQuery(configuredCancel || `${origin}/checkout/cancel`, { order_id: String(orderId) }),
  };
}

/**
 * Re-check the order's money against trusted values before charging:
 * line totals, the 10% commission / 90% seller split and the order total
 * must all agree, and every product must still be approved.
 */
async function assertTrustedOrderAmounts(order) {
  let subtotalCents = 0;
  let feeCents = 0;
  let sellerCents = 0;
  for (const item of order.items || []) {
    const lineCents = toCents(item.unitPrice) * item.quantity;
    const expectedFee = Math.round(lineCents * PLATFORM_COMMISSION_RATE);
    if (
      lineCents !== toCents(item.lineTotal) ||
      expectedFee !== toCents(item.platformFee) ||
      lineCents - expectedFee !== toCents(item.sellerShare)
    ) {
      throw ApiError.conflict('Order amounts are inconsistent; please create a new order');
    }
    subtotalCents += lineCents;
    feeCents += expectedFee;
    sellerCents += lineCents - expectedFee;
  }
  if (
    subtotalCents !== toCents(order.subtotal) ||
    subtotalCents !== toCents(order.total) ||
    feeCents !== toCents(order.platformFee) ||
    sellerCents !== toCents(order.sellerNet)
  ) {
    throw ApiError.conflict('Order amounts are inconsistent; please create a new order');
  }

  const productIds = (order.items || []).map((i) => i.productId);
  const products = await Product.find(
    { _id: { $in: productIds } },
    { _id: 1, title: 1, status: 1, price: 1, salePrice: 1, stock: 1 },
  ).lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));

  for (const item of order.items || []) {
    const product = productById.get(String(item.productId));
    if (!product || product.status !== 'approved') {
      throw ApiError.conflict('A product in this order is no longer available; please create a new order');
    }
    // Charge only the product's current database price. A seller price change
    // after the order was created must not be paid at the stale snapshot price.
    const currentPrice =
      product.salePrice !== null && product.salePrice !== undefined ? product.salePrice : product.price;
    if (toCents(currentPrice) !== toCents(item.unitPrice)) {
      throw ApiError.conflict(`The price of "${item.title}" has changed; please create a new order`);
    }
    if (product.stock !== null && product.stock !== undefined && item.quantity > product.stock) {
      throw ApiError.conflict(
        `Insufficient stock for "${item.title}" (only ${product.stock} left); please update your order`,
      );
    }
  }
}

/**
 * Create (or reuse) a Stripe Checkout Session for a pending order. Amounts
 * come only from the server-computed order. At most one open session exists
 * per order: an open one is returned again, an expired one is replaced.
 */
export async function createCheckoutSession({ orderId, buyerId }) {
  if (!mongoose.isValidObjectId(orderId)) throw ApiError.notFound('Order not found');
  const order = await Order.findById(orderId).lean();
  if (!order) throw ApiError.notFound('Order not found');

  if (String(order.buyerId) !== String(buyerId)) {
    throw ApiError.forbidden('You do not own this order');
  }
  // A failed order (declined card) may be retried with a new session.
  if (!['pending', 'failed'].includes(order.status)) {
    throw ApiError.conflict(`Order is already ${order.status}`);
  }
  if (order.total <= 0) {
    throw ApiError.badRequest('Zero-amount orders do not require Stripe checkout');
  }
  await assertTrustedOrderAmounts(order);

  // Per-order lock: concurrent checkout clicks cannot create two sessions.
  const now = new Date();
  const locked = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: { $in: ['pending', 'failed'] },
      $or: [{ checkoutLockUntil: null }, { checkoutLockUntil: { $lte: now } }],
    },
    { $set: { checkoutLockUntil: new Date(now.getTime() + CHECKOUT_LOCK_MS), status: 'pending' } },
    { returnDocument: 'after' },
  ).lean();
  if (!locked) throw ApiError.conflict('Checkout is already being prepared for this order; please retry shortly');

  try {
    const stripe = getStripeClient();
    const open = await Payment.findOne({ orderId: order._id, status: 'requires_payment' }).lean();
    if (open) {
      const reused = await reuseOpenSession(stripe, open);
      if (reused) return reused;
    }

    const attempt = await Payment.countDocuments({ orderId: order._id });
    const paymentId = new mongoose.Types.ObjectId();
    const { successUrl, cancelUrl } = resolveCheckoutUrls(order._id);
    const lineItems = order.items.map((item) => ({
      quantity: item.quantity,
      price_data: {
        currency: (order.currency || 'USD').toLowerCase(),
        unit_amount: toCents(item.unitPrice),
        product_data: {
          name: item.title,
          metadata: { productId: String(item.productId), sellerId: String(item.sellerId) },
        },
      },
    }));
    const metadata = { orderId: String(order._id), paymentId: String(paymentId), buyerId: String(order.buyerId) };

    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        line_items: lineItems,
        success_url: successUrl,
        cancel_url: cancelUrl,
        client_reference_id: String(order._id),
        customer_email: order.billingDetails?.email || undefined,
        expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS,
        metadata,
        payment_intent_data: { metadata },
      },
      // Retried network calls for the same attempt return the same session.
      { idempotencyKey: `checkout:${order._id}:${attempt + 1}` },
    );

    const expectedCents = toCents(order.total);
    if (typeof session.amount_total === 'number' && session.amount_total !== expectedCents) {
      await expireSessionQuietly(stripe, session.id);
      throw new ApiError(502, 'Payment provider returned an unexpected amount; checkout was cancelled');
    }

    const payment = await Payment.create({
      _id: paymentId,
      orderId: order._id,
      buyerId: order.buyerId,
      provider: 'stripe',
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
      amount: order.total,
      currency: order.currency || 'USD',
      status: 'requires_payment',
      commission: order.platformFee,
      checkoutUrl: session.url ?? null,
      checkoutExpiresAt: session.expires_at ? new Date(session.expires_at * 1000) : null,
    });
    await Order.updateOne({ _id: order._id }, { $set: { paymentId: payment._id } });

    return {
      paymentId: String(payment._id),
      sessionId: session.id,
      url: session.url,
      expiresAt: payment.checkoutExpiresAt,
      reused: false,
    };
  } finally {
    await Order.updateOne({ _id: order._id }, { $set: { checkoutLockUntil: null } });
  }
}

/** Return the open session if Stripe still has it open; otherwise retire the stale payment. */
async function reuseOpenSession(stripe, payment) {
  const stillValid = payment.checkoutExpiresAt && payment.checkoutExpiresAt.getTime() > Date.now() + 60_000;
  let session = null;
  if (stillValid && typeof stripe.checkout.sessions.retrieve === 'function') {
    session = await stripe.checkout.sessions.retrieve(payment.stripeCheckoutSessionId).catch(() => null);
  }
  if (session?.status === 'open' && session.url) {
    return {
      paymentId: String(payment._id),
      sessionId: session.id,
      url: session.url,
      expiresAt: payment.checkoutExpiresAt,
      reused: true,
    };
  }
  if (session?.status === 'complete') {
    // Paid but the webhook has not arrived yet: never open a second session.
    throw ApiError.conflict('Payment for this order is being confirmed; please wait a moment');
  }
  if (session?.status === 'open') await expireSessionQuietly(stripe, payment.stripeCheckoutSessionId);
  await Payment.updateOne({ _id: payment._id, status: 'requires_payment' }, { $set: { status: 'expired' } });
  return null;
}

async function expireSessionQuietly(stripe, sessionId) {
  if (typeof stripe.checkout?.sessions?.expire !== 'function') return;
  await stripe.checkout.sessions.expire(sessionId).catch((err) => {
    logger.warn({ sessionId, err: err?.message }, 'Could not expire Stripe Checkout Session');
  });
}

/* ------------------------------------------------------------------ webhooks */

/**
 * Verify the Stripe signature on the raw request body, then process each event
 * id exactly once. The event id is claimed in `stripe_events` first; if
 * processing throws, the claim is released so Stripe's retry can run it again.
 */
export async function handleStripeWebhook({ rawBody, signature }) {
  if (!signature || (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string')) {
    throw ApiError.badRequest('Missing Stripe signature or raw payload');
  }

  const stripe = getStripeClient();
  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, getStripeWebhookSecret());
  } catch {
    // Do not echo verification details back to the caller.
    throw ApiError.badRequest('Webhook signature verification failed');
  }

  const claim = await claimEvent(event);
  if (claim === 'duplicate') return { received: true, duplicate: true, eventId: event.id, type: event.type };
  if (claim === 'in_progress') {
    // A concurrent delivery is processing it; a non-2xx makes Stripe retry later.
    throw ApiError.conflict('Event is already being processed');
  }

  let result;
  try {
    result = await dispatchEvent(event);
  } catch (err) {
    await StripeEvent.deleteOne({ _id: event.id, status: 'processing' }).catch(() => {});
    throw err;
  }
  await StripeEvent.updateOne(
    { _id: event.id },
    {
      $set: {
        status: 'processed',
        outcome: result.reason || (result.ignored ? 'ignored' : result.duplicate ? 'duplicate' : 'processed'),
        needsReview: Boolean(result.needsReview),
      },
    },
  );
  return result;
}

/** @returns {Promise<'claimed'|'duplicate'|'in_progress'>} */
async function claimEvent(event) {
  // Events recorded by the previous Payment-only idempotency scheme.
  if (await Payment.exists({ stripeEventIds: event.id })) return 'duplicate';
  try {
    await StripeEvent.create({ _id: event.id, type: event.type });
    return 'claimed';
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
  const existing = await StripeEvent.findById(event.id).lean();
  if (existing?.status === 'processed') return 'duplicate';
  const staleBefore = new Date(Date.now() - STALE_EVENT_CLAIM_MS);
  const reclaimed = await StripeEvent.findOneAndUpdate(
    { _id: event.id, status: 'processing', updatedAt: { $lt: staleBefore } },
    { $set: { updatedAt: new Date() } },
  ).lean();
  return reclaimed ? 'claimed' : 'in_progress';
}

function dispatchEvent(event) {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return processCheckoutPaid(event);
    case 'checkout.session.async_payment_failed':
      return processCheckoutFailed(event);
    case 'checkout.session.expired':
      return processCheckoutExpired(event);
    case 'payment_intent.payment_failed':
      return processPaymentFailed(event);
    case 'charge.refunded':
      return processChargeRefunded(event);
    default:
      return { received: true, ignored: true, eventId: event.id, type: event.type };
  }
}

function recordEventOn(event) {
  return {
    $addToSet: { stripeEventIds: event.id },
    $push: { rawEvents: { $each: [{ eventId: event.id, type: event.type }], $slice: -20 } },
  };
}

/** Find our Payment for a Checkout Session: by session id, falling back to metadata. */
async function findPaymentForSession(session) {
  const bySession = await Payment.findOne({ stripeCheckoutSessionId: session.id }).lean();
  if (bySession) return bySession;
  const paymentId = session.metadata?.paymentId;
  if (paymentId && mongoose.isValidObjectId(paymentId)) {
    const byId = await Payment.findById(paymentId).lean();
    // Only trust the metadata link if it does not point at a different session.
    if (byId && (!byId.stripeCheckoutSessionId || byId.stripeCheckoutSessionId === session.id)) return byId;
  }
  return null;
}

/**
 * Successful payment. The order becomes paid only when: the session reports
 * `payment_status: paid`, the amount and currency match the order exactly, and
 * the order is still awaiting payment. Anything else is an orphaned payment
 * (see handleOrphanedPayment) and never fulfils an order.
 */
async function processCheckoutPaid(event) {
  const session = event.data.object;
  if (session.payment_status !== 'paid') {
    // e.g. delayed payment methods: wait for async_payment_succeeded.
    return { received: true, ignored: true, reason: 'payment_not_paid', eventId: event.id };
  }
  const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : null;
  const orderId = session.metadata?.orderId || session.client_reference_id;
  const order = orderId && mongoose.isValidObjectId(orderId) ? await Order.findById(orderId).lean() : null;
  let payment = await findPaymentForSession(session);

  if (!order) {
    return handleOrphanedPayment(event, { session, intentId, order: null, payment, reason: 'order_not_found' });
  }
  if (payment && String(payment.orderId) !== String(order._id)) {
    return handleOrphanedPayment(event, { session, intentId, order, payment, reason: 'payment_order_mismatch' });
  }

  const expectedCents = toCents(order.total);
  const currencyOk = String(session.currency || 'usd').toLowerCase() === String(order.currency || 'USD').toLowerCase();
  if (session.amount_total !== expectedCents || !currencyOk) {
    return handleOrphanedPayment(event, { session, intentId, order, payment, reason: 'amount_mismatch' });
  }

  if (order.status === 'paid' || order.status === 'fulfilled') {
    if (payment && String(order.paymentId) === String(payment._id)) {
      // Same payment delivered under a new event id: already fulfilled.
      return { received: true, duplicate: true, reason: 'already_fulfilled', eventId: event.id };
    }
    return handleOrphanedPayment(event, { session, intentId, order, payment, reason: 'order_already_paid' });
  }
  if (!['pending', 'failed'].includes(order.status)) {
    return handleOrphanedPayment(event, { session, intentId, order, payment, reason: `order_${order.status}` });
  }

  if (!payment) {
    // Our Payment record is missing (e.g. lost write after session creation): recreate it for audit.
    payment = (
      await Payment.create({
        orderId: order._id,
        buyerId: order.buyerId,
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId: intentId,
        amount: order.total,
        status: 'requires_payment',
        commission: order.platformFee,
        needsReview: true,
        reviewReason: 'Payment record was missing and was recreated from a verified Stripe webhook',
      }).catch(async (err) => {
        if (err?.code !== 11000) throw err;
        // Another open payment exists for this order; retire it in favour of the paid session.
        await Payment.updateMany({ orderId: order._id, status: 'requires_payment' }, { $set: { status: 'expired' } });
        return Payment.create({
          orderId: order._id,
          buyerId: order.buyerId,
          stripeCheckoutSessionId: session.id,
          stripePaymentIntentId: intentId,
          amount: order.total,
          status: 'requires_payment',
          commission: order.platformFee,
          needsReview: true,
          reviewReason: 'Payment record was missing and was recreated from a verified Stripe webhook',
        });
      })
    ).toObject();
  }

  try {
    return await runTransaction(async (dbSession) => {
      const entitlements = (order.items || []).map((item) => ({
        itemId: item._id,
        productId: item.productId,
        tokenVersion: 1,
        maxDownloads: 20,
        usedCount: 0,
        lastDownloadedAt: null,
        revoked: false,
      }));

      // The status guard makes fulfilment happen at most once, even across concurrent deliveries.
      const paidOrder = await Order.findOneAndUpdate(
        { _id: order._id, status: { $in: ['pending', 'failed'] } },
        {
          $set: {
            status: 'paid',
            paidAt: new Date(),
            paymentId: payment._id,
            'items.$[].status': 'paid',
            downloads: entitlements,
          },
        },
        { session: dbSession, returnDocument: 'after' },
      ).lean();
      if (!paidOrder) {
        return { received: true, duplicate: true, reason: 'already_fulfilled', eventId: event.id };
      }

      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: { status: 'succeeded', stripePaymentIntentId: intentId ?? payment.stripePaymentIntentId, failureMessage: '' },
          ...recordEventOn(event),
        },
        { session: dbSession },
      );
      // Any other session still open for this order can no longer be paid usefully.
      await Payment.updateMany(
        { orderId: order._id, status: 'requires_payment', _id: { $ne: payment._id } },
        { $set: { status: 'expired' } },
        { session: dbSession },
      );

      const sellerSoldCounts = new Map();
      for (const item of order.items || []) {
        // Validate and decrement finite stock inside the same transaction that
        // claims the order, so a paid order deducts each unit exactly once.
        const product = await Product.findById(item.productId, { stock: 1 }, { session: dbSession }).lean();
        if (!product) throw new StockShortageError(item.productId);
        if (product.stock !== null && product.stock !== undefined) {
          const decremented = await Product.updateOne(
            { _id: item.productId, stock: { $gte: item.quantity } },
            { $inc: { stock: -item.quantity } },
            { session: dbSession },
          );
          if (decremented.modifiedCount !== 1) throw new StockShortageError(item.productId);
        }
        await Product.updateOne(
          { _id: item.productId },
          { $inc: { 'stats.salesCount': item.quantity, 'stats.revenue': item.lineTotal } },
          { session: dbSession },
        );
        const sellerKey = String(item.sellerId);
        sellerSoldCounts.set(sellerKey, (sellerSoldCounts.get(sellerKey) || 0) + item.quantity);
      }
      await User.updateOne(
        { _id: order.buyerId },
        { $inc: { 'stats.totalOrders': 1, 'stats.totalSpent': order.total } },
        { session: dbSession },
      );
      for (const [sellerId, soldQty] of sellerSoldCounts.entries()) {
        await User.updateOne(
          { _id: new mongoose.Types.ObjectId(sellerId) },
          { $inc: { 'stats.totalSold': soldQty } },
          { session: dbSession },
        );
      }

      return { received: true, duplicate: false, orderId: String(order._id), eventId: event.id };
    });
  } catch (err) {
    if (err instanceof StockShortageError) {
      // The card was charged but the inventory race was lost. Never fulfil
      // without stock: record it for review and use the existing automatic
      // refund path so the buyer is made whole and Stripe stops retrying.
      logger.warn(
        { eventId: event.id, orderId: String(order._id), productId: err.productId },
        'Paid order could not be fulfilled because stock ran out',
      );
      return handleOrphanedPayment(event, {
        session,
        intentId,
        order,
        payment,
        reason: 'insufficient_stock',
      });
    }
    throw err;
  }
}

/**
 * Money was captured but cannot be applied to an order (order missing,
 * already paid by another session, cancelled/refunded, or the amount does not
 * match). The order is never changed. The payment is recorded for admin review
 * and, when the buyer was charged for something they will not receive (the
 * order is already paid or no longer purchasable), refunded automatically.
 */
async function handleOrphanedPayment(event, { session, intentId, order, payment, reason }) {
  logger.warn({ eventId: event.id, sessionId: session.id, reason }, 'Orphaned Stripe payment');
  const amount = fromCents(session.amount_total ?? 0);
  const autoRefund = order && reason !== 'amount_mismatch' && reason !== 'payment_order_mismatch' && intentId;

  if (!order) {
    // Nothing to attach a Payment to; the event ledger keeps it for admin follow-up.
    return { received: true, orphaned: true, needsReview: true, reason, eventId: event.id };
  }

  if (payment?.status === 'refunded' && payment.needsReview) {
    // Already handled (webhook and success-page sync can both see the same session).
    return { received: true, orphaned: true, duplicate: true, refunded: true, reason, eventId: event.id };
  }

  let record = payment;
  if (!record) {
    record = (
      await Payment.create({
        orderId: order._id,
        buyerId: order.buyerId,
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId: intentId,
        amount,
        status: 'succeeded',
        commission: 0,
        needsReview: true,
        reviewReason: `Orphaned payment: ${reason}`,
      })
    ).toObject();
  } else {
    await Payment.updateOne(
      { _id: record._id },
      {
        $set: {
          status: 'succeeded',
          stripePaymentIntentId: intentId ?? record.stripePaymentIntentId,
          needsReview: true,
          reviewReason: `Orphaned payment: ${reason}`,
        },
      },
    );
  }

  let refunded = false;
  if (autoRefund) {
    try {
      const refund = await getStripeClient().refunds.create(
        { payment_intent: intentId, reason: 'duplicate', metadata: { paymentId: String(record._id), orphan: reason } },
        { idempotencyKey: `orphan-refund:${session.id}` },
      );
      await Payment.updateOne(
        { _id: record._id },
        {
          $set: {
            status: 'refunded',
            refund: { amount, reason: `Automatic refund: ${reason}`, stripeRefundId: refund.id, refundedAt: new Date() },
            reviewReason: `Orphaned payment (${reason}) refunded automatically`,
          },
          $push: { refunds: { stripeRefundId: refund.id, amount, reason: `Automatic refund: ${reason}`, source: 'orphan' } },
        },
      );
      refunded = true;
    } catch (err) {
      logger.error({ eventId: event.id, err: err?.message }, 'Automatic refund of orphaned payment failed');
      await Payment.updateOne(
        { _id: record._id },
        { $set: { reviewReason: `Orphaned payment (${reason}); automatic refund failed — refund manually` } },
      );
    }
  }
  await Payment.updateOne({ _id: record._id }, recordEventOn(event));

  return {
    received: true,
    orphaned: true,
    needsReview: !refunded,
    refunded,
    reason,
    paymentId: String(record._id),
    eventId: event.id,
  };
}

/** Delayed payment method finally failed: the order is marked failed (a new checkout can still pay it). */
async function processCheckoutFailed(event) {
  const session = event.data.object;
  const payment = await findPaymentForSession(session);
  if (!payment) return { received: true, ignored: true, reason: 'payment_not_found', eventId: event.id };
  await Payment.updateOne(
    { _id: payment._id, status: 'requires_payment' },
    { $set: { status: 'failed', failureMessage: 'The payment could not be completed' } },
  );
  await Payment.updateOne({ _id: payment._id }, recordEventOn(event));
  await Order.updateOne({ _id: payment.orderId, status: 'pending' }, { $set: { status: 'failed' } });
  return { received: true, duplicate: false, eventId: event.id };
}

/** Checkout Session expired unpaid: retire the payment; the order stays pending so the buyer can retry. */
async function processCheckoutExpired(event) {
  const session = event.data.object;
  const payment = await findPaymentForSession(session);
  if (!payment) return { received: true, ignored: true, reason: 'payment_not_found', eventId: event.id };
  await Payment.updateOne({ _id: payment._id, status: 'requires_payment' }, { $set: { status: 'expired' } });
  await Payment.updateOne({ _id: payment._id }, recordEventOn(event));
  await Order.updateOne(
    { _id: payment.orderId, status: 'pending', paymentId: payment._id },
    { $set: { paymentId: null } },
  );
  return { received: true, duplicate: false, eventId: event.id };
}

/**
 * A charge attempt was declined. The order is marked failed and the decline
 * message kept for the buyer; it can still be paid later (the paid handler
 * accepts failed orders), so a retry inside the same Checkout Session works.
 */
async function processPaymentFailed(event) {
  const intent = event.data.object;
  const paymentId = intent.metadata?.paymentId;
  const filter =
    paymentId && mongoose.isValidObjectId(paymentId)
      ? { _id: new mongoose.Types.ObjectId(paymentId) }
      : { stripePaymentIntentId: intent.id };

  const payment = await Payment.findOne(filter).lean();
  if (!payment) return { received: true, ignored: true, reason: 'payment_not_found', eventId: event.id };

  const message = String(intent.last_payment_error?.message || 'The payment was declined').slice(0, 300);
  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: {
        status: payment.status === 'requires_payment' ? 'failed' : payment.status,
        stripePaymentIntentId: payment.stripePaymentIntentId ?? intent.id,
        failureMessage: message,
      },
      ...recordEventOn(event),
    },
  );
  await Order.updateOne({ _id: payment.orderId, status: 'pending' }, { $set: { status: 'failed' } });
  return { received: true, duplicate: false, eventId: event.id };
}

/* ------------------------------------------------------------------- refunds */

/** Apply a cumulative refunded amount (never decreasing) to the payment and its order. */
async function applyRefundTotal({ payment, refundedCents, dbSession, extraPaymentUpdate = {} }) {
  const totalCents = toCents(payment.amount);
  const cents = Math.min(totalCents, Math.max(refundedCents, toCents(payment.refund?.amount)));
  const fullRefund = cents >= totalCents;
  const status = fullRefund ? 'refunded' : 'partially_refunded';

  const { $set: extraSet = {}, ...extraOps } = extraPaymentUpdate;
  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: {
        status,
        refund: {
          amount: fromCents(cents),
          reason: extraSet['refund.reason'] ?? payment.refund?.reason ?? 'Stripe refund',
          stripeRefundId: extraSet['refund.stripeRefundId'] ?? payment.refund?.stripeRefundId ?? null,
          refundedAt: new Date(),
        },
      },
      ...extraOps,
    },
    { session: dbSession },
  );

  // Orphaned payments never paid the order; their refunds must not touch it.
  const order = await Order.findById(payment.orderId, { paymentId: 1, status: 1 }, { session: dbSession }).lean();
  if (!order || String(order.paymentId) !== String(payment._id)) return { fullRefund, cents };

  const orderUpdate = fullRefund
    ? {
        $set: {
          status: 'refunded',
          refundedAmount: fromCents(cents),
          'items.$[].status': 'refunded',
          'downloads.$[].revoked': true,
        },
        $inc: { 'downloads.$[].tokenVersion': 1 },
      }
    : { $set: { status: 'partially_refunded', refundedAmount: fromCents(cents) } };
  await Order.updateOne({ _id: payment.orderId }, orderUpdate, { session: dbSession });
  // Refunded sales leave best-selling / trending / profile totals.
  await syncStatsForOrder(payment.orderId, { session: dbSession });
  return { fullRefund, cents };
}

/** `charge.refunded` carries the cumulative refunded amount; out-of-order delivery never lowers it. */
async function processChargeRefunded(event) {
  const charge = event.data.object;
  const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : null;
  if (!intentId) return { received: true, ignored: true, reason: 'no_payment_intent', eventId: event.id };

  const payment = await Payment.findOne({ stripePaymentIntentId: intentId }).lean();
  if (!payment) return { received: true, ignored: true, reason: 'payment_not_found', eventId: event.id };

  const refundedCents = charge.amount_refunded ?? toCents(payment.amount);
  const previousCents = toCents(payment.refund?.amount);
  await runTransaction(async (dbSession) => {
    const extra = { ...recordEventOn(event) };
    if (refundedCents > previousCents) {
      extra.$push = {
        ...extra.$push,
        refunds: { amount: fromCents(refundedCents - previousCents), reason: 'Stripe refund webhook', source: 'webhook' },
      };
    }
    await applyRefundTotal({ payment, refundedCents, dbSession, extraPaymentUpdate: extra });
  });
  return { received: true, duplicate: false, eventId: event.id, refunded: true };
}

/* ---------------------------------------------------- checkout return (buyer) */

const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]{1,250}$/;

/**
 * If our record still waits for payment, ask Stripe for the session and apply
 * the same idempotent handlers the webhook uses, so the success page does not
 * depend on webhook timing. Stripe API failures leave the current state as is.
 */
async function syncPendingSession(payment) {
  if (payment.status !== 'requires_payment') return;
  const stripe = getStripeClient();
  if (typeof stripe.checkout?.sessions?.retrieve !== 'function') return;
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(payment.stripeCheckoutSessionId);
  } catch (err) {
    logger.warn({ paymentId: String(payment._id), err: err?.message }, 'Could not retrieve Checkout Session');
    return;
  }
  if (!session || session.id !== payment.stripeCheckoutSessionId) return;
  const event = (type) => ({ id: `sync_${session.id}_${type}`, type, data: { object: session } });
  if (session.status === 'complete' && session.payment_status === 'paid') {
    await processCheckoutPaid(event('checkout.session.completed'));
  } else if (session.status === 'expired') {
    await processCheckoutExpired(event('checkout.session.expired'));
  }
}

/**
 * GET /payments/session/:sessionId — what the checkout success/cancel page
 * shows. Buyer (or admin) only; Stripe identifiers are not returned.
 */
export async function getCheckoutSessionStatus({ sessionId, userId, isAdmin = false }) {
  if (!SESSION_ID_PATTERN.test(String(sessionId || ''))) throw ApiError.notFound('Checkout session not found');
  let payment = await Payment.findOne({ stripeCheckoutSessionId: sessionId }).lean();
  if (!payment) throw ApiError.notFound('Checkout session not found');
  if (!isAdmin && String(payment.buyerId) !== String(userId)) {
    throw ApiError.forbidden('You do not own this checkout session');
  }

  await syncPendingSession(payment);
  payment = await Payment.findById(payment._id).lean();
  const order = await Order.findById(payment.orderId).lean();

  const resumable =
    payment.status === 'requires_payment' &&
    payment.checkoutUrl &&
    payment.checkoutExpiresAt &&
    payment.checkoutExpiresAt.getTime() > Date.now();

  return {
    paymentId: String(payment._id),
    orderId: String(payment.orderId),
    orderNumber: order?.orderNumber ?? null,
    paymentStatus: payment.status,
    orderStatus: order?.status ?? null,
    // True only when this session is the one that paid the order.
    paidThisOrder: Boolean(order && String(order.paymentId) === String(payment._id) && order.paidAt),
    amount: payment.amount,
    currency: payment.currency ?? 'USD',
    subtotal: order?.subtotal ?? null,
    total: order?.total ?? null,
    refundedAmount: payment.refund?.amount ?? 0,
    failureMessage: payment.failureMessage || '',
    items: (order?.items || []).map((i) => ({
      id: String(i._id),
      title: i.title,
      unitPrice: i.unitPrice,
      lineTotal: i.lineTotal,
      quantity: i.quantity,
    })),
    paidAt: order?.paidAt ?? null,
    checkoutExpiresAt: payment.checkoutExpiresAt ?? null,
    checkoutUrl: resumable ? payment.checkoutUrl : null,
  };
}

export async function getRawPaymentById(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Payment.findById(id).lean();
}

/** Payment detail: full view for admins, reduced view for the owning buyer. */
export async function getPaymentById(id, { asAdmin = true } = {}) {
  const payment = await getRawPaymentById(id);
  if (!payment) throw ApiError.notFound('Payment not found');
  return asAdmin ? sanitizePayment(payment) : sanitizePaymentForBuyer(payment);
}

/**
 * Admin issues a full (default) or partial refund. A per-payment lock plus a
 * Stripe idempotency key derived from the refunded-so-far amount make double
 * clicks and concurrent requests unable to refund twice.
 */
export async function refundPayment({ id, amount, reason = 'Admin refund' }) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Payment not found');
  const existing = await Payment.findById(id).lean();
  if (!existing) throw ApiError.notFound('Payment not found');
  if (!['succeeded', 'partially_refunded'].includes(existing.status)) {
    throw ApiError.conflict(`Cannot refund a payment with status "${existing.status}"`);
  }
  if (amount !== undefined && Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
    throw ApiError.badRequest('Refund amount must have at most two decimal places');
  }

  const payment = await Payment.findOneAndUpdate(
    { _id: existing._id, status: { $in: ['succeeded', 'partially_refunded'] }, refundInProgress: { $ne: true } },
    { $set: { refundInProgress: true } },
    { returnDocument: 'after' },
  ).lean();
  if (!payment) throw ApiError.conflict('A refund for this payment is already in progress');

  try {
    const totalCents = toCents(payment.amount);
    const alreadyRefundedCents = toCents(payment.refund?.amount);
    const remainingCents = totalCents - alreadyRefundedCents;
    if (remainingCents <= 0) throw ApiError.conflict('Payment is already fully refunded');

    const refundCents = amount !== undefined ? toCents(amount) : remainingCents;
    if (refundCents <= 0 || refundCents > remainingCents) {
      throw ApiError.badRequest('Refund amount exceeds remaining refundable balance');
    }
    if (!payment.stripePaymentIntentId) {
      throw ApiError.conflict('Payment has no Stripe payment intent to refund');
    }

    const stripeRefund = await getStripeClient().refunds.create(
      {
        payment_intent: payment.stripePaymentIntentId,
        amount: refundCents,
        reason: 'requested_by_customer',
        metadata: { paymentId: String(payment._id), orderId: String(payment.orderId) },
      },
      { idempotencyKey: `refund:${payment._id}:${alreadyRefundedCents}:${refundCents}` },
    );

    await runTransaction(async (dbSession) => {
      await applyRefundTotal({
        payment,
        refundedCents: alreadyRefundedCents + refundCents,
        dbSession,
        extraPaymentUpdate: {
          $set: { 'refund.reason': reason, 'refund.stripeRefundId': stripeRefund.id },
          $push: { refunds: { stripeRefundId: stripeRefund.id, amount: fromCents(refundCents), reason, source: 'admin' } },
        },
      });
    });
  } finally {
    await Payment.updateOne({ _id: payment._id }, { $set: { refundInProgress: false } });
  }

  return sanitizePayment(await Payment.findById(payment._id).lean());
}
