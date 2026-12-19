import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';
import { Order } from '../src/models/Order.js';
import { Payment } from '../src/models/Payment.js';
import { Review } from '../src/models/Review.js';
import { User } from '../src/models/User.js';
import { ModerationLog } from '../src/models/ModerationLog.js';

/**
 * Admin dashboard: overview statistics, orders, payments, commission, review
 * moderation, seller applications and user blocking — all admin-only.
 */

let replSet;
let app;
let admin;
let seller;
let buyer;
let otherBuyer;
let product;
let paidOrder;
let pendingOrder;
let paidPayment;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const PASSWORD = 'Str0ng!Passw0rd';

async function loginAs(email, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}
async function register(name, email) {
  const res = await request(app).post('/api/v1/auth/register').send({ name, email, password: PASSWORD });
  expect(res.status).toBe(201);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

/** Order via the API, then marked paid the way the verified webhook does. */
async function buy(user, { pay = true } = {}) {
  const res = await request(app).post('/api/v1/orders').set(bearer(user.token)).send({ items: [{ productId: product.id, quantity: 1 }] });
  expect(res.status).toBe(201);
  const order = await Order.findById(res.body.data.id).lean();
  if (!pay) return { order, payment: null };
  const payment = await Payment.create({
    orderId: order._id,
    buyerId: order.buyerId,
    stripeCheckoutSessionId: `cs_test_admin_${order._id}`,
    stripePaymentIntentId: `pi_test_admin_${order._id}`,
    amount: order.total,
    status: 'succeeded',
    commission: order.platformFee,
    stripeEventIds: [`evt_test_${order._id}`],
  });
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        status: 'paid',
        paidAt: new Date(),
        paymentId: payment._id,
        'items.$[].status': 'paid',
        downloads: order.items.map((i) => ({ itemId: i._id, productId: i.productId, tokenVersion: 1, maxDownloads: 20, usedCount: 0, revoked: false })),
      },
    },
  );
  return { order: await Order.findById(order._id).lean(), payment: await Payment.findById(payment._id).lean() };
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  admin = await loginAs('admin@pixelmart.dev');
  seller = await loginAs('seller@pixelmart.dev');
  buyer = await register('Admin Test Buyer', 'admin.test.buyer@example.com');
  otherBuyer = await register('Other Buyer', 'admin.other.buyer@example.com');

  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(seller.token))
    .send({
      title: 'Admin Dashboard Test Pack',
      description: 'A product used to exercise the admin dashboard end to end.',
      category: '3d-icons',
      tags: ['test'],
      price: 50,
      files: [{ fileName: 'pack.zip', storageKey: `private/sellers/${seller.user.id}/admin-pack.zip`, sizeBytes: 2048 }],
    });
  expect(created.status).toBe(201);
  const approved = await request(app).post(`/api/v1/admin/products/${created.body.data.id}/approve`).set(bearer(admin.token)).send({});
  product = approved.body.data;

  ({ order: paidOrder, payment: paidPayment } = await buy(buyer));
  ({ order: pendingOrder } = await buy(otherBuyer, { pay: false }));
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Server-side admin authorization', () => {
  it('rejects anonymous (401), buyers and sellers (403) on every admin endpoint', async () => {
    const paths = [
      '/api/v1/dashboard/admin',
      '/api/v1/admin/users',
      '/api/v1/admin/orders',
      `/api/v1/admin/orders/${paidOrder._id}`,
      '/api/v1/admin/payments',
      `/api/v1/admin/payments/${paidPayment._id}`,
      '/api/v1/admin/commission',
      '/api/v1/admin/reviews',
      '/api/v1/admin/products',
      '/api/v1/seller-applications',
    ];
    for (const path of paths) {
      expect((await request(app).get(path)).status, path).toBe(401);
      expect((await request(app).get(path).set(bearer(buyer.token))).status, path).toBe(403);
      expect((await request(app).get(path).set(bearer(seller.token))).status, path).toBe(403);
    }
  });

  it('offers no way to mark an order or payment as paid manually', async () => {
    const attempts = [
      request(app).patch(`/api/v1/admin/orders/${pendingOrder._id}`).send({ status: 'paid' }),
      request(app).post(`/api/v1/admin/orders/${pendingOrder._id}/mark-paid`).send({}),
      request(app).patch(`/api/v1/admin/payments/${paidPayment._id}`).send({ status: 'succeeded' }),
      request(app).patch(`/api/v1/orders/${pendingOrder._id}`).send({ status: 'paid' }),
    ];
    for (const req of attempts) expect((await req.set(bearer(admin.token))).status).toBe(404);
    expect((await Order.findById(pendingOrder._id).lean()).status).toBe('pending');
  });
});

