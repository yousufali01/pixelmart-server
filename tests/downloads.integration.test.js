import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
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
 * Secure downloads: ownership, paid state, itemId addressing, expiring tokens,
 * limits, version invalidation, refunds and private storage.
 * Uses real local-disk storage in a temp dir; payment success is applied the
 * same way the Stripe webhook does (status + entitlements).
 */

let replSet;
let app;
let tmpDir;
let savedUploadDir;
let buyer;
let otherBuyer;
let seller;
let admin;
let product;
let fileKey;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const FILE_BYTES = Buffer.from('PK\u0003\u0004 pixelmart download payload v1');

async function loginAs(email) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function uploadFile(user, name, bytes) {
  const res = await request(app)
    .post('/api/v1/seller/uploads')
    .set(bearer(user.token))
    .attach('file', bytes, { filename: name, contentType: 'application/zip' });
  expect(res.status).toBe(201);
  return res.body.data.files[0];
}

/** Create a pending order through the API, then mark it paid like the Stripe webhook does. */
async function buy(user, { pay = true, maxDownloads = 20 } = {}) {
  const res = await request(app)
    .post('/api/v1/orders')
    .set(bearer(user.token))
    .send({ items: [{ productId: product.id, quantity: 1 }] });
  expect(res.status).toBe(201);
  const order = await Order.findById(res.body.data.id).lean();
  if (!pay) return order;
  const payment = await Payment.create({
    orderId: order._id,
    buyerId: order.buyerId,
    stripeCheckoutSessionId: `cs_dl_${order._id}`,
    stripePaymentIntentId: `pi_dl_${order._id}`,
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
        downloads: order.items.map((item) => ({
          itemId: item._id,
          productId: item.productId,
          tokenVersion: 1,
          maxDownloads,
          usedCount: 0,
          lastDownloadedAt: null,
          revoked: false,
        })),
      },
    },
  );
  return Order.findById(order._id).lean();
}

const mint = (user, order, itemId = order.items[0]._id) =>
  request(app).post(`/api/v1/downloads/${order._id}/${itemId}`).set(bearer(user.token)).send({});

