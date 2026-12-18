import { describe, it, expect, beforeAll, afterAll } from 'vitest';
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

let replSet;
let app;

let buyer;
let otherBuyer;
let seller1;
let seller2;
let admin;

let product1;
let product2;
let paidOrder;
let unpaidOrder;

const realStripe = new Stripe('sk_test_mock_reviews');
const TEST_WEBHOOK_SECRET = 'whsec_test_reviews_dashboards_123456';

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function loginAs(email, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function createApprovedProduct(sellerToken, payload) {
  // Submitted products must ship at least one digital file in the seller's own namespace.
  const owner = sellerToken === seller2.token ? seller2 : seller1;
  const files = payload.files ?? [
    { fileName: 'asset.zip', storageKey: `private/sellers/${owner.user.id}/asset.zip`, sizeBytes: 1024 },
  ];
  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(sellerToken))
    .send({ ...payload, files });
  expect(created.status).toBe(201);
  const approved = await request(app)
    .post(`/api/v1/admin/products/${created.body.data.id}/approve`)
    .set(bearer(admin.token))
    .send({});
  expect(approved.status).toBe(200);
  return approved.body.data;
}

async function payOrderViaWebhook(order, buyerToken, eventId) {
  const checkoutRes = await request(app)
    .post('/api/v1/payments/checkout')
    .set(bearer(buyerToken))
    .send({ orderId: order.id });
  expect(checkoutRes.status).toBe(200);

  const payload = JSON.stringify({
    id: eventId,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: checkoutRes.body.data.sessionId,
        payment_status: 'paid',
        payment_intent: `pi_${eventId}`,
        amount_total: Math.round(order.total * 100),
        metadata: {
          orderId: order.id,
          paymentId: checkoutRes.body.data.paymentId,
        },
      },
    },
  });
  const signature = realStripe.webhooks.generateTestHeaderString({
    payload,
    secret: TEST_WEBHOOK_SECRET,
  });

  const whRes = await request(app)
    .post('/api/v1/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', signature)
    .send(payload);
  expect(whRes.status).toBe(200);
}

