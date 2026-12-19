import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { ensureIndexes, INDEX_SPECS, OBSOLETE_INDEXES } from '../src/db/indexes.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';
import { env } from '../src/config/env.js';
import { setStripeClient } from '../src/config/stripe.js';
import { Order } from '../src/models/Order.js';
import { Payment } from '../src/models/Payment.js';
import { Product } from '../src/models/Product.js';
import { Review } from '../src/models/Review.js';
import { User } from '../src/models/User.js';
import { syncAllSalesStats } from '../src/db/syncStats.js';

/**
 * Challenge 3: index set + repeatable index script, query plans that use the
 * indexes, and aggregation pipelines that count only verified, refund-adjusted
 * records.
 */

let replSet;
let app;
let admin;
let seller;
let buyer;
let pA;
let pB;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

/** Name of every index the winning plan scans (empty → collection scan). */
function indexNamesInPlan(plan) {
  const names = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    // IXSCAN, EXPRESS_IXSCAN (MongoDB 8 single-document fast path), COUNT_SCAN, TEXT_MATCH
    if (/IXSCAN|COUNT_SCAN|TEXT_MATCH/.test(node.stage ?? '')) names.push(node.indexName ?? node.keyPattern ?? node.stage);
    if (node.stage === 'COLLSCAN') names.push('COLLSCAN');
    for (const v of Object.values(node)) if (typeof v === 'object') walk(v);
  };
  walk(plan);
  return names;
}
const planOf = async (query) => indexNamesInPlan((await query.explain('queryPlanner')).queryPlanner.winningPlan);

