import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import Stripe from 'stripe';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';
import { env } from '../src/config/env.js';
import { setStripeClient } from '../src/config/stripe.js';
import { Order } from '../src/models/Order.js';
import { Payment } from '../src/models/Payment.js';
import { Product } from '../src/models/Product.js';
import { StripeEvent } from '../src/models/StripeEvent.js';

/**
 * Stripe payment processing in test mode. Webhook payloads are signed with the
 * real Stripe SDK (test secret), so signature verification is real; Stripe API
 * calls (sessions, refunds) go to an in-memory fake instead of the network.
 * No live credentials are used.
 */

const WEBHOOK_SECRET = 'whsec_test_pixelmart_payments_0123456789';
const stripeCrypto = new Stripe('sk_test_signature_only_not_a_real_key');

let replSet;
let app;
let buyer;
let otherBuyer;
let seller;
let admin;
let product;
let savedEnv;

// ---- in-memory Stripe fake ----------------------------------------------------
const fake = { sessions: new Map(), refunds: [], createCalls: 0, idempotency: new Map(), failRefund: false };
const fakeStripe = {
  webhooks: stripeCrypto.webhooks,
  checkout: {
    sessions: {
      async create(params, opts = {}) {
        if (opts.idempotencyKey && fake.idempotency.has(opts.idempotencyKey)) {
          return fake.idempotency.get(opts.idempotencyKey);
        }
        fake.createCalls += 1;
        fake.lastCreateParams = params;
        const id = `cs_test_${fake.createCalls}_${Math.random().toString(36).slice(2, 8)}`;
        const amount = params.line_items.reduce((sum, li) => sum + li.price_data.unit_amount * li.quantity, 0);
        const session = {
          id,
          url: `https://checkout.stripe.com/c/pay/${id}`,
          status: 'open',
          amount_total: amount,
          currency: 'usd',
          payment_intent: `pi_test_${fake.createCalls}`,
          expires_at: params.expires_at,
          metadata: params.metadata,
          client_reference_id: params.client_reference_id,
        };
        fake.sessions.set(id, session);
        if (opts.idempotencyKey) fake.idempotency.set(opts.idempotencyKey, session);
        return session;
      },
      async retrieve(id) {
        const s = fake.sessions.get(id);
        if (!s) throw new Error('No such checkout.session');
        return s;
      },
      async expire(id) {
        const s = fake.sessions.get(id);
        if (s) s.status = 'expired';
        return s;
      },
    },
  },
  refunds: {
    async create(params, opts = {}) {
      if (fake.failRefund) throw new Error('Stripe unavailable');
      const existing = fake.refunds.find((r) => r.key && r.key === opts.idempotencyKey);
      if (existing) return existing;
      const refund = { id: `re_test_${fake.refunds.length + 1}`, amount: params.amount ?? null, key: opts.idempotencyKey, params };
      fake.refunds.push(refund);
      return refund;
    },
  },
};

// ---- helpers -------------------------------------------------------------------
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
let eventSeq = 0;

async function loginAs(email) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

function signedEvent(type, object, id = `evt_test_${++eventSeq}`) {
  const payload = JSON.stringify({ id, object: 'event', type, data: { object } });
  const signature = stripeCrypto.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { id, payload, signature };
}

function sendWebhook(evt) {
  return request(app)
    .post('/api/v1/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', evt.signature)
    .send(evt.payload);
}

async function createOrder(user = buyer, quantity = 1) {
  const res = await request(app)
    .post('/api/v1/orders')
    .set(bearer(user.token))
    .send({ items: [{ productId: product.id, quantity }] });
  expect(res.status).toBe(201);
  return res.body.data;
}

async function checkout(orderId, user = buyer) {
  return request(app).post('/api/v1/payments/checkout').set(bearer(user.token)).send({ orderId });
}

/** Stripe's checkout.session.completed object for a session we created. */
function completedSession(sessionId, overrides = {}) {
  const s = fake.sessions.get(sessionId);
  return { ...s, object: 'checkout.session', status: 'complete', payment_status: 'paid', ...overrides };
}