beforeAll(async () => {
  env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  env.STRIPE_SECRET_KEY = 'sk_test_mock_reviews';

  let seq = 0;
  setStripeClient({
    webhooks: realStripe.webhooks,
    checkout: {
      sessions: {
        async create() {
          seq += 1;
          return {
            id: `cs_rev_${seq}`,
            url: `https://checkout.stripe.test/pay/cs_rev_${seq}`,
            payment_intent: `pi_rev_${seq}`,
          };
        },
      },
    },
  });

  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  buyer = await loginAs('buyer@pixelmart.dev');
  seller1 = await loginAs('seller@pixelmart.dev');
  seller2 = await loginAs('seller2@pixelmart.dev');
  admin = await loginAs('admin@pixelmart.dev');

  const regOther = await request(app).post('/api/v1/auth/register').send({
    name: 'Second Buyer',
    email: 'buyer2-rev@test.local',
    password: 'Secret123!',
  });
  expect(regOther.status).toBe(201);
  otherBuyer = { token: regOther.body.data.accessToken, user: regOther.body.data.user };

  product1 = await createApprovedProduct(seller1.token, {
    title: 'Vector Icons Pro',
    description: 'Clean 1000+ vector icon set for web and mobile applications.',
    category: '3d-icons',
    price: 40,
  });

  product2 = await createApprovedProduct(seller2.token, {
    title: 'SaaS Admin Kit',
    description: 'Complete Next.js and Tailwind admin dashboard starter kit.',
    category: 'code-templates',
    price: 60,
  });

  // Buyer purchases product1 and product2
  const orderRes = await request(app)
    .post('/api/v1/orders')
    .set(bearer(buyer.token))
    .send({
      items: [
        { productId: product1.id, qty: 1 },
        { productId: product2.id, qty: 1 },
      ],
    });
  expect(orderRes.status).toBe(201);
  paidOrder = orderRes.body.data;
  await payOrderViaWebhook(paidOrder, buyer.token, 'evt_rev_paid_1');

  // otherBuyer has a pending (unpaid) order for product1
  const unpaidRes = await request(app)
    .post('/api/v1/orders')
    .set(bearer(otherBuyer.token))
    .send({ items: [{ productId: product1.id, qty: 1 }] });
  expect(unpaidRes.status).toBe(201);
  unpaidOrder = unpaidRes.body.data;
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Verified-Purchase Reviews & Ratings', () => {
  let reviewId;

  it('rejects review without verified paid purchase (403) and blocks seller reviewing own product', async () => {
    // otherBuyer only has a pending (unpaid) order -> 403
    const unpaidAttempt = await request(app)
      .post(`/api/v1/products/${product1.id}/reviews`)
      .set(bearer(otherBuyer.token))
      .send({
        orderId: unpaidOrder.id,
        rating: 5,
        title: 'Nice',
        comment: 'Trying to review an unpaid pending order here.',
      });
    expect(unpaidAttempt.status).toBe(403);

    // seller1 reviewing own product -> 403
    const selfAttempt = await request(app)
      .post(`/api/v1/products/${product1.id}/reviews`)
      .set(bearer(seller1.token))
      .send({
        rating: 5,
        comment: 'Seller trying to boost own product rating.',
      });
    expect(selfAttempt.status).toBe(403);
  });

  it('allows verified buyer to review, updates product rating, and prevents duplicate review (409)', async () => {
    const createRes = await request(app)
      .post(`/api/v1/products/${product1.id}/reviews`)
      .set(bearer(buyer.token))
      .send({
        rating: 5,
        title: 'Super crisp icons',
        comment: 'Used these icons across three client projects. Worth every dollar.',
      });
    expect(createRes.status).toBe(201);
    reviewId = createRes.body.data.id;
    expect(createRes.body.data.rating).toBe(5);
    expect(createRes.body.data.orderId).toBe(paidOrder.id);

    // Product rating denormalized immediately
    const prodRes = await request(app).get(`/api/v1/products/${product1.slug}`);
    expect(prodRes.status).toBe(200);
    expect(prodRes.body.data.rating).toEqual({ avg: 5, count: 1 });

    // Duplicate review on same purchase -> 409
    const dupRes = await request(app)
      .post(`/api/v1/products/${product1.id}/reviews`)
      .set(bearer(buyer.token))
      .send({
        rating: 4,
        comment: 'Trying to submit a duplicate review for the same order.',
      });
    expect(dupRes.status).toBe(409);
  });

  it('lists published product reviews (public) and own reviews (GET /v1/reviews/mine)', async () => {
    const pub = await request(app).get(`/api/v1/products/${product1.id}/reviews?sort=highest&page=1&limit=10`);
    expect(pub.status).toBe(200);
    expect(pub.body.data).toHaveLength(1);
    expect(pub.body.meta).toMatchObject({ page: 1, limit: 10, total: 1 });

    const mine = await request(app).get('/api/v1/reviews/mine').set(bearer(buyer.token));
    expect(mine.status).toBe(200);
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0].product.slug).toBe(product1.slug);
  });

  it('enforces review ownership on PATCH/DELETE and recomputes rating on edit', async () => {
    expect(
      (
        await request(app)
          .patch(`/api/v1/reviews/${reviewId}`)
          .set(bearer(otherBuyer.token))
          .send({ rating: 1 })
      ).status,
    ).toBe(403);

    const updated = await request(app)
      .patch(`/api/v1/reviews/${reviewId}`)
      .set(bearer(buyer.token))
      .send({ rating: 3, comment: 'Updated review: good icons but needs more dark variants.' });
    expect(updated.status).toBe(200);
    expect(updated.body.data.rating).toBe(3);

    const prodRes = await request(app).get(`/api/v1/products/${product1.slug}`);
    expect(prodRes.body.data.rating).toEqual({ avg: 3, count: 1 });
  });

  it('allows product owner seller to reply (403 for other seller)', async () => {
    const wrongSeller = await request(app)
      .post(`/api/v1/reviews/${reviewId}/reply`)
      .set(bearer(seller2.token))
      .send({ text: 'Not my product reply' });
    expect(wrongSeller.status).toBe(403);

    const ownerReply = await request(app)
      .post(`/api/v1/reviews/${reviewId}/reply`)
      .set(bearer(seller1.token))
      .send({ text: 'Thanks for the feedback! Dark variants are coming in v1.1.' });
    expect(ownerReply.status).toBe(200);
    expect(ownerReply.body.data.reply.text).toContain('Dark variants');
  });

  it('admin hide/republish and delete update public visibility and product rating', async () => {
    // Non-admin cannot hide -> 403
    expect(
      (await request(app).post(`/api/v1/admin/reviews/${reviewId}/hide`).set(bearer(buyer.token)).send({})).status,
    ).toBe(403);

    // Hide review -> rating resets to 0/0 and hidden from public
    const hideRes = await request(app)
      .post(`/api/v1/admin/reviews/${reviewId}/hide`)
      .set(bearer(admin.token))
      .send({ status: 'hidden' });
    expect(hideRes.status).toBe(200);
    expect(hideRes.body.data.status).toBe('hidden');

    const pubAfterHide = await request(app).get(`/api/v1/products/${product1.id}/reviews`);
    expect(pubAfterHide.body.data).toHaveLength(0);

    const prodAfterHide = await request(app).get(`/api/v1/products/${product1.slug}`);
    expect(prodAfterHide.body.data.rating).toEqual({ avg: 0, count: 0 });

    // Admin list sees hidden review
    const adminList = await request(app).get('/api/v1/admin/reviews?status=hidden').set(bearer(admin.token));
    expect(adminList.status).toBe(200);
    expect(adminList.body.data).toHaveLength(1);

    // Republish -> rating restored
    const republish = await request(app)
      .post(`/api/v1/admin/reviews/${reviewId}/hide`)
      .set(bearer(admin.token))
      .send({ status: 'published' });
    expect(republish.status).toBe(200);

    // Author deletes review -> rating returns to 0/0
    const del = await request(app).delete(`/api/v1/reviews/${reviewId}`).set(bearer(buyer.token));
    expect(del.status).toBe(200);

    const prodAfterDel = await request(app).get(`/api/v1/products/${product1.slug}`);
    expect(prodAfterDel.body.data.rating).toEqual({ avg: 0, count: 0 });
  });
});