describe('Admin overview', () => {
  it('returns real aggregated totals and a zero-filled 12-month series', async () => {
    const res = await request(app).get('/api/v1/dashboard/admin').set(bearer(admin.token));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.commission).toEqual({ rate: 0.1, percent: 10 });
    expect(d.users.total).toBe(await User.countDocuments());
    expect(d.orders.byStatus.pending).toBeGreaterThanOrEqual(1);
    expect(d.monthly).toHaveLength(12);
    const thisMonth = d.monthly.at(-1);
    const sold = await Order.find({ status: { $in: ['paid', 'fulfilled', 'partially_refunded'] }, paidAt: { $gte: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)) } }).lean();
    expect(thisMonth.orders).toBe(sold.length);
    expect(thisMonth.gmv).toBeCloseTo(sold.reduce((a, o) => a + o.total * (1 - (o.refundedAmount || 0) / o.total), 0), 2);
    expect(thisMonth.newUsers).toBeGreaterThanOrEqual(2);
    expect(Object.keys(thisMonth)).toEqual(['month', 'orders', 'gmv', 'commission', 'sellerNet', 'newUsers']);
    expect((await request(app).get('/api/v1/dashboard/admin?months=6').set(bearer(admin.token))).body.data.monthly).toHaveLength(6);
  });

  it('commission is a read-only fixed 10%', async () => {
    const res = await request(app).get('/api/v1/admin/commission').set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ rate: 0.1, percent: 10, sellerPercent: 90, editable: false, source: 'fixed' });
    expect((await request(app).patch('/api/v1/admin/commission').set(bearer(admin.token)).send({ rate: 0.5 })).status).toBe(404);
  });
});

describe('Admin orders', () => {
  it('lists, searches and filters orders with buyer, seller and transaction info', async () => {
    const all = await request(app).get('/api/v1/admin/orders').set(bearer(admin.token));
    expect(all.status).toBe(200);
    expect(all.body.meta.statusCounts.paid).toBeGreaterThanOrEqual(1);

    const byNumber = await request(app).get(`/api/v1/admin/orders?q=${paidOrder.orderNumber}`).set(bearer(admin.token));
    expect(byNumber.body.data).toHaveLength(1);
    const row = byNumber.body.data[0];
    expect(row).toMatchObject({
      id: String(paidOrder._id),
      status: 'paid',
      buyer: { name: 'Admin Test Buyer', email: 'admin.test.buyer@example.com' },
      total: 50,
      platformFee: 5,
      sellerNet: 45,
      transaction: { status: 'succeeded', verification: 'verified', needsReview: false },
    });
    expect(row.items[0]).toMatchObject({ title: 'Admin Dashboard Test Pack', sellerId: seller.user.id, seller: { name: expect.any(String) } });

    const byEmail = await request(app).get('/api/v1/admin/orders?q=admin.other.buyer').set(bearer(admin.token));
    expect(byEmail.body.data.map((o) => o.id)).toEqual([String(pendingOrder._id)]);
    expect(byEmail.body.data[0].transaction).toBeNull();

    const pending = await request(app).get('/api/v1/admin/orders?status=pending').set(bearer(admin.token));
    expect(pending.body.data.every((o) => o.status === 'pending')).toBe(true);

    const future = await request(app).get('/api/v1/admin/orders?from=2999-01-01').set(bearer(admin.token));
    expect(future.body.data).toEqual([]);
    expect((await request(app).get('/api/v1/admin/orders?status=bogus').set(bearer(admin.token))).status).toBe(400);
    expect((await request(app).get('/api/v1/admin/orders?limit=51').set(bearer(admin.token))).status).toBe(400);
  });

  it('shows full order detail without file storage keys or full Stripe ids', async () => {
    const res = await request(app).get(`/api/v1/admin/orders/${paidOrder._id}`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      orderNumber: paidOrder.orderNumber,
      buyer: { email: 'admin.test.buyer@example.com' },
      transaction: { verification: 'verified', verifiedBy: 'stripe_webhook', paymentIntentRef: expect.stringMatching(/^pi_…/) },
    });
    expect(res.body.data.paymentAttempts).toHaveLength(1);
    expect(res.body.data.items[0].seller.shopName).toEqual(expect.any(String));
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(paidPayment.stripePaymentIntentId);
    expect(text).not.toContain(paidPayment.stripeCheckoutSessionId);
    expect(text).not.toMatch(/storageKey|private\/sellers|checkoutUrl/);
    expect((await request(app).get('/api/v1/admin/orders/000000000000000000000000').set(bearer(admin.token))).status).toBe(404);
  });
});