async function payOrder(order) {
  const co = await checkout(order.id);
  expect(co.status).toBe(200);
  const evt = signedEvent('checkout.session.completed', completedSession(co.body.data.sessionId));
  const res = await sendWebhook(evt);
  expect(res.status).toBe(200);
  return { sessionId: co.body.data.sessionId, paymentId: co.body.data.paymentId, event: evt };
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  savedEnv = { STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET };
  env.STRIPE_SECRET_KEY = 'sk_test_fake_never_used_for_network';
  env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  setStripeClient(fakeStripe);

  buyer = await loginAs('buyer@pixelmart.dev');
  seller = await loginAs('seller@pixelmart.dev');
  admin = await loginAs('admin@pixelmart.dev');
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Other Payer', email: 'other.payer@example.com', password: 'Str0ng!Passw0rd' });
  expect(reg.status).toBe(201);
  otherBuyer = { token: reg.body.data.accessToken, user: reg.body.data.user };

  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(seller.token))
    .send({
      title: 'Payments Test Template',
      description: 'A Next.js SaaS starter used to test Stripe payments end to end.',
      category: '3d-icons',
      tags: ['saas'],
      price: 49.99,
      files: [{ fileName: 'starter.zip', storageKey: `private/sellers/${seller.user.id}/starter.zip`, sizeBytes: 4096 }],
    });
  expect(created.status).toBe(201);
  const approved = await request(app).post(`/api/v1/admin/products/${created.body.data.id}/approve`).set(bearer(admin.token)).send({});
  expect(approved.status).toBe(200);
  product = approved.body.data;
}, 180_000);

beforeEach(() => {
  fake.failRefund = false;
});

afterAll(async () => {
  setStripeClient(null);
  Object.assign(env, savedEnv);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

// ---- tests -----------------------------------------------------------------------
describe('Checkout initiation', () => {
  it('is created by the backend from trusted order amounts, owner-only', async () => {
    const order = await createOrder(buyer, 2);
    // Server-side prices and the 10/90 split, regardless of anything the client sends
    expect(order.subtotal).toBe(99.98);
    expect(order.total).toBe(99.98);
    expect(order.platformFee).toBe(10);
    expect(order.sellerNet).toBe(89.98);
    expect(order.items[0]).toMatchObject({ unitPrice: 49.99, lineTotal: 99.98, platformFee: 10, sellerShare: 89.98 });

    expect((await request(app).post('/api/v1/payments/checkout').send({ orderId: order.id })).status).toBe(401);
    expect((await checkout(order.id, otherBuyer)).status).toBe(403);

    const res = await checkout(order.id);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ reused: false, url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//) });
    expect(fake.sessions.get(res.body.data.sessionId).amount_total).toBe(9998);

    const payment = await Payment.findById(res.body.data.paymentId).lean();
    expect(payment).toMatchObject({ status: 'requires_payment', amount: 99.98, commission: 10 });
  });

  it('refuses tampered order amounts and unavailable products', async () => {
    const order = await createOrder();
    await Order.updateOne({ _id: order.id }, { $set: { total: 1, subtotal: 1 } });
    expect((await checkout(order.id)).status).toBe(409);

    const order2 = await createOrder();
    await Product.updateOne({ _id: product.id }, { $set: { status: 'archived' } });
    try {
      expect((await checkout(order2.id)).status).toBe(409);
    } finally {
      await Product.updateOne({ _id: product.id }, { $set: { status: 'approved' } });
    }
  });

  it('never creates two open sessions for the same pending order', async () => {
    const order = await createOrder();
    const before = fake.createCalls;
    const first = await checkout(order.id);
    const again = await checkout(order.id);
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ sessionId: first.body.data.sessionId, reused: true });

    // Concurrent clicks: one session, the other request reuses it or is told to retry
    const order2 = await createOrder();
    const results = await Promise.all([checkout(order2.id), checkout(order2.id), checkout(order2.id)]);
    for (const r of results) expect([200, 409]).toContain(r.status);
    expect(await Payment.countDocuments({ orderId: order2.id, status: 'requires_payment' })).toBe(1);
    expect(fake.createCalls - before).toBe(2);
  });
});

describe('Webhook verification', () => {
  it('rejects unsigned, wrongly signed and tampered payloads without changing anything', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    const evt = signedEvent('checkout.session.completed', completedSession(co.body.data.sessionId));

    const unsigned = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').send(evt.payload);
    expect(unsigned.status).toBe(400);

    const wrongSecret = stripeCrypto.webhooks.generateTestHeaderString({ payload: evt.payload, secret: 'whsec_not_ours' });
    expect((await sendWebhook({ ...evt, signature: wrongSecret })).status).toBe(400);

    const tampered = evt.payload.replace('"payment_status":"paid"', '"payment_status":"paid","x":1');
    const res = await sendWebhook({ ...evt, payload: tampered });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Webhook signature verification failed');

    expect((await Order.findById(order.id).lean()).status).toBe('pending');
    expect(await StripeEvent.exists({ _id: evt.id })).toBeNull();
  });
});