describe('Live Aggregation Dashboards (Buyer, Seller, Admin)', () => {
  beforeAll(async () => {
    // Add one published review on product2 so seller2's dashboard has a live review & pending reply
    const rev = await request(app)
      .post(`/api/v1/products/${product2.id}/reviews`)
      .set(bearer(buyer.token))
      .send({ rating: 4, comment: 'Solid SaaS admin kit, saved us days of setup.' });
    expect(rev.status).toBe(201);
  });

  it('enforces RBAC on dashboard endpoints', async () => {
    expect((await request(app).get('/api/v1/dashboard/buyer')).status).toBe(401);
    expect((await request(app).get('/api/v1/dashboard/seller').set(bearer(buyer.token))).status).toBe(403);
    expect((await request(app).get('/api/v1/dashboard/admin').set(bearer(buyer.token))).status).toBe(403);
    expect((await request(app).get('/api/v1/dashboard/admin').set(bearer(seller1.token))).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/stats').set(bearer(seller1.token))).status).toBe(403);
  });

  it('GET /v1/dashboard/buyer returns live aggregated purchase & download stats', async () => {
    const res = await request(app).get('/api/v1/dashboard/buyer').set(bearer(buyer.token));
    expect(res.status).toBe(200);
    expect(res.body.data.ordersCount).toBe(1);
    expect(res.body.data.totalSpent).toBe(100); // 40 + 60
    expect(res.body.data.activeDownloadsCount).toBe(2);
    expect(res.body.data.reviewsCount).toBe(1);
    expect(res.body.data.recentOrders).toHaveLength(1);
    expect(res.body.data.recentOrders[0].id).toBe(paidOrder.id);
  });

  it('GET /v1/dashboard/seller returns live 90% revenue, trend, top products & review counts', async () => {
    const res = await request(app).get('/api/v1/dashboard/seller?days=30').set(bearer(seller2.token));
    expect(res.status).toBe(200);
    expect(res.body.data.revenue).toEqual({
      gross: 60,
      platformFee: 6,
      netEarnings: 54,
    });
    expect(res.body.data.unitsSold).toBe(1);
    expect(res.body.data.ordersCount).toBe(1);
    expect(res.body.data.salesTrend.length).toBeGreaterThanOrEqual(1);
    expect(res.body.data.topProducts[0].productId).toBe(product2.id);
    expect(res.body.data.products.byStatus.approved).toBe(1);
    expect(res.body.data.reviews).toEqual({ total: 1, avgRating: 4, pendingReplies: 1 });
    expect(res.body.data.storeStatus.sellerProfile.shopSlug).toBe('novatemplates');
  });

  it('GET /v1/dashboard/admin & /v1/admin/stats return live platform aggregations', async () => {
    const dash = await request(app).get('/api/v1/dashboard/admin').set(bearer(admin.token));
    expect(dash.status).toBe(200);
    expect(dash.body.data.users.total).toBe(5); // 4 seeded + otherBuyer
    expect(dash.body.data.products.byStatus.approved).toBe(2);
    expect(dash.body.data.orders.gmv).toBe(100);
    expect(dash.body.data.orders.platformCommission).toBe(10);
    expect(dash.body.data.orders.sellerNet).toBe(90);
    expect(dash.body.data.payments.succeededVolume).toBe(100);
    expect(dash.body.data.topSellers.length).toBeGreaterThanOrEqual(2);

    const stats = await request(app).get('/api/v1/admin/stats?days=7').set(bearer(admin.token));
    expect(stats.status).toBe(200);
    expect(stats.body.data.orders.gmv).toBe(100);
    expect(stats.body.data.orders.commission).toBe(10);

    const badRange = await request(app)
      .get('/api/v1/admin/stats?from=2027-01-10T00:00:00Z&to=2027-01-01T00:00:00Z')
      .set(bearer(admin.token));
    expect(badRange.status).toBe(400);
  });
});