async function buy(user, items) {
  const res = await request(app)
    .post('/api/v1/orders')
    .set(bearer(user.token))
    .send({ items: items.map(([p, quantity = 1]) => ({ productId: p.id, quantity })) });
  expect(res.status).toBe(201);
  const order = await Order.findById(res.body.data.id).lean();
  const payment = await Payment.create({
    orderId: order._id,
    buyerId: order.buyerId,
    stripeCheckoutSessionId: `cs_test_db_${order._id}`,
    stripePaymentIntentId: `pi_test_db_${order._id}`,
    amount: order.total,
    status: 'succeeded',
    commission: order.platformFee,
    stripeEventIds: [`evt_db_${order._id}`],
  });
  await Order.updateOne(
    { _id: order._id },
    { $set: { status: 'paid', paidAt: new Date(), paymentId: payment._id, 'items.$[].status': 'paid' } },
  );
  // Same counter updates the verified webhook makes
  for (const i of order.items) await Product.updateOne({ _id: i.productId }, { $inc: { 'stats.salesCount': i.quantity, 'stats.revenue': i.lineTotal } });
  await User.updateOne({ _id: order.buyerId }, { $inc: { 'stats.totalOrders': 1, 'stats.totalSpent': order.total } });
  return { order, payment };
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();
  env.STRIPE_SECRET_KEY = env.STRIPE_SECRET_KEY || 'sk_test_db_optimization_fake';
  setStripeClient({ refunds: { create: async ({ amount }, opts) => ({ id: `re_test_${opts?.idempotencyKey ?? amount}` }) } });

  const login = async (email, password = DEMO_PASSWORD) => {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    return { token: res.body.data.accessToken, user: res.body.data.user };
  };
  admin = await login('admin@pixelmart.dev');
  seller = await login('seller@pixelmart.dev');
  const reg = await request(app).post('/api/v1/auth/register').send({ name: 'Stats Buyer', email: 'db.stats.buyer@example.com', password: 'Str0ng!Passw0rd' });
  buyer = { token: reg.body.data.accessToken, user: reg.body.data.user };

  const make = async (title, price) => {
    const res = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller.token))
      .send({
        title,
        description: `${title} for the aggregation and index tests.`,
        category: '3d-icons',
        tags: ['dbtest'],
        price,
        files: [{ fileName: 'a.zip', storageKey: `private/sellers/${seller.user.id}/${title.length}-db.zip`, sizeBytes: 10 }],
      });
    expect(res.status).toBe(201);
    return (await request(app).post(`/api/v1/admin/products/${res.body.data.id}/approve`).set(bearer(admin.token)).send({})).body.data;
  };
  pA = await make('Aggregation Alpha Pack', 20);
  pB = await make('Aggregation Beta Pack', 50);
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Index setup (repeatable)', () => {
  it('creates every index and is a no-op on the second run', async () => {
    const db = mongoose.connection.db;
    for (const [coll, specs] of Object.entries(INDEX_SPECS)) {
      const names = (await db.collection(coll).indexes()).map((i) => i.name);
      for (const s of specs) {
        // Better Auth may own an identical email index under its own name
        if (coll === 'users' && s.options.name === 'uniq_user_email') continue;
        expect(names, `${coll}.${s.options.name}`).toContain(s.options.name);
      }
    }
    const again = await ensureIndexes();
    expect(again.created).toEqual([]);
    expect(again.conflicts).toEqual([]);
    expect(again.dropped).toEqual([]);
  });

  it('creates the partial unique index that shares its keys with another index', async () => {
    const ix = (await mongoose.connection.db.collection('payments').indexes()).find((i) => i.name === 'uniq_open_payment_per_order');
    expect(ix).toMatchObject({ unique: true, partialFilterExpression: { status: 'requires_payment' } });
    const orderId = new mongoose.Types.ObjectId();
    const base = { orderId, buyerId: buyer.user.id, amount: 1, commission: 0.1, status: 'requires_payment' };
    await Payment.create({ ...base, stripeCheckoutSessionId: 'cs_test_open_1' });
    await expect(Payment.create({ ...base, stripeCheckoutSessionId: 'cs_test_open_2' })).rejects.toThrow(/duplicate key/);
    await Payment.create({ ...base, status: 'expired', stripeCheckoutSessionId: 'cs_test_open_3' }); // closed ones are fine
  });

  it('keeps exactly one text index on products and $text search works', async () => {
    const text = (await mongoose.connection.db.collection('products').indexes()).filter((i) => i.key._fts === 'text');
    expect(text.map((i) => i.name)).toEqual(['products_text_search']);
    expect(Object.keys(text[0].weights).sort()).toEqual(['description', 'tags', 'title']);
    const hits = await Product.find({ $text: { $search: 'aggregation' } }).lean();
    expect(hits.map((p) => p.title).sort()).toEqual(['Aggregation Alpha Pack', 'Aggregation Beta Pack']);
  });

  it('dry-runs, reports and (only when asked) drops obsolete indexes; never touches unknown ones or documents', async () => {
    const db = mongoose.connection.client.db('pixelmart_index_script_test');
    await db.collection('orders').insertOne({ orderNumber: 'X-1', status: 'paid' });
    await db.collection('orders').createIndex({ status: 1 }, { name: 'idx_order_status' }); // obsolete (covered by status+paidAt)
    await db.collection('orders').createIndex({ orderNumber: 1, status: 1 }, { name: 'handmade_index' }); // not ours
    await db.collection('reviews').createIndex({ rating: 1 }, { name: 'idx_review_buyer' }); // our name, other keys

    const dry = await ensureIndexes(db, { dryRun: true });
    expect(dry.created.length).toBeGreaterThan(10);
    expect(dry.created.every((c) => c.endsWith('(dry run)'))).toBe(true);
    expect((await db.collection('orders').indexes()).map((i) => i.name).sort()).toEqual(['_id_', 'handmade_index', 'idx_order_status']);

    const run = await ensureIndexes(db);
    expect(run.obsolete).toEqual(['orders.idx_order_status']);
    expect(run.dropped).toEqual([]);
    expect(run.unknown).toContain('orders.handmade_index');
    expect(run.conflicts).toEqual(['reviews.idx_review_buyer: an index with this name exists with a different definition']);

    const drop = await ensureIndexes(db, { dropObsolete: true });
    expect(drop.dropped).toEqual(['orders.idx_order_status']);
    const names = (await db.collection('orders').indexes()).map((i) => i.name);
    expect(names).toContain('handmade_index');
    expect(names).not.toContain('idx_order_status');
    expect(await db.collection('orders').countDocuments()).toBe(1);
    await db.dropDatabase();
  });

  it('has no index that is a leading prefix of another non-unique index on the same collection', () => {
    for (const [coll, specs] of Object.entries(INDEX_SPECS)) {
      const plain = specs.filter((s) => !s.options.unique && !s.options.partialFilterExpression && !Object.values(s.keys).includes('text'));
      for (const a of plain) {
        for (const b of plain) {
          if (a === b) continue;
          const ak = Object.entries(a.keys);
          const bk = Object.entries(b.keys);
          const isPrefix = ak.length < bk.length && ak.every(([k, v], i) => bk[i][0] === k && bk[i][1] === v);
          expect(isPrefix, `${coll}: ${a.options.name} is a prefix of ${b.options.name}`).toBe(false);
        }
      }
    }
    // Obsolete names are never also current names
    for (const [coll, names] of Object.entries(OBSOLETE_INDEXES)) {
      const current = INDEX_SPECS[coll].map((s) => s.options.name);
      for (const n of names) expect(current).not.toContain(n);
    }
  });
});