describe('Successful payment', () => {
  it('marks the order paid only after a verified, amount-matching checkout.session.completed', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);

    // payment_status other than paid (e.g. delayed method) does not fulfil
    const unpaid = await sendWebhook(signedEvent('checkout.session.completed', completedSession(co.body.data.sessionId, { payment_status: 'unpaid' })));
    expect(unpaid.body.data).toMatchObject({ ignored: true, reason: 'payment_not_paid' });
    expect((await Order.findById(order.id).lean()).status).toBe('pending');

    const res = await sendWebhook(signedEvent('checkout.session.completed', completedSession(co.body.data.sessionId)));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ duplicate: false, orderId: order.id });

    const paid = await Order.findById(order.id).lean();
    expect(paid.status).toBe('paid');
    expect(paid.downloads).toHaveLength(1);
    expect(paid.items[0].status).toBe('paid');
    const payment = await Payment.findById(co.body.data.paymentId).lean();
    expect(payment.status).toBe('succeeded');
    expect(payment.stripePaymentIntentId).toMatch(/^pi_test_/);

    // Buyer view hides Stripe identifiers; admin view has them
    const mine = await request(app).get(`/api/v1/payments/${payment._id}`).set(bearer(buyer.token));
    expect(mine.status).toBe(200);
    expect(mine.body.data).not.toHaveProperty('stripePaymentIntentId');
    expect(mine.body.data).not.toHaveProperty('stripeCheckoutSessionId');
    expect(JSON.stringify(mine.body)).not.toMatch(/pi_test_|cs_test_|checkout\.stripe\.com/);
    expect((await request(app).get(`/api/v1/payments/${payment._id}`).set(bearer(otherBuyer.token))).status).toBe(403);
    const asAdmin = await request(app).get(`/api/v1/payments/${payment._id}`).set(bearer(admin.token));
    // Admins get masked references only, never the full Stripe ids
    expect(asAdmin.body.data.paymentIntentRef).toBe(`pi_…${payment.stripePaymentIntentId.slice(-4)}`);
    expect(JSON.stringify(asAdmin.body)).not.toContain(payment.stripePaymentIntentId);
    expect(asAdmin.body.data).not.toHaveProperty('rawEvents');
    expect(asAdmin.body.data).not.toHaveProperty('checkoutUrl');

    // A paid order cannot start another checkout
    expect((await checkout(order.id)).status).toBe(409);
  });

  it('does not fulfil when the paid amount does not match the order', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    const res = await sendWebhook(signedEvent('checkout.session.completed', completedSession(co.body.data.sessionId, { amount_total: 100 })));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ orphaned: true, needsReview: true, reason: 'amount_mismatch' });
    expect((await Order.findById(order.id).lean()).status).toBe('pending');
    expect(await Payment.findById(co.body.data.paymentId).lean()).toMatchObject({ needsReview: true });
  });
});

describe('Duplicate webhooks', () => {
  it('processes an event id once and fulfils an order once, even for a re-sent session', async () => {
    const order = await createOrder();
    const { sessionId, event } = await payOrder(order);
    const statsAfterFirst = (await Product.findById(product.id).lean()).stats.salesCount;

    const dup = await sendWebhook(event);
    expect(dup.status).toBe(200);
    expect(dup.body.data).toMatchObject({ duplicate: true, eventId: event.id });

    // Same session, new event id (Stripe can emit both completed and async_payment_succeeded)
    const again = await sendWebhook(signedEvent('checkout.session.async_payment_succeeded', completedSession(sessionId)));
    expect(again.body.data).toMatchObject({ duplicate: true, reason: 'already_fulfilled' });

    // Concurrent duplicate deliveries
    const order2 = await createOrder();
    const co2 = await checkout(order2.id);
    const evt2 = signedEvent('checkout.session.completed', completedSession(co2.body.data.sessionId));
    const results = await Promise.all([sendWebhook(evt2), sendWebhook(evt2), sendWebhook(evt2)]);
    for (const r of results) expect([200, 409]).toContain(r.status);
    expect(results.filter((r) => r.status === 200 && r.body.data.duplicate === false)).toHaveLength(1);

    expect((await Product.findById(product.id).lean()).stats.salesCount).toBe(statsAfterFirst + 1);
    expect(await StripeEvent.countDocuments({ _id: evt2.id })).toBe(1);
  });
});