/** Path part of an absolute download URL, for supertest. */
const pathOf = (downloadUrl) => new URL(downloadUrl).pathname;

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-downloads-'));
  savedUploadDir = env.LOCAL_UPLOAD_DIR;
  env.LOCAL_UPLOAD_DIR = tmpDir;

  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  buyer = await loginAs('buyer@pixelmart.dev');
  seller = await loginAs('seller@pixelmart.dev');
  admin = await loginAs('admin@pixelmart.dev');
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Second Buyer', email: 'second.buyer.dl@example.com', password: 'Str0ng!Passw0rd' });
  expect(reg.status).toBe(201);
  otherBuyer = { token: reg.body.data.accessToken, user: reg.body.data.user };

  const file = await uploadFile(seller, 'icons-v1.zip', FILE_BYTES);
  fileKey = file.storageKey;
  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(seller.token))
    .send({
      title: 'Download Test Icon Pack',
      description: 'Five hundred line icons in SVG, PNG and Figma for download tests.',
      category: '3d-icons',
      tags: ['icons'],
      price: 12,
      version: '1.0.0',
      files: [file],
    });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const approved = await request(app).post(`/api/v1/admin/products/${created.body.data.id}/approve`).set(bearer(admin.token)).send({});
  expect(approved.status).toBe(200);
  product = approved.body.data;
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  env.LOCAL_UPLOAD_DIR = savedUploadDir;
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('Valid purchase', () => {
  it('lists the item by itemId and delivers the private file through an absolute, expiring link', async () => {
    const order = await buy(buyer);
    const itemId = String(order.items[0]._id);

    const lib = await request(app).get('/api/v1/downloads').set(bearer(buyer.token));
    expect(lib.status).toBe(200);
    const entry = lib.body.data.find((e) => e.orderId === String(order._id));
    expect(entry).toMatchObject({
      id: `${order._id}:${itemId}`,
      itemId,
      productId: product.id,
      orderStatus: 'paid',
      downloadable: true,
      downloadStatus: 'available',
      unavailableReason: null,
      remainingDownloads: 20,
      version: '1.0.0',
    });
    expect(JSON.stringify(lib.body)).not.toContain(fileKey);

    const res = await mint(buyer, order);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const { downloadUrl, downloadPath, expiresAt, fileName } = res.body.data;
    expect(downloadUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/download\/[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(downloadPath).toBe(pathOf(downloadUrl));
    expect(fileName).toBe('icons-v1.zip');
    const ttlMs = new Date(expiresAt).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);
    expect(JSON.stringify(res.body)).not.toContain(fileKey);

    const dl = await request(app).get(downloadPath).buffer(true).parse((r, cb) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toBe('attachment; filename="icons-v1.zip"');
    expect(dl.headers['cache-control']).toBe('no-store');
    expect(dl.headers['referrer-policy']).toBe('no-referrer');
    expect(Buffer.compare(dl.body, FILE_BYTES)).toBe(0);

    const after = await Order.findById(order._id).lean();
    expect(after.downloads[0].usedCount).toBe(1);
  });

  it('uses API_PUBLIC_URL for the link origin when configured', async () => {
    const order = await buy(buyer);
    const saved = env.API_PUBLIC_URL;
    env.API_PUBLIC_URL = 'https://api.pixelmart.test/';
    try {
      const res = await mint(buyer, order);
      expect(res.body.data.downloadUrl.startsWith('https://api.pixelmart.test/download/')).toBe(true);
    } finally {
      env.API_PUBLIC_URL = saved;
    }
  });

  it('addresses items by itemId only: a productId in its place is 404', async () => {
    const order = await buy(buyer);
    expect((await mint(buyer, order, product.id)).status).toBe(404);
    expect((await mint(buyer, order, 'not-an-id')).status).toBe(404);
    expect((await mint(buyer, { _id: new mongoose.Types.ObjectId(), items: order.items })).status).toBe(404);
  });
});

describe('Unpaid order', () => {
  it('cannot mint links and is not offered as downloadable', async () => {
    const order = await buy(buyer, { pay: false });
    const res = await mint(buyer, order);
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/must be paid/);

    for (const status of ['failed', 'cancelled']) {
      await Order.updateOne({ _id: order._id }, { $set: { status } });
      expect((await mint(buyer, order)).status).toBe(403);
    }
    const lib = await request(app).get('/api/v1/downloads').set(bearer(buyer.token));
    expect(lib.body.data.some((e) => e.orderId === String(order._id))).toBe(false);
  });
});

describe('Wrong buyer', () => {
  it("cannot mint, use or see another buyer's downloads", async () => {
    const order = await buy(buyer);
    const res = await mint(otherBuyer, order);
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/do not own/);
    expect((await mint(seller, order)).status).toBe(403);
    expect((await request(app).post(`/api/v1/downloads/${order._id}/${order.items[0]._id}`)).status).toBe(401);

    const link = (await mint(buyer, order)).body.data.downloadPath;
    const stolen = await request(app).get(link).set(bearer(otherBuyer.token));
    expect(stolen.status).toBe(403);

    const forged = jwt.sign(
      { sub: otherBuyer.user.id, orderId: String(order._id), itemId: String(order.items[0]._id), tokenVersion: 1, fileIndex: 0, purpose: 'download' },
      env.JWT_DOWNLOAD_SECRET,
      { expiresIn: '5m', issuer: 'pixelmart', audience: 'pixelmart-download' },
    );
    expect((await request(app).get(`/download/${forged}`)).status).toBe(403);

    const lib = await request(app).get('/api/v1/downloads').set(bearer(otherBuyer.token));
    expect(lib.body.data.some((e) => e.orderId === String(order._id))).toBe(false);
    expect((await Order.findById(order._id).lean()).downloads[0].usedCount).toBe(0);
  });
});

describe('Expired or tampered tokens', () => {
  it('rejects expired, wrong-secret and wrong-audience tokens without counting a download', async () => {
    const order = await buy(buyer);
    const claims = { sub: buyer.user.id, orderId: String(order._id), itemId: String(order.items[0]._id), tokenVersion: 1, fileIndex: 0, purpose: 'download' };
    const opts = { issuer: 'pixelmart', audience: 'pixelmart-download' };
    const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 5 }, env.JWT_DOWNLOAD_SECRET, opts);
    const wrongSecret = jwt.sign(claims, 'not-the-real-download-secret-000', { ...opts, expiresIn: '5m' });
    const accessToken = jwt.sign(claims, env.JWT_DOWNLOAD_SECRET, { issuer: 'pixelmart', audience: 'pixelmart-api', expiresIn: '5m' });

    for (const token of [expired, wrongSecret, accessToken, 'garbage']) {
      const res = await request(app).get(`/download/${token}`);
      expect(res.status).toBe(403);
    }
    expect((await request(app).get(`/download/${expired}`)).body.message).toMatch(/invalid or expired/);
    expect((await Order.findById(order._id).lean()).downloads[0].usedCount).toBe(0);
  });
});