describe('Frequent queries use indexes (no collection scans)', () => {
  it('picks the intended index for each hot query', async () => {
    const sellerId = new mongoose.Types.ObjectId(seller.user.id);
    const buyerId = new mongoose.Types.ObjectId(buyer.user.id);
    const cases = [
      ['catalog newest', Product.find({ status: 'approved' }).sort({ createdAt: -1 }).limit(20), 'idx_product_status_created'],
      ['category page', Product.find({ status: 'approved', category: '3d-icons' }).sort({ createdAt: -1 }).limit(20), 'idx_product_status_category_created'],
      ['best-selling', Product.find({ status: 'approved' }).sort({ 'stats.salesCount': -1, createdAt: -1 }).limit(8), 'idx_product_status_sales'],
      ['seller products', Product.find({ sellerId, status: 'approved' }).sort({ createdAt: -1 }), 'idx_product_seller_status_created'],
      ['product page', Product.findOne({ slug: 'aggregation-alpha-pack', status: 'approved' }), 'uniq_product_slug'],
      ['buyer orders', Order.find({ buyerId }).sort({ createdAt: -1 }).limit(20), 'idx_order_buyer'],
      ['seller sales', Order.find({ 'items.sellerId': sellerId, status: { $in: ['paid', 'fulfilled'] } }).sort({ paidAt: -1 }), 'idx_order_seller_status_paid'],
      ['admin orders by status', Order.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(20), 'idx_order_status_created'],
      ['admin orders', Order.find({}).sort({ createdAt: -1 }).limit(20), 'idx_order_created'],
      ['payments by status', Payment.find({ status: 'succeeded' }).sort({ createdAt: -1 }).limit(20), 'idx_payment_status_created'],
      ['refund webhook', Payment.findOne({ stripePaymentIntentId: 'pi_x' }), 'idx_payment_intent'],
      ['product reviews', Review.find({ productId: new mongoose.Types.ObjectId(pA.id), status: 'published' }).sort({ createdAt: -1 }), 'idx_review_product'],
      ['admin users', User.find({ role: 'seller', status: 'active' }).sort({ createdAt: -1 }), 'idx_user_role_status_created'],
      ['login', User.findOne({ email: 'buyer@pixelmart.dev' }), null],
    ];
    for (const [label, query, expected] of cases) {
      const used = await planOf(query);
      expect(used, label).not.toContain('COLLSCAN');
      if (expected) expect(used, label).toContain(expected);
    }
  });
});