describe('Failed payment', () => {
  it('records the decline, marks the order failed, and still lets the buyer pay', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    const res = await sendWebhook(
      signedEvent('payment_intent.payment_failed', {
        id: fake.sessions.get(co.body.data.sessionId).payment_intent,
        object: 'payment_intent',
        metadata: { paymentId: co.body.data.paymentId },
        last_payment_error: { message: 'Your card was declined.', payment_method: { card: { last4: '0002' } } },
      }),
    );
    expect(res.status).toBe(200);
    expect((await Order.findById(order.id).lean()).status).toBe('failed');
    const failed = await Payment.findById(co.body.data.paymentId).lean();
    expect(failed).toMatchObject({ status: 'failed', failureMessage: 'Your card was declined.' });
    expect(JSON.stringify(failed)).not.toContain('0002');
    expect(await Order.exists({ _id: order.id, downloads: { $size: 0 } })).toBeTruthy();

    // A later successful payment (retry) fulfils it
    const retry = await checkout(order.id);
    expect(retry.status).toBe(200);
    expect(retry.body.data.sessionId).not.toBe(co.body.data.sessionId);
    await sendWebhook(signedEvent('checkout.session.completed', completedSession(retry.body.data.sessionId)));
    expect((await Order.findById(order.id).lean()).status).toBe('paid');
  });

  it('async_payment_failed marks the payment and order failed', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    await sendWebhook(signedEvent('checkout.session.async_payment_failed', completedSession(co.body.data.sessionId, { payment_status: 'unpaid' })));
    expect((await Order.findById(order.id).lean()).status).toBe('failed');
    expect((await Payment.findById(co.body.data.paymentId).lean()).status).toBe('failed');
  });
});

describe('Expired checkout', () => {
  it('retires the expired session and lets the buyer start a new one', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    fake.sessions.get(co.body.data.sessionId).status = 'expired';
    const res = await sendWebhook(signedEvent('checkout.session.expired', { ...fake.sessions.get(co.body.data.sessionId), object: 'checkout.session' }));
    expect(res.status).toBe(200);

    expect((await Payment.findById(co.body.data.paymentId).lean()).status).toBe('expired');
    const pending = await Order.findById(order.id).lean();
    expect(pending.status).toBe('pending');
    expect(pending.paymentId).toBeNull();

    const fresh = await checkout(order.id);
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.reused).toBe(false);
    expect(fresh.body.data.sessionId).not.toBe(co.body.data.sessionId);
  });

  it('replaces a session Stripe reports as expired even before the webhook arrives', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    fake.sessions.get(co.body.data.sessionId).status = 'expired';
    const next = await checkout(order.id);
    expect(next.body.data.reused).toBe(false);
    expect((await Payment.findById(co.body.data.paymentId).lean()).status).toBe('expired');
  });
});

