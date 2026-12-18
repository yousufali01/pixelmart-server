import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';
import { env } from '../src/config/env.js';
import { Product } from '../src/models/Product.js';
import { Order } from '../src/models/Order.js';

/** Product moderation: admin queue & actions, rejection reasons, ownership, re-approval, file checks. */

let replSet;
let app;
let buyer;
let seller1;
let seller2;
let admin;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const REASON = 'Preview images are blurry; please upload sharp 1600px screenshots.';

async function loginAs(email) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function createProduct(owner, overrides = {}) {
  const res = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(owner.token))
    .send({
      title: `Moderation Kit ${Math.random().toString(36).slice(2, 8)}`,
      description: 'A dashboard UI kit with 120 screens, light and dark themes and Figma variables.',
      category: '3d-icons',
      tags: ['ui', 'figma'],
      price: 29,
      files: [{ fileName: 'kit.zip', storageKey: `private/sellers/${owner.user.id}/kit.zip`, sizeBytes: 2048 }],
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body.data;
}

const admin_ = (method, path) => request(app)[method](`/api/v1/admin/products${path}`);

beforeAll(async () => {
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
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Admin-only moderation endpoints', () => {
  it('rejects anonymous (401), buyers and sellers (403) on every admin product route', async () => {
    const product = await createProduct(seller1);
    const routes = [
      ['get', ''],
      ['get', `/${product.id}`],
      ['post', `/${product.id}/approve`],
      ['post', `/${product.id}/reject`],
      ['post', `/${product.id}/archive`],
      ['delete', `/${product.id}`],
    ];
    for (const [method, path] of routes) {
      const body = method === 'post' ? { reason: REASON } : undefined;
      expect((await admin_(method, path).send(body)).status, `${method} ${path} anon`).toBe(401);
      for (const user of [buyer, seller1, seller2]) {
        expect((await admin_(method, path).set(bearer(user.token)).send(body)).status, `${method} ${path}`).toBe(403);
      }
    }
    expect((await Product.findById(product.id).lean()).status).toBe('pending_review');
  });

  it('lists products by status with seller info and per-status counts', async () => {
    const pending = await createProduct(seller1);
    const toReject = await createProduct(seller2);
    const toArchive = await createProduct(seller2);
    expect((await admin_('post', `/${toReject.id}/reject`).set(bearer(admin.token)).send({ reason: REASON })).status).toBe(200);
    expect((await admin_('post', `/${toArchive.id}/archive`).set(bearer(admin.token)).send({})).status).toBe(200);

    for (const [status, id] of [
      ['pending_review', pending.id],
      ['rejected', toReject.id],
      ['archived', toArchive.id],
    ]) {
      const res = await admin_('get', `?status=${status}&limit=50`).set(bearer(admin.token));
      expect(res.status).toBe(200);
      expect(res.body.data.every((p) => p.status === status)).toBe(true);
      expect(res.body.data.some((p) => p.id === id)).toBe(true);
    }
    const approved = await admin_('get', '?status=approved&limit=5').set(bearer(admin.token));
    expect(approved.body.data.length).toBeGreaterThan(0);
    expect(approved.body.data[0].seller).toMatchObject({ id: expect.any(String), name: expect.any(String) });

    const counts = approved.body.meta.statusCounts;
    expect(Object.keys(counts).sort()).toEqual(['approved', 'archived', 'draft', 'pending_review', 'rejected']);
    expect(counts.approved).toBe(await Product.countDocuments({ status: 'approved' }));
    expect(counts.rejected).toBe(await Product.countDocuments({ status: 'rejected' }));
    expect((await admin_('get', '?status=bogus').set(bearer(admin.token))).status).toBe(400);
  });
});

describe('Rejection reasons', () => {
  it('requires a meaningful reason and shows it to the seller', async () => {
    const product = await createProduct(seller1);
    for (const reason of [undefined, '', 'no', 'Bad product', 'xxxxxxxxxxxxxxxxxxxx', 'aa aa aa aa aa aa aa', '!!!!!!!!!!!!!!!!!']) {
      const res = await admin_('post', `/${product.id}/reject`).set(bearer(admin.token)).send({ reason });
      expect(res.status, String(reason)).toBe(400);
    }
    expect((await Product.findById(product.id).lean()).status).toBe('pending_review');

    const rejected = await admin_('post', `/${product.id}/reject`).set(bearer(admin.token)).send({ reason: `  ${REASON}  ` });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.moderation.reason).toBe(REASON);

    const list = await request(app).get('/api/v1/seller/products?limit=50').set(bearer(seller1.token));
    const mine = list.body.data.find((p) => p.id === product.id);
    expect(mine.status).toBe('rejected');
    expect(mine.moderation.reason).toBe(REASON);
    const detail = await request(app).get(`/api/v1/seller/products/${product.id}`).set(bearer(seller1.token));
    expect(detail.body.data.moderation.reason).toBe(REASON);

    // Seller fixes and resubmits; the reason stays until the next decision
    expect(
      (await request(app).patch(`/api/v1/seller/products/${product.id}`).set(bearer(seller1.token)).send({ version: '1.0.1' })).status,
    ).toBe(200);
    const resubmit = await request(app).post(`/api/v1/seller/products/${product.id}/submit`).set(bearer(seller1.token));
    expect(resubmit.status).toBe(200);
    expect(resubmit.body.data.status).toBe('pending_review');
  });
});