describe('Admin payments', () => {
  it('lists payments with transaction info, validation status and no sensitive data', async () => {
    // A mismatched payment: Stripe says succeeded but the amount differs from the order
    const { order } = await buy(otherBuyer, { pay: false });
    await Payment.create({
      orderId: order._id,
      buyerId: order.buyerId,
      stripeCheckoutSessionId: `cs_test_mismatch_${order._id}`,
      stripePaymentIntentId: `pi_test_mismatch_${order._id}`,
      amount: 1,
      status: 'succeeded',
      commission: 0.1,
      needsReview: true,
      reviewReason: 'Amount did not match the order',
    });

    const res = await request(app).get('/api/v1/admin/payments').set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ needsReviewCount: 1 });
    const ok = res.body.data.find((p) => p.id === String(paidPayment._id));
    expect(ok).toMatchObject({
      orderNumber: paidOrder.orderNumber,
      buyer: { name: 'Admin Test Buyer', email: 'admin.test.buyer@example.com' },
      amount: 50,
      currency: 'USD',
      status: 'succeeded',
      commission: 5,
      sellerNet: 45,
      refundedAmount: 0,
      refunds: [],
      verification: 'verified',
      checkoutRef: expect.stringMatching(/^cs_….{4}$/),
    });
    expect(Object.keys(ok)).not.toEqual(expect.arrayContaining(['stripeCheckoutSessionId', 'stripePaymentIntentId', 'checkoutUrl', 'stripeEventIds']));
    expect(JSON.stringify(res.body)).not.toMatch(/pi_test_admin_|cs_test_admin_|checkout\.stripe\.com|card|last4/);

    const review = await request(app).get('/api/v1/admin/payments?needsReview=true').set(bearer(admin.token));
    expect(review.body.data).toHaveLength(1);
    expect(review.body.data[0]).toMatchObject({ verification: 'mismatch', reviewReason: 'Amount did not match the order' });

    const byOrder = await request(app).get(`/api/v1/admin/payments?q=${paidOrder.orderNumber}`).set(bearer(admin.token));
    expect(byOrder.body.data.map((p) => p.id)).toEqual([String(paidPayment._id)]);
    const byEmail = await request(app).get('/api/v1/admin/payments?q=admin.test.buyer@').set(bearer(admin.token));
    expect(byEmail.body.data.map((p) => p.id)).toEqual([String(paidPayment._id)]);

    const one = await request(app).get(`/api/v1/admin/payments/${paidPayment._id}`).set(bearer(admin.token));
    expect(one.body.data).toMatchObject({ verification: 'verified', verifiedBy: 'stripe_webhook' });
  });
});

