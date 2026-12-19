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
import { User } from '../src/models/User.js';

/**
 * Seller dashboard with two separate seller accounts: each sees only their own
 * statistics, monthly history, sales, reviews and profile.
 */

let replSet;
let app;
let sellerA;
let sellerB;
let buyer1;
let buyer2;
let admin;
let productA1;
let productA2;
let productB1;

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

/** A fresh seller account with its own empty store (no seeded products or sales). */
async function freshSeller(name, email, shopSlug) {
  const user = await register(name, email);
  await User.updateOne(
    { _id: user.user.id },
    { $set: { role: 'seller', sellerProfile: { shopName: `${name} Studio`, shopSlug, bio: 'Independent creator of digital assets.', links: [], website: '', logoUrl: '', bannerUrl: '', payoutEmail: email } } },
  );
  return loginWith(email);
}

async function loginWith(email) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password: 'Str0ng!Passw0rd' });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function createProduct(owner, title, price, { approve = true, status } = {}) {
  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(owner.token))
    .send({
      title,
      description: `${title}: a complete asset pack for the seller dashboard tests.`,
      category: '3d-icons',
      tags: ['test'],
      price,
      ...(status ? { status } : {}),
      files: [{ fileName: 'pack.zip', storageKey: `private/sellers/${owner.user.id}/${title.length}.zip`, sizeBytes: 1024 }],
    });
  expect(created.status).toBe(201);
  if (!approve) return created.body.data;
  const approved = await request(app).post(`/api/v1/admin/products/${created.body.data.id}/approve`).set(bearer(admin.token)).send({});
  expect(approved.status).toBe(200);
  return approved.body.data;
}

/** Order through the API and mark it paid the way the verified webhook does, at a given paid date. */
async function buy(user, items, { paidAt = new Date(), pay = true } = {}) {
  const res = await request(app)
    .post('/api/v1/orders')
    .set(bearer(user.token))
    .send({ items: items.map(([p, quantity = 1]) => ({ productId: p.id, quantity })) });
  expect(res.status).toBe(201);
  const order = await Order.findById(res.body.data.id).lean();
  if (!pay) return order;
  const payment = await Payment.create({
    orderId: order._id,
    buyerId: order.buyerId,
    stripeCheckoutSessionId: `cs_test_seller_${order._id}`,
    stripePaymentIntentId: `pi_test_seller_${order._id}`,
    amount: order.total,
    status: 'succeeded',
    commission: order.platformFee,
  });
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        status: 'paid',
        paidAt,
        paymentId: payment._id,
        'items.$[].status': 'paid',
        downloads: order.items.map((i) => ({ itemId: i._id, productId: i.productId, tokenVersion: 1, maxDownloads: 20, usedCount: 0, revoked: false })),
      },
    },
  );
  return Order.findById(order._id).lean();
}

const dash = async (user, query = '') => {
  const res = await request(app).get(`/api/v1/dashboard/seller${query}`).set(bearer(user.token));
  expect(res.status).toBe(200);
  return res.body.data;
};
const monthKey = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const monthsAgo = (n) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 15, 12));
};

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  env.STRIPE_SECRET_KEY = env.STRIPE_SECRET_KEY || 'sk_test_seller_dashboard_fake';
  setStripeClient({ refunds: { create: async ({ amount }) => ({ id: `re_test_${amount}` }) } });

  admin = await loginAs('admin@pixelmart.dev');
  sellerA = await freshSeller('Seller Alpha', 'seller.alpha@example.com', 'seller-alpha');
  sellerB = await freshSeller('Seller Beta', 'seller.beta@example.com', 'seller-beta');
  buyer1 = await register('Buyer One', 'seller.dash.buyer1@example.com');
  buyer2 = await register('Buyer Two', 'seller.dash.buyer2@example.com');

  productA1 = await createProduct(sellerA, 'Alpha Icon Pack', 40);
  productA2 = await createProduct(sellerA, 'Alpha UI Kit', 25);
  productB1 = await createProduct(sellerB, 'Beta Template', 60);
  await createProduct(sellerA, 'Alpha Pending Pack', 10, { approve: false });
  const rejected = await createProduct(sellerA, 'Alpha Rejected Pack', 10, { approve: false });
  await request(app)
    .post(`/api/v1/admin/products/${rejected.id}/reject`)
    .set(bearer(admin.token))
    .send({ reason: 'Preview images are missing; please add screenshots of every screen.' });
  await createProduct(sellerA, 'Alpha Draft Pack', 10, { approve: false, status: 'draft' });
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Access', () => {
  it('requires a signed-in seller for every seller endpoint', async () => {
    for (const path of ['/api/v1/dashboard/seller', '/api/v1/seller/reviews', '/api/v1/seller/profile', '/api/v1/seller/orders']) {
      expect((await request(app).get(path)).status, path).toBe(401);
      expect((await request(app).get(path).set(bearer(buyer1.token))).status, path).toBe(403);
    }
    expect((await request(app).patch('/api/v1/seller/profile').set(bearer(buyer1.token)).send({ bio: 'x'.repeat(30) })).status).toBe(403);
  });
});

