import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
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

/**
 * Buyer dashboard with fresh buyer accounts: real statistics, order history with
 * transactions, verified-purchase reviews (create / edit / delete) and profile.
 */

let replSet;
let app;
let buyerA;
let buyerB;
let seller;
let admin;
let productX;
let productY;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function loginAs(email) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function register(name, email) {
  const res = await request(app).post('/api/v1/auth/register').send({ name, email, password: 'Str0ng!Passw0rd' });
  expect(res.status).toBe(201);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function createProduct(title, price) {
  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(seller.token))
    .send({
      title,
      description: `${title} — a complete digital asset pack for dashboard tests.`,
      category: '3d-icons',
      tags: ['test'],
      price,
      files: [{ fileName: 'pack.zip', storageKey: `private/sellers/${seller.user.id}/${title.length}-pack.zip`, sizeBytes: 2048 }],
    });
  expect(created.status).toBe(201);
  const approved = await request(app).post(`/api/v1/admin/products/${created.body.data.id}/approve`).set(bearer(admin.token)).send({});
  expect(approved.status).toBe(200);
  return approved.body.data;
}

/** Order through the API; optionally paid the way the verified Stripe webhook does it. */
async function buy(user, products, { pay = true } = {}) {
  const res = await request(app)
    .post('/api/v1/orders')
    .set(bearer(user.token))
    .send({ items: products.map((p) => ({ productId: p.id, quantity: 1 })) });
  expect(res.status).toBe(201);
  const order = await Order.findById(res.body.data.id).lean();
  if (!pay) return order;
  const payment = await Payment.create({
    orderId: order._id,
    buyerId: order.buyerId,
    stripeCheckoutSessionId: `cs_test_buyer_${order._id}`,
    stripePaymentIntentId: `pi_test_buyer_${order._id}`,
    amount: order.total,
    status: 'succeeded',
    commission: order.platformFee,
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
  return Order.findById(order._id).lean();
}

const refund = (order, body = {}) =>
  request(app).post(`/api/v1/admin/payments/${order.paymentId}/refund`).set(bearer(admin.token)).send(body);
const dashboard = async (user) => {
  const res = await request(app).get('/api/v1/dashboard/buyer').set(bearer(user.token));
  expect(res.status).toBe(200);
  return res.body.data;
};
const review = (user, product, body) =>
  request(app).post(`/api/v1/products/${product.id}/reviews`).set(bearer(user.token)).send(body);

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  env.STRIPE_SECRET_KEY = env.STRIPE_SECRET_KEY || 'sk_test_buyer_dashboard_fake';
  setStripeClient({ refunds: { create: async ({ amount }) => ({ id: `re_test_${amount}` }) } });

  seller = await loginAs('seller@pixelmart.dev');
  admin = await loginAs('admin@pixelmart.dev');
  buyerA = await register('Buyer Alpha', 'buyer.alpha@example.com');
  buyerB = await register('Buyer Beta', 'buyer.beta@example.com');
  productX = await createProduct('Aurora Icon System', 30);
  productY = await createProduct('Nimbus Dashboard Kit', 20);
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Buyer dashboard statistics', () => {
  it('starts at zero for a new buyer and requires authentication', async () => {
    expect((await request(app).get('/api/v1/dashboard/buyer')).status).toBe(401);
    const d = await dashboard(buyerB);
    expect(d).toMatchObject({
      totalPurchases: 0,
      totalSpent: 0,
      downloadableProductsCount: 0,
      reviewsCount: 0,
      recentPurchases: [],
      reviewablePurchases: [],
    });
  });

  it('counts real purchases, net spend, downloadable products and recent items', async () => {
    const paid = await buy(buyerA, [productX, productY]); // 50
    await buy(buyerA, [productX], { pay: false }); // pending: not a purchase

    let d = await dashboard(buyerA);
    expect(d).toMatchObject({
      totalPurchases: 1,
      purchasedItemsCount: 2,
      totalSpent: 50,
      totalRefunded: 0,
      downloadableProductsCount: 2,
      downloadableItemsCount: 2,
      pendingOrdersCount: 1,
      ordersByStatus: { paid: 1, pending: 1 },
    });
    expect(d.recentPurchases).toHaveLength(2);
    expect(d.recentPurchases[0]).toMatchObject({
      orderId: String(paid._id),
      orderNumber: paid.orderNumber,
      orderStatus: 'paid',
      itemId: expect.any(String),
      downloadable: true,
      reviewed: false,
    });
    expect(d.recentPurchases.map((p) => p.productId).sort()).toEqual([productX.id, productY.id].sort());
    expect(d.reviewablePurchases).toHaveLength(2);

    // Download limit reached → that product is no longer counted as downloadable
    await Order.updateOne({ _id: paid._id, 'downloads.productId': paid.items[1].productId }, { $set: { 'downloads.$.usedCount': 20 } });
    d = await dashboard(buyerA);
    expect(d.downloadableProductsCount).toBe(1);

    // Partial refund lowers spend; a full refund removes the purchase
    expect((await refund(paid, { amount: 10 })).status).toBe(200);
    d = await dashboard(buyerA);
    expect(d).toMatchObject({ totalPurchases: 1, totalSpent: 40, totalRefunded: 10 });
    expect((await refund(paid)).status).toBe(200);
    d = await dashboard(buyerA);
    expect(d).toMatchObject({ totalPurchases: 0, totalSpent: 0, totalRefunded: 50, downloadableProductsCount: 0, refundedOrdersCount: 1 });
    expect(d.recentPurchases).toEqual([]);
    expect(d.reviewablePurchases).toEqual([]);

    // Another buyer's numbers are unaffected
    expect((await dashboard(buyerB)).totalPurchases).toBe(0);
  });
});