describe('Refunds', () => {
  it('supports partial then full refunds, revokes downloads, and blocks duplicates', async () => {
    const order = await createOrder(buyer, 2); // 99.98
    const { paymentId } = await payOrder(order);
    const refund = (body) => request(app).post(`/api/v1/admin/payments/${paymentId}/refund`).set(bearer(admin.token)).send(body);

    expect((await request(app).post(`/api/v1/admin/payments/${paymentId}/refund`).set(bearer(buyer.token)).send({})).status).toBe(403);
    expect((await refund({ amount: 200 })).status).toBe(400);
    expect((await refund({ amount: 10.005 })).status).toBe(400);

    const partial = await refund({ amount: 29.98, reason: 'One license unused' });
    expect(partial.status).toBe(200);
    expect(partial.body.data).toMatchObject({ status: 'partially_refunded', refund: { amount: 29.98 } });
    let o = await Order.findById(order.id).lean();
    expect(o).toMatchObject({ status: 'partially_refunded', refundedAmount: 29.98 });
    expect(o.downloads[0].revoked).toBe(false);

    // Stripe's charge.refunded webhook for the same refund changes nothing
    const pi = (await Payment.findById(paymentId).lean()).stripePaymentIntentId;
    await sendWebhook(signedEvent('charge.refunded', { id: 'ch_test_1', object: 'charge', payment_intent: pi, amount_refunded: 2998 }));
    expect((await Payment.findById(paymentId).lean()).refund.amount).toBe(29.98);

    // Concurrent full-refund clicks: Stripe is called once
    const before = fake.refunds.length;
    const results = await Promise.all([refund({}), refund({}), refund({})]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect(r.status).toBe(409);
    expect(fake.refunds.length - before).toBe(1);
    expect(fake.refunds.at(-1).amount).toBe(7000);

    o = await Order.findById(order.id).lean();
    expect(o).toMatchObject({ status: 'refunded', refundedAmount: 99.98 });
    expect(o.downloads.every((d) => d.revoked)).toBe(true);
    const p = await Payment.findById(paymentId).lean();
    expect(p.status).toBe('refunded');
    expect(p.refunds.map((r) => r.amount)).toEqual([29.98, 70]);
    expect(p.refundInProgress).toBe(false);

    expect((await refund({})).status).toBe(409);
    // A stale, lower charge.refunded arriving late never lowers the refunded total
    await sendWebhook(signedEvent('charge.refunded', { id: 'ch_test_1', object: 'charge', payment_intent: pi, amount_refunded: 2998 }));
    expect((await Order.findById(order.id).lean()).status).toBe('refunded');
  });

  it('applies refunds made in the Stripe Dashboard via charge.refunded', async () => {
    const order = await createOrder();
    const { paymentId } = await payOrder(order);
    const pi = (await Payment.findById(paymentId).lean()).stripePaymentIntentId;
    await sendWebhook(signedEvent('charge.refunded', { id: 'ch_test_2', object: 'charge', payment_intent: pi, amount_refunded: 1000 }));
    expect(await Order.findById(order.id).lean()).toMatchObject({ status: 'partially_refunded', refundedAmount: 10 });
    await sendWebhook(signedEvent('charge.refunded', { id: 'ch_test_2', object: 'charge', payment_intent: pi, amount_refunded: 4999 }));
    expect(await Order.findById(order.id).lean()).toMatchObject({ status: 'refunded', refundedAmount: 49.99 });
  });

  it('releases the refund lock when Stripe fails, so the admin can retry', async () => {
    const order = await createOrder();
    const { paymentId } = await payOrder(order);
    fake.failRefund = true;
    const failed = await request(app).post(`/api/v1/admin/payments/${paymentId}/refund`).set(bearer(admin.token)).send({});
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect((await Payment.findById(paymentId).lean()).refundInProgress).toBe(false);
    expect((await Order.findById(order.id).lean()).status).toBe('paid');
    fake.failRefund = false;
    expect((await request(app).post(`/api/v1/admin/payments/${paymentId}/refund`).set(bearer(admin.token)).send({})).status).toBe(200);
  });
});

describe('Orphaned payments', () => {
  it('auto-refunds a second paid session for an already-paid order without touching the order', async () => {
    const order = await createOrder();
    const co1 = await checkout(order.id);
    // Simulate a second session paid in another tab (e.g. created before our duplicate guard)
    await Payment.updateOne({ _id: co1.body.data.paymentId }, { $set: { status: 'expired' } });
    const co2 = await checkout(order.id);
    await sendWebhook(signedEvent('checkout.session.completed', completedSession(co2.body.data.sessionId)));
    expect((await Order.findById(order.id).lean()).paymentId.toString()).toBe(co2.body.data.paymentId);

    const before = fake.refunds.length;
    const res = await sendWebhook(signedEvent('checkout.session.completed', completedSession(co1.body.data.sessionId)));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ orphaned: true, refunded: true, reason: 'order_already_paid' });
    expect(fake.refunds.length - before).toBe(1);

    const orphan = await Payment.findById(co1.body.data.paymentId).lean();
    expect(orphan).toMatchObject({ status: 'refunded', needsReview: true });
    const o = await Order.findById(order.id).lean();
    expect(o.status).toBe('paid');
    expect(o.refundedAmount).toBe(0);
    expect(String(o.paymentId)).toBe(co2.body.data.paymentId);
  });

  it('records a payment for a missing order for review and returns 200 so Stripe stops retrying', async () => {
    const res = await sendWebhook(
      signedEvent('checkout.session.completed', {
        id: 'cs_test_unknown',
        object: 'checkout.session',
        payment_status: 'paid',
        amount_total: 1234,
        currency: 'usd',
        payment_intent: 'pi_test_unknown',
        metadata: { orderId: '64b7f9c2e1a2b3c4d5e6f701' },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ orphaned: true, needsReview: true, reason: 'order_not_found' });
    expect(await StripeEvent.findById(res.body.data.eventId).lean()).toMatchObject({ status: 'processed', needsReview: true });
  });

  it('flags the payment for manual refund when the automatic refund fails', async () => {
    const order = await createOrder();
    const co1 = await checkout(order.id);
    await Payment.updateOne({ _id: co1.body.data.paymentId }, { $set: { status: 'expired' } });
    const co2 = await checkout(order.id);
    await sendWebhook(signedEvent('checkout.session.completed', completedSession(co2.body.data.sessionId)));
    fake.failRefund = true;
    const res = await sendWebhook(signedEvent('checkout.session.completed', completedSession(co1.body.data.sessionId)));
    expect(res.body.data).toMatchObject({ orphaned: true, refunded: false, needsReview: true });
    expect((await Payment.findById(co1.body.data.paymentId).lean()).reviewReason).toMatch(/refund manually/);
  });
});