describe('Seller ownership', () => {
  it("prevents sellers from reading, editing, submitting or deleting another seller's product", async () => {
    const product = await createProduct(seller1, { status: 'draft' });
    const base = `/api/v1/seller/products/${product.id}`;
    expect((await request(app).get(base).set(bearer(seller2.token))).status).toBe(403);
    expect((await request(app).patch(base).set(bearer(seller2.token)).send({ price: 1 })).status).toBe(403);
    expect((await request(app).post(`${base}/submit`).set(bearer(seller2.token))).status).toBe(403);
    expect((await request(app).delete(base).set(bearer(seller2.token))).status).toBe(403);
    expect((await request(app).patch(base).set(bearer(buyer.token)).send({ price: 1 })).status).toBe(403);
    expect((await request(app).patch(base).send({ price: 1 })).status).toBe(401);

    const list = await request(app).get('/api/v1/seller/products?limit=50').set(bearer(seller2.token));
    expect(list.body.data.some((p) => p.id === product.id)).toBe(false);

    const doc = await Product.findById(product.id).lean();
    expect(doc.price).toBe(29);
    expect(doc.status).toBe('draft');
  });
});

describe('Re-approval after edits', () => {
  it('sends an approved product back to review only when an important field changes', async () => {
    const product = await createProduct(seller1);
    expect((await admin_('post', `/${product.id}/approve`).set(bearer(admin.token)).send({})).status).toBe(200);
    const patch = (body) => request(app).patch(`/api/v1/seller/products/${product.id}`).set(bearer(seller1.token)).send(body);

    // Housekeeping fields and no-op values stay live
    let res = await patch({ tags: ['ui', 'dashboard'], version: '1.1.0', changelog: 'Fixed typos' });
    expect(res.body.data.status).toBe('approved');
    res = await patch({ price: 29, title: product.title });
    expect(res.body.data.status).toBe('approved');

    for (const change of [
      { price: 35 },
      { title: 'Renamed Dashboard Kit' },
      { description: 'A totally different product description that buyers would rely on.' },
      { thumbnailUrl: 'https://images.example.com/new-cover.png' },
      { files: [{ fileName: 'kit-v2.zip', storageKey: `private/sellers/${seller1.user.id}/kit-v2.zip`, sizeBytes: 4096 }] },
    ]) {
      res = await patch(change);
      expect(res.status, JSON.stringify(change)).toBe(200);
      expect(res.body.data.status, JSON.stringify(change)).toBe('pending_review');
      const slug = res.body.data.slug;
      expect((await request(app).get(`/api/v1/products/${slug}`)).status).toBe(404);
      expect((await admin_('post', `/${product.id}/approve`).set(bearer(admin.token)).send({})).status).toBe(200);
    }
  });
});