describe('Order history and transactions', () => {
  it('lists only the buyer’s orders with payment status, and protects order details', async () => {
    const order = await buy(buyerB, [productY]);
    const pending = await buy(buyerB, [productX], { pay: false });

    const list = await request(app).get('/api/v1/orders').set(bearer(buyerB.token));
    expect(list.status).toBe(200);
    expect(list.body.data.every((o) => o.buyerId === buyerB.user.id)).toBe(true);
    const paidRow = list.body.data.find((o) => o.id === String(order._id));
    expect(paidRow).toMatchObject({ status: 'paid', total: 20, refundedAmount: 0 });
    expect(paidRow.transaction).toMatchObject({ status: 'succeeded', amount: 20, refundedAmount: 0 });
    expect(JSON.stringify(paidRow)).not.toMatch(/pi_test_|cs_test_|storageKey|private\/sellers/);
    expect(list.body.data.find((o) => o.id === String(pending._id)).transaction).toBeNull();

    const detail = await request(app).get(`/api/v1/orders/${order._id}`).set(bearer(buyerB.token));
    expect(detail.status).toBe(200);
    expect(detail.body.data.transaction.status).toBe('succeeded');

    expect((await request(app).get(`/api/v1/orders/${order._id}`).set(bearer(buyerA.token))).status).toBe(403);
    expect((await request(app).get(`/api/v1/orders/${order._id}`).set(bearer(seller.token))).status).toBe(403);
    expect((await request(app).get(`/api/v1/orders/${order._id}`)).status).toBe(401);
    expect((await request(app).get(`/api/v1/orders/${order._id}`).set(bearer(admin.token))).status).toBe(200);
    expect((await request(app).get('/api/v1/orders?status=pending').set(bearer(buyerB.token))).body.data.map((o) => o.id)).toEqual([String(pending._id)]);
  });
});