describe('Seller earnings and commission', () => {
  it('adds a sale at 90% / 10% and removes a partial refund proportionally', async () => {
    const totals = async () => (await request(app).get('/api/v1/dashboard/seller').set(bearer(seller.token))).body.data.revenue;
    const before = await totals();

    const order = await createOrder(); // 49.99 → fee 5.00, seller 44.99
    const { paymentId } = await payOrder(order);
    const afterSale = await totals();
    expect(afterSale.gross).toBeCloseTo(before.gross + 49.99, 2);
    expect(afterSale.platformFee).toBeCloseTo(before.platformFee + 5.0, 2);
    expect(afterSale.netEarnings).toBeCloseTo(before.netEarnings + 44.99, 2);

    // Refund 20% of the order: gross, fee and seller share all shrink by 20%
    const r = await request(app).post(`/api/v1/admin/payments/${paymentId}/refund`).set(bearer(admin.token)).send({ amount: 10 });
    expect(r.status).toBe(200);
    const kept = (49.99 - 10) / 49.99;
    const afterRefund = await totals();
    expect(afterRefund.gross).toBeCloseTo(before.gross + 49.99 * kept, 2);
    expect(afterRefund.platformFee).toBeCloseTo(before.platformFee + 5.0 * kept, 2);
    expect(afterRefund.netEarnings).toBeCloseTo(before.netEarnings + 44.99 * kept, 2);

    // A full refund removes the sale entirely
    await request(app).post(`/api/v1/admin/payments/${paymentId}/refund`).set(bearer(admin.token)).send({});
    const afterFull = await totals();
    expect(afterFull.gross).toBeCloseTo(before.gross, 2);
    expect(afterFull.netEarnings).toBeCloseTo(before.netEarnings, 2);
  });
});

describe('Earnings math', () => {
  it('reports gross, refunds, 10% commission and 90% seller earnings net of refunds', async () => {
    // Fresh seller-scoped numbers from this suite's orders only
    const orders = await Order.find({ 'items.productId': product.id }).lean();
    let gross = 0;
    let refunded = 0;
    let net = 0;
    for (const o of orders) {
      if (['paid', 'partially_refunded', 'refunded'].includes(o.status)) {
        gross += o.total;
        refunded += o.refundedAmount || 0;
        if (o.status !== 'refunded') net += o.total - (o.refundedAmount || 0);
      }
    }
    const round = (n) => Math.round(n * 100) / 100;
    expect(round(gross - refunded)).toBeCloseTo(round(net), 2);

    const res = await request(app).get('/api/v1/dashboard/seller').set(bearer(seller.token));
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body.data);
    expect(body.length).toBeGreaterThan(2);

    const adminRes = await request(app).get('/api/v1/dashboard/admin').set(bearer(admin.token));
    expect(adminRes.status).toBe(200);
    const ordersStats = adminRes.body.data.orders;
    expect(ordersStats.grossSales).toBeGreaterThanOrEqual(ordersStats.gmv);
    expect(round(ordersStats.grossSales - ordersStats.refundedSales)).toBeGreaterThanOrEqual(round(ordersStats.gmv) - 0.01);
    // Commission + seller earnings always add back up to net sales
    expect(round(ordersStats.platformCommission + ordersStats.sellerNet)).toBeCloseTo(round(ordersStats.gmv), 1);
    expect(round(ordersStats.platformCommission / ordersStats.gmv)).toBeCloseTo(0.1, 2);
    expect(adminRes.body.data.payments.needsReview).toBeGreaterThan(0);
  });
});