describe('Admin review moderation', () => {
  let reviewId;
  beforeAll(async () => {
    const res = await request(app)
      .post(`/api/v1/products/${product.id}/reviews`)
      .set(bearer(buyer.token))
      .send({ rating: 2, comment: 'Contains a link to a competitor store, please check.' });
    expect(res.status).toBe(201);
    reviewId = res.body.data.id;
  });

  it('hides and republishes only with a reason, and filters the admin list', async () => {
    const hide = (body) => request(app).post(`/api/v1/admin/reviews/${reviewId}/hide`).set(bearer(admin.token)).send(body);
    expect((await hide({})).status).toBe(400);
    expect((await hide({ reason: 'spam' })).status).toBe(400);

    const hidden = await hide({ status: 'hidden', reason: 'Promotes an external store, against the review policy.' });
    expect(hidden.status).toBe(200);
    expect(hidden.body.data).toMatchObject({ status: 'hidden', moderation: { action: 'hidden', reason: 'Promotes an external store, against the review policy.' } });
    expect((await Review.findById(reviewId).lean()).moderation.by.toString()).toBe(admin.user.id);

    const list = await request(app).get('/api/v1/admin/reviews?status=hidden&rating=2&q=competitor').set(bearer(admin.token));
    expect(list.body.data.map((r) => r.id)).toEqual([reviewId]);
    expect(list.body.data[0]).toMatchObject({ buyer: { email: 'admin.test.buyer@example.com' }, product: { title: 'Admin Dashboard Test Pack' } });
    expect((await request(app).get('/api/v1/admin/reviews?rating=5&q=competitor').set(bearer(admin.token))).body.data).toEqual([]);

    const back = await hide({ status: 'published', reason: 'Link removed after contacting the buyer.' });
    expect(back.body.data).toMatchObject({ status: 'published', moderation: { action: 'published' } });
  });

  it('deletes a review only with a reason and keeps an audit record', async () => {
    expect((await request(app).delete(`/api/v1/reviews/${reviewId}`).set(bearer(admin.token)).send({})).status).toBe(400);
    expect((await request(app).delete(`/api/v1/reviews/${reviewId}`).set(bearer(seller.token)).send({ reason: 'I do not like this review at all' })).status).toBe(403);

    const res = await request(app)
      .delete(`/api/v1/reviews/${reviewId}`)
      .set(bearer(admin.token))
      .send({ reason: 'Repeated policy violation after warning.' });
    expect(res.status).toBe(200);
    expect(await Review.exists({ _id: reviewId })).toBeNull();
    const log = await ModerationLog.findOne({ targetId: reviewId }).lean();
    expect(log).toMatchObject({ action: 'review.delete', reason: 'Repeated policy violation after warning.', snapshot: { rating: 2 } });
    expect(String(log.adminId)).toBe(admin.user.id);
    expect((await request(app).delete(`/api/v1/admin/reviews/${reviewId}`).set(bearer(admin.token)).send({ reason: 'Already gone, should be 404' })).status).toBe(404);
  });
});

describe('Seller applications', () => {
  it('lists applicants without the ID document and requires a real rejection reason', async () => {
    const applicant = await register('Applicant Person', 'admin.applicant@example.com');
    const app1 = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicant.token))
      .send({ shopName: 'Applicant Studio', bio: 'Hand-drawn illustration packs for indie games.', category: 'Illustrations', idDocumentUrl: 'https://files.example.com/id.png' });
    expect(app1.status).toBe(201);
    const id = app1.body.data._id ?? app1.body.data.id;

    const list = await request(app).get('/api/v1/seller-applications?status=pending&q=admin.applicant').set(bearer(admin.token));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      id,
      applicant: { name: 'Applicant Person', email: 'admin.applicant@example.com', status: 'active' },
      shopName: 'Applicant Studio',
      status: 'pending',
      adminNote: '',
    });
    expect(list.body.data[0]).not.toHaveProperty('idDocumentUrl');
    expect(list.body.meta.statusCounts.pending).toBeGreaterThanOrEqual(1);

    const reject = (note) => request(app).post(`/api/v1/seller-applications/${id}/reject`).set(bearer(admin.token)).send({ note });
    expect((await reject('no')).status).toBe(400);
    expect((await reject('aaaaaaaaaaaaaaaaaaaa')).status).toBe(400);
    const ok = await reject('Portfolio links are unreachable right now.');
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'rejected', adminNote: 'Portfolio links are unreachable right now.' });
  });
});