describe('Aggregation pipelines with verified, refund-adjusted records', () => {
  it('product performance, category distribution, ratings and counters follow refunds', async () => {
    const full = await buy(buyer, [[pA, 2]]); // 40, refunded fully below
    const partial = await buy(buyer, [[pB]]); // 50, half refunded below
    await buy(buyer, [[pA]]); // 20
    // An unpaid order is not a sale
    await request(app).post('/api/v1/orders').set(bearer(buyer.token)).send({ items: [{ productId: pB.id, quantity: 5 }] });

    const perf = async () => {
      const d = (await request(app).get('/api/v1/dashboard/admin').set(bearer(admin.token))).body.data;
      return { d, a: d.productPerformance.find((p) => p.productId === pA.id), b: d.productPerformance.find((p) => p.productId === pB.id) };
    };

    let { d, a, b } = await perf();
    expect(a).toMatchObject({ orders: 2, unitsSold: 3, revenue: 60, commission: 6, category: '3d-icons' });
    expect(b).toMatchObject({ orders: 1, unitsSold: 1, revenue: 50 });
    const icons = d.categoryDistribution.find((c) => c.category === '3d-icons');
    expect(icons.unitsSold).toBeGreaterThanOrEqual(4);
    expect(icons.approvedProducts).toBe(await Product.countDocuments({ category: '3d-icons', status: 'approved' }));
    expect(d.categoryDistribution.reduce((n, c) => n + c.products, 0)).toBe(await Product.countDocuments());

    // Full refund of the 2×A order, half refund of the B order
    const r1 = await request(app).post(`/api/v1/admin/payments/${full.payment._id}/refund`).set(bearer(admin.token)).send({ reason: 'Duplicate purchase' });
    expect(r1.status).toBe(200);
    const r2 = await request(app).post(`/api/v1/admin/payments/${partial.payment._id}/refund`).set(bearer(admin.token)).send({ amount: 25, reason: 'Partial goodwill refund' });
    expect(r2.status).toBe(200);

    ({ d, a, b } = await perf());
    expect(a).toMatchObject({ orders: 1, unitsSold: 1, revenue: 20, commission: 2 });
    expect(b).toMatchObject({ orders: 1, unitsSold: 1, revenue: 25, commission: 2.5 });

    // Denormalised counters used for best-selling/trending are rebuilt from orders
    expect((await Product.findById(pA.id).lean()).stats).toMatchObject({ salesCount: 1, revenue: 20 });
    expect((await Product.findById(pB.id).lean()).stats).toMatchObject({ salesCount: 1, revenue: 25 });
    expect((await User.findById(buyer.user.id).lean()).stats).toMatchObject({ totalOrders: 2, totalSpent: 45 });

    // Buyer and seller dashboards agree with the same rules
    const bd = (await request(app).get('/api/v1/dashboard/buyer').set(bearer(buyer.token))).body.data;
    expect(bd).toMatchObject({ totalSpent: 45, totalRefunded: 65 });

    // Platform totals equal a direct recomputation over verified orders
    const sold = await Order.find({ status: { $in: ['paid', 'fulfilled', 'partially_refunded'] } }).lean();
    const net = sold.reduce((n, o) => n + o.total - (o.refundedAmount || 0), 0);
    expect(d.orders.gmv).toBeCloseTo(net, 2);
    expect(d.monthly.reduce((n, m) => n + m.gmv, 0)).toBeCloseTo(net, 2);
  });

  it('average rating counts only published reviews', async () => {
    await request(app).post(`/api/v1/products/${pA.id}/reviews`).set(bearer(buyer.token)).send({ rating: 5, comment: 'Great pack, worked out of the box.' }).expect(201);
    const r = await request(app).post(`/api/v1/products/${pB.id}/reviews`).set(bearer(buyer.token)).send({ rating: 1, comment: 'Files were missing from the archive.' });
    expect(r.status).toBe(201);

    const before = (await request(app).get('/api/v1/dashboard/admin').set(bearer(admin.token))).body.data.reviews;
    await request(app).post(`/api/v1/admin/reviews/${r.body.data.id}/hide`).set(bearer(admin.token)).send({ reason: 'Hidden for the rating aggregation test.' }).expect(200);
    const after = (await request(app).get('/api/v1/dashboard/admin').set(bearer(admin.token))).body.data.reviews;

    expect(after.published).toBe(before.published - 1);
    expect(after.hidden).toBe(before.hidden + 1);
    expect(after.distribution[1]).toBe(before.distribution[1] - 1);
    const published = await Review.find({ status: 'published' }).lean();
    expect(after.avgRating).toBeCloseTo(published.reduce((n, x) => n + x.rating, 0) / published.length, 2);
    // Product rating ignores the hidden review
    expect((await Product.findById(pB.id).lean()).rating).toEqual({ avg: 0, count: 0 });
    expect((await Product.findById(pA.id).lean()).rating).toEqual({ avg: 5, count: 1 });
  });
});

describe('Sales counter repair (npm run db:sync-stats)', () => {
  it('dry-runs without writing, then rebuilds inflated counters from verified orders only', async () => {
    await Product.updateOne({ _id: pA.id }, { $set: { 'stats.salesCount': 999 } }); // e.g. a refund before this fix
    const dry = await syncAllSalesStats({ dryRun: true });
    expect(dry.productsChanged).toBeGreaterThanOrEqual(1);
    expect((await Product.findById(pA.id).lean()).stats.salesCount).toBe(999);

    const ordersBefore = await Order.find({}).lean();
    await syncAllSalesStats();
    expect((await Product.findById(pA.id).lean()).stats).toMatchObject({ salesCount: 1, revenue: 20 });
    expect((await syncAllSalesStats({ dryRun: true })).productsChanged).toBe(0);
    expect(await Order.find({}).lean()).toEqual(ordersBefore); // orders untouched
  });
});