describe('Verified-purchase reviews', () => {
  let order;
  let reviewId;

  beforeAll(async () => {
    order = await buy(buyerB, [productX]);
  });

  it('requires a paid purchase, blocks sellers and duplicates', async () => {
    const body = { rating: 5, title: 'Great icons', comment: 'Crisp, consistent and easy to customise in Figma.' };
    expect((await request(app).post(`/api/v1/products/${productX.id}/reviews`).send(body)).status).toBe(401);
    expect((await review(seller, productX, body)).status).toBe(403); // own product

    const unpaidBuyer = await register('Unpaid Buyer', 'unpaid.buyer@example.com');
    await buy(unpaidBuyer, [productX], { pay: false });
    const unpaid = await review(unpaidBuyer, productX, body);
    expect(unpaid.status).toBe(403);
    expect(unpaid.body.message).toMatch(/Verified paid purchase/);

    expect((await review(buyerB, productX, { ...body, comment: 'short' })).status).toBe(400);
    expect((await review(buyerB, productX, { ...body, rating: 6 })).status).toBe(400);
    expect((await review(buyerB, { id: 'not-an-id' }, body)).status).toBe(400);

    const created = await review(buyerB, productX, { ...body, orderId: String(order._id) });
    expect(created.status).toBe(201);
    reviewId = created.body.data.id;
    expect(created.body.data).toMatchObject({ rating: 5, status: 'published' });
    expect((await review(buyerB, productX, { ...body, orderId: String(order._id) })).status).toBe(409);

    const product = await request(app).get(`/api/v1/products/${productX.slug}`);
    expect(product.body.data.rating.count).toBeGreaterThanOrEqual(1);
  });

  it('GET /reviews/mine returns only the buyer’s reviews with edit/delete eligibility', async () => {
    const mine = await request(app).get('/api/v1/reviews/mine').set(bearer(buyerB.token));
    expect(mine.status).toBe(200);
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0]).toMatchObject({ id: reviewId, canEdit: true, canDelete: true, product: { title: productX.title } });
    expect((await request(app).get('/api/v1/reviews/mine').set(bearer(buyerA.token))).body.data).toEqual([]);
    expect((await request(app).get('/api/v1/reviews/mine')).status).toBe(401);

    const d = await dashboard(buyerB);
    expect(d.reviewsCount).toBe(1);
    expect(d.reviewablePurchases.some((p) => p.productId === productX.id && p.orderId === String(order._id))).toBe(false);
  });

  it('lets only the author edit; author or admin may delete', async () => {
    const patch = (user, body) => request(app).patch(`/api/v1/reviews/${reviewId}`).set(bearer(user.token)).send(body);
    expect((await patch(buyerA, { rating: 1 })).status).toBe(403);
    expect((await patch(seller, { rating: 1 })).status).toBe(403);
    expect((await patch(admin, { rating: 1 })).status).toBe(403);
    expect((await patch(buyerB, {})).status).toBe(400);

    const ok = await patch(buyerB, { rating: 4, comment: 'Updated after a week of use: still excellent.' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ rating: 4 });

    expect((await request(app).delete(`/api/v1/reviews/${reviewId}`).set(bearer(buyerA.token))).status).toBe(403);
    expect((await request(app).delete(`/api/v1/reviews/${reviewId}`).set(bearer(seller.token))).status).toBe(403);
  });

  it('partially refunded purchases stay reviewable; refunded ones cannot be reviewed or edited, only deleted', async () => {
    const partial = await buy(buyerA, [productY]);
    expect((await refund(partial, { amount: 5 })).status).toBe(200);
    const okReview = await review(buyerA, productY, { rating: 4, comment: 'Solid kit, some components were missing.', orderId: String(partial._id) });
    expect(okReview.status).toBe(201);

    expect((await refund(order)).status).toBe(200); // buyerB's productX order fully refunded
    const mine = await request(app).get('/api/v1/reviews/mine').set(bearer(buyerB.token));
    expect(mine.body.data[0]).toMatchObject({ id: reviewId, canEdit: false, canDelete: true });
    const edit = await request(app).patch(`/api/v1/reviews/${reviewId}`).set(bearer(buyerB.token)).send({ rating: 5 });
    expect(edit.status).toBe(403);
    expect(edit.body.message).toMatch(/refunded/);

    const refundedOnly = await register('Refunded Buyer', 'refunded.buyer@example.com');
    const r = await buy(refundedOnly, [productY]);
    expect((await refund(r)).status).toBe(200);
    expect((await review(refundedOnly, productY, { rating: 1, comment: 'Trying to review a refunded purchase.' })).status).toBe(403);

    const del = await request(app).delete(`/api/v1/reviews/${reviewId}`).set(bearer(buyerB.token));
    expect(del.status).toBe(200);
    expect((await request(app).get('/api/v1/reviews/mine').set(bearer(buyerB.token))).body.data).toEqual([]);
  });
});