describe('User blocking and admin safeguards', () => {
  it('blocks and unblocks a user; a blocked user is locked out immediately', async () => {
    const patch = (id, body) => request(app).patch(`/api/v1/admin/users/${id}`).set(bearer(admin.token)).send(body);
    const blocked = await patch(otherBuyer.user.id, { status: 'suspended', reason: 'Chargeback abuse under investigation.' });
    expect(blocked.status).toBe(200);
    expect(blocked.body.data).toMatchObject({ status: 'suspended', blocked: true });

    // The still-valid access token stops working right away
    const me = await request(app).get('/api/v1/orders').set(bearer(otherBuyer.token));
    expect(me.status).toBe(403);
    expect((await request(app).post('/api/v1/auth/login').send({ email: 'admin.other.buyer@example.com', password: PASSWORD })).status).toBe(403);

    const filtered = await request(app).get('/api/v1/admin/users?status=suspended').set(bearer(admin.token));
    expect(filtered.body.data.map((u) => u.id)).toContain(otherBuyer.user.id);

    const unblocked = await patch(otherBuyer.user.id, { blocked: false });
    expect(unblocked.body.data).toMatchObject({ status: 'active', blocked: false });
    expect((await request(app).get('/api/v1/orders').set(bearer(otherBuyer.token))).status).toBe(200);

    expect((await patch(otherBuyer.user.id, { status: 'banned' })).status).toBe(400);
    expect((await patch(otherBuyer.user.id, { password: 'x' })).status).toBe(400);
  });

  it('a demoted admin loses admin access immediately', async () => {
    const second = await register('Second Admin', 'admin.second@example.com');
    await request(app).patch(`/api/v1/admin/users/${second.user.id}`).set(bearer(admin.token)).send({ role: 'admin' });
    const secondAdmin = await loginAs('admin.second@example.com', PASSWORD);
    expect((await request(app).get('/api/v1/admin/users').set(bearer(secondAdmin.token))).status).toBe(200);
    await request(app).patch(`/api/v1/admin/users/${second.user.id}`).set(bearer(admin.token)).send({ role: 'buyer' });
    expect((await request(app).get('/api/v1/admin/users').set(bearer(secondAdmin.token))).status).toBe(403);
  });

  it('never leaves the platform without an active admin', async () => {
    // Exactly two active admins: A and B
    const a = await register('Admin Alpha', 'admin.race.a@example.com');
    const b = await register('Admin Beta', 'admin.race.b@example.com');
    await User.updateMany({ role: 'admin' }, { $set: { role: 'buyer' } });
    await User.updateMany({ _id: { $in: [a.user.id, b.user.id] } }, { $set: { role: 'admin', status: 'active' } });
    const tokenA = (await loginAs('admin.race.a@example.com', PASSWORD)).token;
    const tokenB = (await loginAs('admin.race.b@example.com', PASSWORD)).token;

    // An admin cannot demote or block themselves
    expect((await request(app).patch(`/api/v1/admin/users/${a.user.id}`).set(bearer(tokenA)).send({ role: 'buyer' })).status).toBe(403);
    expect((await request(app).patch(`/api/v1/admin/users/${a.user.id}`).set(bearer(tokenA)).send({ status: 'suspended' })).status).toBe(403);

    // Both admins try to remove each other at the same time: at most one succeeds
    const [ab, ba] = await Promise.all([
      request(app).patch(`/api/v1/admin/users/${b.user.id}`).set(bearer(tokenA)).send({ status: 'suspended' }),
      request(app).patch(`/api/v1/admin/users/${a.user.id}`).set(bearer(tokenB)).send({ role: 'buyer' }),
    ]);
    expect([ab.status, ba.status].filter((s) => s === 200).length).toBeLessThanOrEqual(1);
    for (const r of [ab, ba]) if (r.status !== 200) expect([403, 409]).toContain(r.status);
    expect(await User.countDocuments({ role: 'admin', status: { $ne: 'suspended' } })).toBeGreaterThanOrEqual(1);
    const conflict = [ab, ba].find((r) => r.status === 409);
    if (conflict) expect(conflict.body.message).toMatch(/only active admin/);

    // Restore the seeded admin for any later suite
    await User.updateOne({ email: 'admin@pixelmart.dev' }, { $set: { role: 'admin', status: 'active' } });
  });
});
