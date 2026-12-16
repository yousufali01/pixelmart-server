import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { getStripeClient, getStripeWebhookSecret } from '../config/stripe.js';
import { Order } from '../models/Order.js';
import { Payment } from '../models/Payment.js';
import { Product } from '../models/Product.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { runTransaction } from '../utils/transaction.js';

export function sanitizePayment(doc) {
  return {
    id: String(doc._id),
    orderId: String(doc.orderId),
    buyerId: String(doc.buyerId),
    provider: doc.provider,
    stripeCheckoutSessionId: doc.stripeCheckoutSessionId,
    stripePaymentIntentId: doc.stripePaymentIntentId ?? null,
    amount: doc.amount,
    currency: doc.currency ?? 'USD',
    status: doc.status,
    commission: doc.commission,
    refund: doc.refund ?? null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

function resolveCheckoutUrls() {
  const origin = env.CORS_ORIGINS[0] || 'http://localhost:5173';
  return {
    successUrl: env.STRIPE_SUCCESS_URL || `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: env.STRIPE_CANCEL_URL || `${origin}/checkout/cancel`,
  };
}

/**
 * Create a Stripe Checkout Session strictly from server-computed Order totals.
 * Never trusts client amounts or payment status.
 */
export async function createCheckoutSession({ orderId, buyerId }) {
  if (!mongoose.isValidObjectId(orderId)) throw ApiError.notFound('Order not found');
  const order = await Order.findById(orderId).lean();
  if (!order) throw ApiError.notFound('Order not found');

  if (String(order.buyerId) !== String(buyerId)) {
    throw ApiError.forbidden('You do not own this order');
  }
  if (order.status !== 'pending') {
    throw ApiError.conflict(`Order is already ${order.status}`);
  }
  if (order.total <= 0) {
    throw ApiError.badRequest('Zero-amount orders do not require Stripe checkout');
  }

  const stripe = getStripeClient();
  const paymentId = new mongoose.Types.ObjectId();
  const { successUrl, cancelUrl } = resolveCheckoutUrls();

  const lineItems = order.items.map((item) => ({
    quantity: item.quantity,
    price_data: {
      currency: (order.currency || 'USD').toLowerCase(),
      unit_amount: Math.round(item.unitPrice * 100),
      product_data: {
        name: item.title,
        metadata: { productId: String(item.productId), sellerId: String(item.sellerId) },
      },
    },
  }));

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: lineItems,
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: String(order._id),
    customer_email: order.billingDetails?.email || undefined,
    metadata: {
      orderId: String(order._id),
      paymentId: String(paymentId),
      buyerId: String(order.buyerId),
    },
  });

  const [payment] = await Payment.create([
    {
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
    },
  ]);

  await Order.updateOne({ _id: order._id }, { $set: { paymentId: payment._id } });

  return {
    paymentId: String(payment._id),
    sessionId: session.id,
    url: session.url,
  };
}

/**
 * Verify Stripe webhook signature on the raw request buffer and handle events
 * idempotently (duplicate `event.id` deliveries are safe no-ops).
 */
export async function handleStripeWebhook({ rawBody, signature }) {
  if (!signature || (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string')) {
    throw ApiError.badRequest('Missing Stripe signature or raw payload');
  }

  const stripe = getStripeClient();
  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, getStripeWebhookSecret());
  } catch (err) {
    throw ApiError.badRequest(`Webhook signature verification failed: ${err.message}`);
  }

  if (await Payment.exists({ stripeEventIds: event.id })) {
    return { received: true, duplicate: true, eventId: event.id, type: event.type };
  }

  if (event.type === 'checkout.session.completed') {
    return processCheckoutCompleted(event);
  }
  if (event.type === 'payment_intent.payment_failed') {
    return processPaymentFailed(event);
  }
  if (event.type === 'charge.refunded') {
    return processChargeRefunded(event);
  }

  return { received: true, ignored: true, eventId: event.id, type: event.type };
}

async function processCheckoutCompleted(event) {
  const session = event.data.object;
  if (session.payment_status && session.payment_status !== 'paid') {
    return { received: true, ignored: true, reason: 'payment_not_paid', eventId: event.id };
  }

  const orderId = session.metadata?.orderId || session.client_reference_id;
  if (!orderId || !mongoose.isValidObjectId(orderId)) {
    return { received: true, ignored: true, reason: 'missing_order_id', eventId: event.id };
  }

  const paymentQuery = session.metadata?.paymentId && mongoose.isValidObjectId(session.metadata.paymentId)
    ? { _id: new mongoose.Types.ObjectId(session.metadata.paymentId) }
    : { stripeCheckoutSessionId: session.id };

  const result = await runTransaction(async (dbSession) => {
    const payment = await Payment.findOne(paymentQuery, null, { session: dbSession }).lean();
    const order = await Order.findById(orderId, null, { session: dbSession }).lean();
    if (!order || !payment) {
      return { received: true, ignored: true, reason: 'order_or_payment_not_found', eventId: event.id };
    }

    if ((payment.stripeEventIds || []).includes(event.id)) {
      return { received: true, duplicate: true, eventId: event.id, type: event.type };
    }

    const expectedCents = Math.round(order.total * 100);
    if (typeof session.amount_total === 'number' && session.amount_total !== expectedCents) {
      throw ApiError.badRequest(
        `Paid amount mismatch: expected ${expectedCents} cents, got ${session.amount_total}`,
      );
    }

    const entitlements = (order.items || []).map((item) => ({
      itemId: item._id,
      productId: item.productId,
      tokenVersion: 1,
      maxDownloads: 20,
      usedCount: 0,
      lastDownloadedAt: null,
      revoked: false,
    }));

    const paidOrder = await Order.findOneAndUpdate(
      { _id: order._id, status: 'pending' },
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

    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: 'succeeded',
          stripePaymentIntentId:
            typeof session.payment_intent === 'string' ? session.payment_intent : payment.stripePaymentIntentId,
        },
        $addToSet: { stripeEventIds: event.id },
        $push: { rawEvents: { $each: [{ eventId: event.id, type: event.type }], $slice: -20 } },
      },
      { session: dbSession },
    );

    if (!paidOrder) {
      return { received: true, duplicate: true, eventId: event.id, type: event.type };
    }

    // Update product and user denormalized stats once per paid order.
    const sellerSoldCounts = new Map();
    for (const item of order.items || []) {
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

  return result;
}

async function processPaymentFailed(event) {
  const intent = event.data.object;
  const filter = intent.metadata?.paymentId && mongoose.isValidObjectId(intent.metadata.paymentId)
    ? { _id: new mongoose.Types.ObjectId(intent.metadata.paymentId) }
    : { stripePaymentIntentId: intent.id };

  const payment = await Payment.findOne(filter).lean();
  if (!payment) return { received: true, ignored: true, eventId: event.id };
  if ((payment.stripeEventIds || []).includes(event.id)) {
    return { received: true, duplicate: true, eventId: event.id };
  }

  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: { status: payment.status === 'requires_payment' ? 'failed' : payment.status },
      $addToSet: { stripeEventIds: event.id },
      $push: { rawEvents: { $each: [{ eventId: event.id, type: event.type }], $slice: -20 } },
    },
  );
  await Order.updateOne({ _id: payment.orderId, status: 'pending' }, { $set: { status: 'failed' } });
  return { received: true, duplicate: false, eventId: event.id };
}

async function processChargeRefunded(event) {
  const charge = event.data.object;
  const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : null;
  if (!paymentIntentId) return { received: true, ignored: true, eventId: event.id };

  const payment = await Payment.findOne({ stripePaymentIntentId: paymentIntentId }).lean();
  if (!payment) return { received: true, ignored: true, eventId: event.id };
  if ((payment.stripeEventIds || []).includes(event.id)) {
    return { received: true, duplicate: true, eventId: event.id };
  }

  const refundedCents = charge.amount_refunded ?? Math.round(payment.amount * 100);
  const fullRefund = refundedCents >= Math.round(payment.amount * 100);
  const nextPaymentStatus = fullRefund ? 'refunded' : 'partially_refunded';
  const nextOrderStatus = fullRefund ? 'refunded' : 'partially_refunded';

  await runTransaction(async (dbSession) => {
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: nextPaymentStatus,
          refund: {
            amount: refundedCents / 100,
            reason: payment.refund?.reason || 'Stripe refund webhook',
            stripeRefundId: payment.refund?.stripeRefundId || null,
            refundedAt: new Date(),
          },
        },
        $addToSet: { stripeEventIds: event.id },
        $push: { rawEvents: { $each: [{ eventId: event.id, type: event.type }], $slice: -20 } },
      },
      { session: dbSession },
    );

    const orderUpdate = fullRefund
      ? {
          $set: {
            status: nextOrderStatus,
            'items.$[].status': 'refunded',
            'downloads.$[].revoked': true,
          },
          $inc: { 'downloads.$[].tokenVersion': 1 },
        }
      : { $set: { status: nextOrderStatus } };

    await Order.updateOne({ _id: payment.orderId }, orderUpdate, { session: dbSession });
  });

  return { received: true, duplicate: false, eventId: event.id, refunded: true };
}

export async function getRawPaymentById(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Payment.findById(id).lean();
}

export async function getPaymentById(id) {
  const payment = await getRawPaymentById(id);
  if (!payment) throw ApiError.notFound('Payment not found');
  return sanitizePayment(payment);
}

/** Admin issues a full or partial Stripe refund and revokes downloads on full refund. */
export async function refundPayment({ id, amount, reason = 'Admin refund' }) {
  const payment = await getRawPaymentById(id);
  if (!payment) throw ApiError.notFound('Payment not found');
  if (!['succeeded', 'partially_refunded'].includes(payment.status)) {
    throw ApiError.conflict(`Cannot refund a payment with status "${payment.status}"`);
  }

  const totalCents = Math.round(payment.amount * 100);
  const alreadyRefundedCents = Math.round((payment.refund?.amount || 0) * 100);
  const remainingCents = totalCents - alreadyRefundedCents;
  if (remainingCents <= 0) throw ApiError.conflict('Payment is already fully refunded');

  const refundCents = amount !== undefined ? Math.round(amount * 100) : remainingCents;
  if (refundCents <= 0 || refundCents > remainingCents) {
    throw ApiError.badRequest('Refund amount exceeds remaining refundable balance');
  }

  const stripe = getStripeClient();
  const stripeRefund = await stripe.refunds.create({
    payment_intent: payment.stripePaymentIntentId || undefined,
    amount: refundCents,
    reason: 'requested_by_customer',
  });

  const newRefundedTotalCents = alreadyRefundedCents + refundCents;
  const fullRefund = newRefundedTotalCents >= totalCents;
  const nextStatus = fullRefund ? 'refunded' : 'partially_refunded';

  const updatedPayment = await runTransaction(async (dbSession) => {
    const updated = await Payment.findByIdAndUpdate(
      payment._id,
      {
        $set: {
          status: nextStatus,
          refund: {
            amount: newRefundedTotalCents / 100,
            reason,
            stripeRefundId: stripeRefund.id,
            refundedAt: new Date(),
          },
        },
      },
      { session: dbSession, returnDocument: 'after' },
    ).lean();

    const orderUpdate = fullRefund
      ? {
          $set: {
            status: 'refunded',
            'items.$[].status': 'refunded',
            'downloads.$[].revoked': true,
          },
          $inc: { 'downloads.$[].tokenVersion': 1 },
        }
      : { $set: { status: 'partially_refunded' } };

    await Order.updateOne({ _id: payment.orderId }, orderUpdate, { session: dbSession });
    return updated;
  });

  return sanitizePayment(updatedPayment);
}