describe('Download limits', () => {
  it('stops at maxDownloads, including links minted before the limit was hit', async () => {
    const order = await buy(buyer, { maxDownloads: 2 });
    const a = (await mint(buyer, order)).body.data;
    const b = (await mint(buyer, order)).body.data;
    const c = (await mint(buyer, order)).body.data; // still allowed: limit counts deliveries
    expect(a.remainingDownloads).toBe(2);

    expect((await request(app).get(a.downloadPath)).status).toBe(200);
    expect((await request(app).get(b.downloadPath)).status).toBe(200);
    const third = await request(app).get(c.downloadPath);
    expect(third.status).toBe(403);
    expect(third.body.message).toMatch(/limit/);

    const again = await mint(buyer, order);
    expect(again.status).toBe(403);
    expect(again.body.message).toMatch(/Maximum download limit/);

    const lib = await request(app).get('/api/v1/downloads').set(bearer(buyer.token));
    expect(lib.body.data.find((e) => e.orderId === String(order._id))).toMatchObject({
      downloadable: false,
      downloadStatus: 'limit_reached',
      remainingDownloads: 0,
      usedCount: 2,
    });
  });
});

describe('Refunds', () => {
  it('full refund revokes access and invalidates outstanding links; partial refund keeps it', async () => {
    setStripeClient({ refunds: { create: async ({ amount }) => ({ id: `re_${amount}` }) } });

    const order = await buy(buyer);
    const outstanding = (await mint(buyer, order)).body.data.downloadPath;
    const half = Math.round(order.total * 50) / 100;

    const partial = await request(app).post(`/api/v1/admin/payments/${order.paymentId}/refund`).set(bearer(admin.token)).send({ amount: half });
    expect(partial.status).toBe(200);
    expect((await Order.findById(order._id).lean()).status).toBe('partially_refunded');
    expect((await mint(buyer, order)).status).toBe(200);
    expect((await request(app).get(outstanding)).status).toBe(200);

    const full = await request(app).post(`/api/v1/admin/payments/${order.paymentId}/refund`).set(bearer(admin.token)).send({});
    expect(full.status).toBe(200);
    expect((await Order.findById(order._id).lean()).status).toBe('refunded');

    const res = await mint(buyer, order);
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/refunded/);
    const stale = await request(app).get(outstanding);
    expect(stale.status).toBe(403);

    const lib = await request(app).get('/api/v1/downloads').set(bearer(buyer.token));
    expect(lib.body.data.find((e) => e.orderId === String(order._id))).toMatchObject({
      orderStatus: 'refunded',
      downloadable: false,
      downloadStatus: 'refunded',
      revoked: true,
    });
  });
});

describe('Product version invalidation', () => {
  it('moves buyers to the newly approved files and kills links for the old version', async () => {
    const order = await buy(buyer);
    const oldLink = (await mint(buyer, order)).body.data.downloadPath;

    const v2 = await uploadFile(seller, 'icons-v2.zip', Buffer.from('PK\u0003\u0004 version two'));
    const edit = await request(app)
      .patch(`/api/v1/seller/products/${product.id}`)
      .set(bearer(seller.token))
      .send({ version: '2.0.0', files: [v2] });
    expect(edit.status).toBe(200);
    expect(edit.body.data.status).toBe('pending_review');

    // Until the new version is approved, buyers keep the version they bought
    expect((await request(app).get(oldLink)).status).toBe(200);
    const stillV1 = await mint(buyer, order);
    expect(stillV1.body.data.fileName).toBe('icons-v1.zip');

    expect((await request(app).post(`/api/v1/admin/products/${product.id}/approve`).set(bearer(admin.token)).send({})).status).toBe(200);

    const invalidated = await request(app).get(stillV1.body.data.downloadPath);
    expect(invalidated.status).toBe(403);
    expect(invalidated.body.message).toMatch(/invalidated/);

    const fresh = await mint(buyer, order);
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.fileName).toBe('icons-v2.zip');
    expect((await request(app).get(fresh.body.data.downloadPath)).status).toBe(200);

    const lib = await request(app).get('/api/v1/downloads').set(bearer(buyer.token));
    const entry = lib.body.data.find((e) => e.orderId === String(order._id));
    expect(entry.version).toBe('2.0.0');
    expect(entry.files.map((f) => f.fileName)).toEqual(['icons-v2.zip']);

    // Refunded purchases are not upgraded
    const refunded = await Order.findOne({ buyerId: buyer.user.id, status: 'refunded' }).lean();
    expect(refunded.items[0].fileKeys[0].fileName).toBe('icons-v1.zip');
  });
});

describe('Private files', () => {
  it('serves no static or direct route to stored files', async () => {
    for (const p of [`/${fileKey}`, `/uploads/${fileKey}`, `/api/v1/${fileKey}`, `/download/${encodeURIComponent(fileKey)}`]) {
      const res = await request(app).get(p);
      expect([401, 403, 404]).toContain(res.status);
      expect(Buffer.isBuffer(res.body) ? res.body.toString() : JSON.stringify(res.body)).not.toContain('pixelmart download payload');
    }
    const orders = await request(app).get('/api/v1/orders').set(bearer(buyer.token));
    expect(orders.status).toBe(200);
    expect(JSON.stringify(orders.body)).not.toContain('private/sellers/');
  });
});