describe('Profile management', () => {
  it('lets a buyer read and update only their own profile', async () => {
    const me = await request(app).get('/api/v1/auth/me').set(bearer(buyerA.token));
    expect(me.status).toBe(200);
    const updated = await request(app).patch('/api/v1/auth/me').set(bearer(buyerA.token)).send({ name: 'Buyer Alpha Renamed', image: 'https://images.example.com/a.png' });
    expect(updated.status).toBe(200);
    expect((await request(app).get('/api/v1/auth/me').set(bearer(buyerA.token))).body.data.user ?? (await request(app).get('/api/v1/auth/me').set(bearer(buyerA.token))).body.data).toMatchObject({ name: 'Buyer Alpha Renamed' });
    expect((await request(app).patch('/api/v1/auth/me').set(bearer(buyerA.token)).send({ role: 'admin' })).status).toBe(400);
    expect((await request(app).get('/api/v1/auth/me').set(bearer(buyerB.token))).body.data).not.toMatchObject({ name: 'Buyer Alpha Renamed' });
    expect((await request(app).patch('/api/v1/auth/me').send({ name: 'x' })).status).toBe(401);
  });
});

describe('buyer-only purchasing', () => {
  it('rejects order and checkout creation by sellers, admins and guests', async () => {
    const items = [{ productId: productX.id, quantity: 1 }];
    const pending = await buy(buyerB, [productY], { pay: false });
    for (const who of [seller, admin]) {
      const order = await request(app).post('/api/v1/orders').set(bearer(who.token)).send({ items });
      expect(order.status).toBe(403);
      const checkout = await request(app).post('/api/v1/payments/checkout').set(bearer(who.token)).send({ orderId: String(pending._id) });
      expect(checkout.status).toBe(403);
    }
    expect((await request(app).post('/api/v1/orders').send({ items })).status).toBe(401);
    expect((await request(app).post('/api/v1/payments/checkout').send({ orderId: String(pending._id) })).status).toBe(401);
    expect((await Order.findById(pending._id).lean()).status).toBe('pending');
  });

  it('reports monthly activity and recently accessed downloads from real records', async () => {
    const order = await buy(buyerA, [productY]);
    const before = (await dashboard(buyerA)).totalDownloads;
    await Order.updateOne({ _id: order._id }, { $set: { 'downloads.0.lastDownloadedAt': new Date(), 'downloads.0.usedCount': 3 } });
    const data = await dashboard(buyerA);
    expect(data.monthlyActivity).toHaveLength(12);
    expect(data.monthlyActivity.at(-1).spent).toBeGreaterThanOrEqual(order.total);
    expect(data.recentDownloads[0]).toMatchObject({ orderId: String(order._id), title: 'Nimbus Dashboard Kit' });
    expect(data.totalDownloads).toBe(before + 3);
    const other = await dashboard(buyerB);
    expect(other.recentDownloads).toEqual([]);
    expect(other.totalDownloads).toBe(0);
  });
});