describe('Seller statistics', () => {
  it('starts with real zeros and product counts by status', async () => {
    const d = await dash(sellerA);
    expect(d.products.byStatus).toEqual({ draft: 1, pending_review: 1, approved: 2, rejected: 1, archived: 0 });
    expect(d.products.total).toBe(5);
    expect(d).toMatchObject({ verifiedSales: 0, unitsSold: 0, ordersCount: 0, revenue: { gross: 0, platformFee: 0, netEarnings: 0 } });
    expect(d.monthlyHistory).toHaveLength(12);
    expect(d.monthlyHistory.every((m) => m.gross === 0 && m.orders === 0)).toBe(true);
    expect(d.topProducts).toEqual([]);
    expect(d.reviews).toEqual({ total: 0, avgRating: 0, pendingReplies: 0 });
  });

  it('counts only verified sales of the seller’s own items, with the 10% / 90% split', async () => {
    // Two months ago: buyer1 buys A1 + B1 (mixed-seller order)
    await buy(buyer1, [[productA1], [productB1]], { paidAt: monthsAgo(2) });
    // This month: buyer2 buys 2× A2; buyer1 buys A1
    await buy(buyer2, [[productA2, 2]], { paidAt: monthsAgo(0) });
    const refundable = await buy(buyer1, [[productA1]], { paidAt: monthsAgo(0) });
    // Unpaid order is not a sale
    await buy(buyer2, [[productA1]], { pay: false });

    let a = await dash(sellerA);
    // A: 40 + 50 + 40 = 130 gross → 13 fee, 117 net
    expect(a.revenue).toEqual({ gross: 130, platformFee: 13, netEarnings: 117 });
    expect(a).toMatchObject({ unitsSold: 4, ordersCount: 3, verifiedSales: 3 });

    const b = await dash(sellerB);
    expect(b.revenue).toEqual({ gross: 60, platformFee: 6, netEarnings: 54 });
    expect(b).toMatchObject({ unitsSold: 1, ordersCount: 1 });
    expect(b.products.byStatus.approved).toBe(1);

    // Monthly history: oldest first, zero-filled, net of refunds
    const hist = a.monthlyHistory;
    expect(hist.map((m) => m.month)).toEqual([...Array(12)].map((_, i) => monthKey(monthsAgo(11 - i))));
    expect(hist.find((m) => m.month === monthKey(monthsAgo(2)))).toEqual({
      month: monthKey(monthsAgo(2)), orders: 1, unitsSold: 1, gross: 40, platformFee: 4, netEarnings: 36,
    });
    expect(hist.find((m) => m.month === monthKey(monthsAgo(0)))).toMatchObject({ orders: 2, unitsSold: 3, gross: 90, platformFee: 9, netEarnings: 81 });
    expect(hist.find((m) => m.month === monthKey(monthsAgo(1)))).toMatchObject({ orders: 0, gross: 0 });
    expect((await dash(sellerA, '?months=3')).monthlyHistory).toHaveLength(3);
    expect((await request(app).get('/api/v1/dashboard/seller?months=99').set(bearer(sellerA.token))).status).toBe(400);

    // Best sellers by units
    // Tie on units (2 each) is broken by earnings: Icon Pack 72 > UI Kit 45
    expect(a.topProducts.map((p) => [p.title, p.unitsSold, p.netEarnings])).toEqual([
      ['Alpha Icon Pack', 2, 72],
      ['Alpha UI Kit', 2, 45],
    ]);
    expect(a.topProducts[0]).toMatchObject({ productId: expect.any(String), rating: { avg: expect.any(Number), count: expect.any(Number) }, status: 'approved' });
    expect(a.topProducts.some((p) => p.title === 'Beta Template')).toBe(false);

    // A full refund removes that sale from totals and history
    const pay = await Payment.findOne({ orderId: refundable._id }).lean();
    expect((await request(app).post(`/api/v1/admin/payments/${pay._id}/refund`).set(bearer(admin.token)).send({})).status).toBe(200);
    a = await dash(sellerA);
    expect(a.revenue).toEqual({ gross: 90, platformFee: 9, netEarnings: 81 });
    expect(a.monthlyHistory.at(-1)).toMatchObject({ orders: 1, gross: 50 });
  });
});