describe('Checkout return: GET /payments/session/:sessionId', () => {
  const status = (sessionId, user = buyer) =>
    request(app).get(`/api/v1/payments/session/${sessionId}`).set(bearer(user.token));

  it('is owner-only, hides Stripe ids, and offers to resume an open session', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    const sessionId = co.body.data.sessionId;

    expect((await request(app).get(`/api/v1/payments/session/${sessionId}`)).status).toBe(401);
    expect((await status(sessionId, otherBuyer)).status).toBe(403);
    expect((await status('cs_test_does_not_exist')).status).toBe(404);
    expect((await status('not-a-session')).status).toBe(404);

    const res = await status(sessionId);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({
      paymentId: co.body.data.paymentId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentStatus: 'requires_payment',
      orderStatus: 'pending',
      paidThisOrder: false,
      amount: 49.99,
      total: 49.99,
      checkoutUrl: fake.sessions.get(sessionId).url,
    });
    expect(res.body.data.items).toEqual([
      { id: order.items[0].id, title: product.title, unitPrice: 49.99, lineTotal: 49.99, quantity: 1 },
    ]);
    expect(JSON.stringify(res.body.data)).not.toMatch(/pi_test_/);
    expect(res.body.data).not.toHaveProperty('stripeCheckoutSessionId');
    expect((await status(sessionId, admin)).status).toBe(200);
  });

  it('confirms a paid session with Stripe before the webhook arrives, then the webhook is a no-op', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    const sessionId = co.body.data.sessionId;
    Object.assign(fake.sessions.get(sessionId), { status: 'complete', payment_status: 'paid' });

    const res = await status(sessionId);
    expect(res.body.data).toMatchObject({ paymentStatus: 'succeeded', orderStatus: 'paid', paidThisOrder: true, checkoutUrl: null });
    expect(res.body.data.paidAt).toBeTruthy();
    const salesAfterSync = (await Product.findById(product.id).lean()).stats.salesCount;

    const wh = await sendWebhook(signedEvent('checkout.session.completed', completedSession(sessionId)));
    expect(wh.status).toBe(200);
    expect(wh.body.data).toMatchObject({ duplicate: true, reason: 'already_fulfilled' });
    expect((await Product.findById(product.id).lean()).stats.salesCount).toBe(salesAfterSync);
    expect((await Order.findById(order.id).lean()).downloads).toHaveLength(1);
  });

  it('does not mark paid when Stripe says the session is still unpaid, and syncs expiry', async () => {
    const order = await createOrder();
    const co = await checkout(order.id);
    const sessionId = co.body.data.sessionId;
    Object.assign(fake.sessions.get(sessionId), { status: 'complete', payment_status: 'unpaid' });
    expect((await status(sessionId)).body.data).toMatchObject({ paymentStatus: 'requires_payment', orderStatus: 'pending' });

    fake.sessions.get(sessionId).status = 'expired';
    const expired = (await status(sessionId)).body.data;
    expect(expired).toMatchObject({ paymentStatus: 'expired', orderStatus: 'pending', checkoutUrl: null });
  });

  it('sends the order id to the cancel page (default and configured URLs)', async () => {
    const saved = { s: env.STRIPE_SUCCESS_URL, c: env.STRIPE_CANCEL_URL };
    try {
      env.STRIPE_SUCCESS_URL = '';
      env.STRIPE_CANCEL_URL = '';
      const order = await createOrder();
      await checkout(order.id);
      expect(fake.lastCreateParams.cancel_url).toMatch(new RegExp(`/checkout/cancel\\?order_id=${order.id}$`));
      expect(fake.lastCreateParams.success_url).toMatch(/\/checkout\/success\?session_id=\{CHECKOUT_SESSION_ID\}$/);

      env.STRIPE_CANCEL_URL = 'https://shop.example.test/checkout/cancel?from=stripe';
      const order2 = await createOrder();
      await checkout(order2.id);
      expect(fake.lastCreateParams.cancel_url).toBe(`https://shop.example.test/checkout/cancel?from=stripe&order_id=${order2.id}`);
    } finally {
      env.STRIPE_SUCCESS_URL = saved.s;
      env.STRIPE_CANCEL_URL = saved.c;
    }
  });
});