describe('Approval requires valid digital files', () => {
  it('refuses products with no, invalid or missing-in-storage files', async () => {
    const empty = await createProduct(seller1, { status: 'draft', files: [] });
    await Product.updateOne({ _id: empty.id }, { $set: { status: 'pending_review' } }); // bypass API guards
    expect((await admin_('post', `/${empty.id}/approve`).set(bearer(admin.token)).send({})).status).toBe(409);

    const invalid = await createProduct(seller1);
    await Product.updateOne(
      { _id: invalid.id },
      { $set: { files: [{ fileName: 'installer.exe', storageKey: 'private/sellers/x/installer.exe', sizeBytes: 9, mimeType: 'application/x-msdownload' }] } },
    );
    const res = await admin_('post', `/${invalid.id}/approve`).set(bearer(admin.token)).send({});
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/not a valid product file/);

    // With R2/S3 configured the object must actually exist
    const missing = await createProduct(seller1);
    const saved = {};
    const s3 = {
      STORAGE_PROVIDER: 's3',
      S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      S3_REGION: 'auto',
      S3_BUCKET: 'pm-private',
      S3_ACCESS_KEY_ID: 'test-key',
      S3_SECRET_ACCESS_KEY: 'test-secret',
    };
    const realFetch = globalThis.fetch;
    for (const [k, v] of Object.entries(s3)) {
      saved[k] = env[k];
      env[k] = v;
    }
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('r2.cloudflarestorage.com')) return new Response(null, { status: 404 });
      return realFetch(input, init);
    };
    try {
      const r = await admin_('post', `/${missing.id}/approve`).set(bearer(admin.token)).send({});
      expect(r.status).toBe(409);
      expect(r.body.message).toMatch(/missing from storage/);
    } finally {
      globalThis.fetch = realFetch;
      Object.assign(env, saved);
    }
    expect((await Product.findById(missing.id).lean()).status).toBe('pending_review');
    expect((await admin_('post', `/${missing.id}/approve`).set(bearer(admin.token)).send({})).status).toBe(200);
  });
});

describe('Admin archive and delete', () => {
  it('archives products and only deletes products that were never ordered', async () => {
    const approved = await createProduct(seller2);
    await admin_('post', `/${approved.id}/approve`).set(bearer(admin.token)).send({});
    const archived = await admin_('post', `/${approved.id}/archive`).set(bearer(admin.token)).send({ reason: 'Duplicate listing' });
    expect(archived.status).toBe(200);
    expect(archived.body.data.status).toBe('archived');
    expect((await request(app).get(`/api/v1/products/${approved.slug}`)).status).toBe(404);
    expect((await request(app).patch(`/api/v1/seller/products/${approved.id}`).set(bearer(seller2.token)).send({ price: 40 })).status).toBe(409);

    const deleted = await admin_('delete', `/${approved.id}`).set(bearer(admin.token));
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toEqual({ id: approved.id, deleted: true });
    expect(await Product.findById(approved.id).lean()).toBeNull();
    expect((await admin_('delete', `/${approved.id}`).set(bearer(admin.token))).status).toBe(404);
    expect((await admin_('delete', '/not-an-id').set(bearer(admin.token))).status).toBe(404);

    // A product with an order is protected: buyers keep access, so archive instead
    const sold = await Product.findOne({ status: 'approved' }).lean();
    const orderProductId = (await Order.findOne({}, { 'items.productId': 1 }).lean())?.items?.[0]?.productId ?? sold._id;
    if (!(await Order.exists({ 'items.productId': orderProductId }))) {
      await Order.collection.insertOne({ buyerId: new mongoose.Types.ObjectId(buyer.user.id), items: [{ productId: orderProductId }], status: 'paid' });
    }
    const blocked = await admin_('delete', `/${orderProductId}`).set(bearer(admin.token));
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toMatch(/Archive it instead/);
    expect(await Product.exists({ _id: orderProductId })).toBeTruthy();
  });
});