describe('Seller sales (GET /seller/orders)', () => {
  it('shows only the seller’s own items from paid orders, net of refunds, without buyer contact details', async () => {
    const res = await request(app).get('/api/v1/seller/orders').set(bearer(sellerA.token));
    expect(res.status).toBe(200);
    const orders = res.body.data;
    expect(orders.every((o) => ['paid', 'fulfilled', 'partially_refunded', 'refunded'].includes(o.status))).toBe(true);
    expect(orders.every((o) => o.items.every((i) => i.sellerId === sellerA.user.id))).toBe(true);
    const mixed = orders.find((o) => o.items.some((i) => i.title === 'Alpha Icon Pack') && o.sellerGross === 40 && o.status === 'paid');
    expect(mixed).toMatchObject({ sellerGross: 40, platformFee: 4, sellerNet: 36, netSellerEarnings: 36, refundedShare: 0, buyer: { name: expect.any(String) } });
    expect(JSON.stringify(orders)).not.toMatch(/Beta Template|@example\.com|storageKey/);

    const refunded = orders.find((o) => o.status === 'refunded');
    expect(refunded).toMatchObject({ netGross: 0, netSellerEarnings: 0, refundedShare: 40 });

    // Unpaid orders only when explicitly requested
    expect(orders.some((o) => o.status === 'pending')).toBe(false);
    const pending = await request(app).get('/api/v1/seller/orders?status=pending').set(bearer(sellerA.token));
    expect(pending.body.data.every((o) => o.status === 'pending')).toBe(true);

    const b = await request(app).get('/api/v1/seller/orders').set(bearer(sellerB.token));
    expect(b.body.data).toHaveLength(1);
    expect(b.body.data[0].items.map((i) => i.title)).toEqual(['Beta Template']);
  });
});

describe('Seller reviews (GET /seller/reviews)', () => {
  beforeAll(async () => {
    const post = (user, product, rating, comment) =>
      request(app).post(`/api/v1/products/${product.id}/reviews`).set(bearer(user.token)).send({ rating, comment });
    expect((await post(buyer1, productA1, 5, 'Beautiful icons, very consistent style.')).status).toBe(201);
    expect((await post(buyer2, productA2, 3, 'Good kit but some components feel unfinished.')).status).toBe(201);
    expect((await post(buyer1, productB1, 4, 'Solid template with clean code structure.')).status).toBe(201);
  });

  it('lists reviews on the seller’s own products with rating summary, filters and sorting', async () => {
    const res = await request(app).get('/api/v1/seller/reviews').set(bearer(sellerA.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((r) => [productA1.id, productA2.id].includes(r.productId))).toBe(true);
    expect(res.body.data[0]).toMatchObject({ product: { title: expect.any(String) }, buyer: { name: expect.any(String) }, status: 'published' });
    expect(res.body.meta).toMatchObject({ total: 2, avgRating: 4, publishedCount: 2, ratingCounts: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 1 } });

    const byProduct = await request(app).get(`/api/v1/seller/reviews?productId=${productA2.id}`).set(bearer(sellerA.token));
    expect(byProduct.body.data.map((r) => r.rating)).toEqual([3]);
    expect(byProduct.body.meta).toMatchObject({ avgRating: 3, ratingCounts: { 3: 1, 5: 0 } });

    const fiveStar = await request(app).get('/api/v1/seller/reviews?rating=5').set(bearer(sellerA.token));
    expect(fiveStar.body.data.map((r) => r.productId)).toEqual([productA1.id]);
    expect(fiveStar.body.meta.ratingCounts).toMatchObject({ 3: 1, 5: 1 }); // summary ignores the rating filter

    const lowest = await request(app).get('/api/v1/seller/reviews?sort=lowest').set(bearer(sellerA.token));
    expect(lowest.body.data.map((r) => r.rating)).toEqual([3, 5]);

    expect((await request(app).get('/api/v1/seller/reviews?rating=6').set(bearer(sellerA.token))).status).toBe(400);

    // Another seller's product cannot be used as a filter, and B sees only B's reviews
    expect((await request(app).get(`/api/v1/seller/reviews?productId=${productB1.id}`).set(bearer(sellerA.token))).status).toBe(404);
    const b = await request(app).get('/api/v1/seller/reviews').set(bearer(sellerB.token));
    expect(b.body.data.map((r) => r.productId)).toEqual([productB1.id]);

    const dashA = await dash(sellerA);
    expect(dashA.reviews).toMatchObject({ total: 2, avgRating: 4, pendingReplies: 2 });
  });
});

describe('Seller profile (GET/PATCH /seller/profile)', () => {
  it('reads and updates only the caller’s own store; slug stays fixed', async () => {
    const me = await request(app).get('/api/v1/seller/profile').set(bearer(sellerA.token));
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ shopName: 'Seller Alpha Studio', shopSlug: 'seller-alpha', userId: sellerA.user.id });

    const patch = (user, body) => request(app).patch('/api/v1/seller/profile').set(bearer(user.token)).send(body);
    const updated = await patch(sellerA, {
      shopName: 'Alpha Design Co',
      bio: 'We craft icon systems and UI kits for product teams.',
      website: 'https://alpha.example.com',
      links: ['https://dribbble.com/alpha'],
      logoUrl: '',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ shopName: 'Alpha Design Co', shopSlug: 'seller-alpha', website: 'https://alpha.example.com' });

    expect((await patch(sellerA, { shopSlug: 'stolen-slug' })).status).toBe(400);
    expect((await patch(sellerA, { role: 'admin' })).status).toBe(400);
    expect((await patch(sellerA, { website: 'javascript:alert(1)' })).status).toBe(400);
    expect((await patch(sellerA, { bio: 'too short' })).status).toBe(400);
    expect((await patch(sellerA, {})).status).toBe(400);
    expect((await patch(sellerA, { links: Array(11).fill('https://a.example.com') })).status).toBe(400);

    const b = await request(app).get('/api/v1/seller/profile').set(bearer(sellerB.token));
    expect(b.body.data).toMatchObject({ shopName: 'Seller Beta Studio', shopSlug: 'seller-beta' });

    const stored = await User.findById(sellerA.user.id).lean();
    expect(stored.role).toBe('seller');
    expect(stored.sellerProfile).toMatchObject({ shopName: 'Alpha Design Co', shopSlug: 'seller-alpha' });
    expect((await dash(sellerA)).storeStatus.sellerProfile.shopName).toBe('Alpha Design Co');
  });
});
