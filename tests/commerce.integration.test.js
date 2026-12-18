import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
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
import { Product } from '../src/models/Product.js';
import { User } from '../src/models/User.js';

let replSet;
let app;
let uploadTempDir;

let buyer;
let otherBuyer;
let seller1;
let seller2;
let admin;

let product1;
let product2;
let draftProduct;
let uploadedAssetBytes;

const realStripe = new Stripe('sk_test_mock_key_for_webhook_crypto');
const TEST_WEBHOOK_SECRET = 'whsec_test_pixelmart_webhook_secret_123456';

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function loginAs(email, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function createApprovedProduct(sellerToken, payload) {
  const created = await request(app).post('/api/v1/seller/products').set(bearer(sellerToken)).send(payload);
  expect(created.status).toBe(201);
  const approved = await request(app)
    .post(`/api/v1/admin/products/${created.body.data.id}/approve`)
    .set(bearer(admin.token))
    .send({});
  expect(approved.status).toBe(200);
  return approved.body.data;
}

function buildSignedWebhookEvent(eventObject) {
  const payload = JSON.stringify(eventObject);
  const signature = realStripe.webhooks.generateTestHeaderString({
    payload,
    secret: TEST_WEBHOOK_SECRET,
  });
  return { payload, signature };
}

beforeAll(async () => {
  uploadTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-commerce-uploads-'));
  env.LOCAL_UPLOAD_DIR = uploadTempDir;
  env.STORAGE_PROVIDER = 'local';
  env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  env.STRIPE_SECRET_KEY = 'sk_test_mock_key_for_webhook_crypto';

  const checkoutCalls = [];
  const refundCalls = [];
  const fakeStripe = {
    webhooks: realStripe.webhooks,
    checkout: {
      sessions: {
        async create(params) {
          checkoutCalls.push(params);
          return {
            id: `cs_test_${checkoutCalls.length}`,
            url: `https://checkout.stripe.test/pay/cs_test_${checkoutCalls.length}`,
            payment_intent: `pi_test_${checkoutCalls.length}`,
          };
        },
      },
    },
    refunds: {
      async create(params) {
        refundCalls.push(params);
        return { id: `re_test_${refundCalls.length}`, ...params };
      },
    },
    _checkoutCalls: checkoutCalls,
    _refundCalls: refundCalls,
  };
  setStripeClient(fakeStripe);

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

  // Second buyer for foreign ownership & download security checks
  const regOther = await request(app).post('/api/v1/auth/register').send({
    name: 'Other Buyer',
    email: 'other-buyer@test.local',
    password: 'Secret123!',
  });
  expect(regOther.status).toBe(201);
  otherBuyer = { token: regOther.body.data.accessToken, user: regOther.body.data.user };

  // Upload a real private asset via multipart upload endpoint
  uploadedAssetBytes = Buffer.from('PK\x03\x04-PIXELMART-PRIVATE-ASSET-CONTENT');
  const upRes = await request(app)
    .post('/api/v1/seller/uploads')
    .set(bearer(seller1.token))
    .attach('files', uploadedAssetBytes, { filename: 'ui-kit-bundle.zip', contentType: 'application/zip' });
  expect(upRes.status).toBe(201);
  const uploadedFile = upRes.body.data.files[0];

  product1 = await createApprovedProduct(seller1.token, {
    title: 'Commerce UI Kit',
    description: 'High quality Figma UI kit for digital marketplace dashboards.',
    category: 'ui-kits-figma',
    price: 29.99,
    salePrice: 19.99, // effective price = $19.99
    files: [uploadedFile],
  });

  // Each seller attaches only assets from their own storage namespace.
  const upRes2 = await request(app)
    .post('/api/v1/seller/uploads')
    .set(bearer(seller2.token))
    .attach('files', uploadedAssetBytes, { filename: 'saas-starter.zip', contentType: 'application/zip' });
  expect(upRes2.status).toBe(201);
  const seller2File = upRes2.body.data.files[0];

  product2 = await createApprovedProduct(seller2.token, {
    title: 'Next SaaS Boilerplate',
    description: 'Production SaaS template with Stripe checkout and auth wiring.',
    category: 'code-templates',
    price: 50,
    salePrice: null,
    files: [
      {
        fileName: 'saas-starter.zip',
        storageKey: seller2File.storageKey,
        sizeBytes: seller2File.sizeBytes,
        mimeType: 'application/zip',
      },
    ],
  });

  const draftRes = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(seller1.token))
    .send({
      title: 'Unapproved Draft Pack',
      description: 'Still in draft mode and cannot be purchased yet.',
      category: '3d-icons',
      price: 15,
      status: 'draft',
    });
  expect(draftRes.status).toBe(201);
  draftProduct = draftRes.body.data;
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
  if (uploadTempDir) await fs.rm(uploadTempDir, { recursive: true, force: true }).catch(() => {});
});

describe('Private asset uploads (/v1/seller/uploads)', () => {
  it('enforces seller RBAC and blocks dangerous executable extensions', async () => {
    expect((await request(app).post('/api/v1/seller/uploads')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/seller/uploads')
          .set(bearer(buyer.token))
          .attach('file', Buffer.from('x'), 'asset.zip')
      ).status,
    ).toBe(403);

    const exeRes = await request(app)
      .post('/api/v1/seller/uploads')
      .set(bearer(seller1.token))
      .attach('file', Buffer.from('MZ'), 'malware.exe');
    expect(exeRes.status).toBe(400);
    expect(exeRes.body.message).toContain('.exe');
  });
});

describe('Orders: server-side pricing, 90/10 split, & RBAC', () => {
  it('ignores tampered client prices/status and computes 10% fee / 90% seller share on server', async () => {
    const res = await request(app)
      .post('/api/v1/orders')
      .set(bearer(buyer.token))
      .send({
        items: [
          { productId: product1.id, qty: 1, price: 0.01, total: 0.01 },
          { productId: product2.id, qty: 2, unitPrice: 1 },
        ],
        total: 0.02,
        subtotal: 0.02,
        platformFee: 0,
        sellerNet: 9999,
        status: 'paid',
      });

    expect(res.status).toBe(201);
    const order = res.body.data;
    expect(order.status).toBe('pending'); // client status='paid' ignored
    // product1 effective price = 19.99 (10% = 2.00, 90% = 17.99)
    // product2 price = 50 * 2 = 100.00 (10% = 10.00, 90% = 90.00)
    expect(order.subtotal).toBe(119.99);
    expect(order.total).toBe(119.99);
    expect(order.platformFee).toBe(12);
    expect(order.sellerNet).toBe(107.99);
    expect(order.items[0].files[0].storageKey).toBeUndefined(); // private storageKey never leaked
  });

  it('rejects unapproved products and buying own product', async () => {
    const unapproved = await request(app)
      .post('/api/v1/orders')
      .set(bearer(buyer.token))
      .send({ items: [{ productId: draftProduct.id, qty: 1 }] });
    expect(unapproved.status).toBe(400);

    const selfBuy = await request(app)
      .post('/api/v1/orders')
      .set(bearer(seller1.token))
      .send({ items: [{ productId: product1.id, qty: 1 }] });
    expect(selfBuy.status).toBe(400);
  });
});

describe('Stripe Checkout, Verified Webhooks, Idempotency & Download Security', () => {
  let order;
  let checkout;
  let minted;

  beforeAll(async () => {
    const res = await request(app)
      .post('/api/v1/orders')
      .set(bearer(buyer.token))
      .send({
        items: [
          { productId: product1.id, qty: 1 },
          { productId: product2.id, qty: 1 },
        ],
      });
    expect(res.status).toBe(201);
    order = res.body.data;
  });

  it('enforces order ownership on checkout and blocks downloads before payment', async () => {
    const foreignCheckout = await request(app)
      .post('/api/v1/payments/checkout')
      .set(bearer(otherBuyer.token))
      .send({ orderId: order.id });
    expect(foreignCheckout.status).toBe(403);

    const unpaidMint = await request(app)
      .post(`/api/v1/downloads/${order.id}/${order.items[0].id}`)
      .set(bearer(buyer.token));
    expect(unpaidMint.status).toBe(403);
  });

  it('creates Stripe Checkout Session with server-computed line_items', async () => {
    const res = await request(app)
      .post('/api/v1/payments/checkout')
      .set(bearer(buyer.token))
      .send({ orderId: order.id });
    expect(res.status).toBe(200);
    checkout = res.body.data;
    expect(checkout.sessionId).toMatch(/^cs_test_/);
    expect(checkout.url).toContain(checkout.sessionId);

    // Owner can view payment; otherBuyer gets 403
    expect((await request(app).get(`/api/v1/payments/${checkout.paymentId}`).set(bearer(buyer.token))).status).toBe(200);
    expect((await request(app).get(`/api/v1/payments/${checkout.paymentId}`).set(bearer(otherBuyer.token))).status).toBe(
      403,
    );
  });

  it('rejects unsigned or tampered webhooks and amount mismatches (400)', async () => {
    const missingSig = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ id: 'evt_bad', type: 'checkout.session.completed' }));
    expect(missingSig.status).toBe(400);

    const badSig = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 't=123,v1=deadbeef')
      .send(JSON.stringify({ id: 'evt_bad_sig', type: 'checkout.session.completed' }));
    expect(badSig.status).toBe(400);

    // Valid signature, but tampered amount_total (100 cents instead of 6999 cents)
    const { payload, signature } = buildSignedWebhookEvent({
      id: 'evt_tampered_amount',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: checkout.sessionId,
          payment_status: 'paid',
          payment_intent: 'pi_test_1',
          amount_total: 100,
          metadata: { orderId: order.id, paymentId: checkout.paymentId },
        },
      },
    });

    const mismatchRes = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', signature)
      .send(payload);
    expect(mismatchRes.status).toBe(400);
  });

  it('processes verified checkout.session.completed once and is idempotent on duplicate delivery', async () => {
    const beforeProd1 = await Product.findById(product1.id).lean();
    const beforeBuyer = await User.findById(buyer.user.id).lean();

    const { payload, signature } = buildSignedWebhookEvent({
      id: 'evt_paid_once_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: checkout.sessionId,
          payment_status: 'paid',
          payment_intent: 'pi_test_1',
          amount_total: 6999, // 19.99 + 50.00 = 69.99 USD
          metadata: { orderId: order.id, paymentId: checkout.paymentId },
        },
      },
    });

    const first = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', signature)
      .send(payload);
    expect(first.status).toBe(200);
    expect(first.body.data.duplicate).toBe(false);

    // Duplicate delivery of the same Stripe event ID must be a safe no-op
    const second = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', signature)
      .send(payload);
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);

    // Counters incremented exactly once
    const afterProd1 = await Product.findById(product1.id).lean();
    expect(afterProd1.stats.salesCount).toBe((beforeProd1.stats.salesCount || 0) + 1);

    const afterBuyer = await User.findById(buyer.user.id).lean();
    expect(afterBuyer.stats.totalOrders).toBe((beforeBuyer.stats.totalOrders || 0) + 1);

    const orderDetail = await request(app).get(`/api/v1/orders/${order.id}`).set(bearer(buyer.token));
    expect(orderDetail.status).toBe(200);
    expect(orderDetail.body.data.status).toBe('paid');
    expect(orderDetail.body.data.downloads).toHaveLength(2);
  });

  it('seller orders view isolates seller items and allows fulfilling own paid item', async () => {
    const s1Orders = await request(app).get('/api/v1/seller/orders').set(bearer(seller1.token));
    expect(s1Orders.status).toBe(200);
    const matching = s1Orders.body.data.find((o) => o.id === order.id);
    expect(matching).toBeTruthy();
    expect(matching.items).toHaveLength(1); // only product1, hides seller2's product2
    expect(matching.sellerNet).toBe(17.99);

    // Seller2 cannot fulfill seller1's item -> 403
    const forbiddenFulfill = await request(app)
      .patch(`/api/v1/seller/orders/${order.id}/items/${order.items[0].id}`)
      .set(bearer(seller2.token))
      .send({ status: 'fulfilled' });
    expect(forbiddenFulfill.status).toBe(403);

    const fulfillRes = await request(app)
      .patch(`/api/v1/seller/orders/${order.id}/items/${order.items[0].id}`)
      .set(bearer(seller1.token))
      .send({ status: 'fulfilled' });
    expect(fulfillRes.status).toBe(200);
    expect(fulfillRes.body.data.items[0].status).toBe('fulfilled');
  });

  it('enforces purchase authorization, streams signed download, and blocks expired/tampered/foreign tokens', async () => {
    // Library lists entitlements without storageKey
    const lib = await request(app).get('/api/v1/downloads').set(bearer(buyer.token));
    expect(lib.status).toBe(200);
    expect(lib.body.data.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(lib.body.data)).not.toContain('private/sellers');

    // Foreign user cannot mint token -> 403
    const foreignMint = await request(app)
      .post(`/api/v1/downloads/${order.id}/${order.items[0].id}`)
      .set(bearer(otherBuyer.token));
    expect(foreignMint.status).toBe(403);

    // Buyer mints token
    const mintRes = await request(app)
      .post(`/api/v1/downloads/${order.id}/${order.items[0].id}`)
      .set(bearer(buyer.token));
    expect(mintRes.status).toBe(200);
    minted = mintRes.body.data;
    expect(minted.downloadUrl).toMatch(/^https?:\/\/[^/]+\/download\//);
    expect(minted.downloadPath).toMatch(/^\/download\//);

    // Foreign authenticated user cannot consume another user's token -> 403
    const foreignConsume = await request(app).get(minted.downloadPath).set(bearer(otherBuyer.token));
    expect(foreignConsume.status).toBe(403);

    // Buyer downloads via signed URL -> 200 & exact bytes
    const binaryParser = (res, cb) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    };
    const dlRes = await request(app).get(minted.downloadPath).buffer(true).parse(binaryParser);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-disposition']).toContain('attachment');
    expect(Buffer.compare(dlRes.body, uploadedAssetBytes)).toBe(0);

    // Tampered token -> 403
    const tampered = `${minted.token.slice(0, -3)}xyz`;
    expect((await request(app).get(`/download/${tampered}`)).status).toBe(403);

    // Expired token -> 403
    const expiredToken = jwt.sign(
      {
        sub: buyer.user.id,
        orderId: order.id,
        itemId: order.items[0].id,
        tokenVersion: 1,
        fileIndex: 0,
        purpose: 'download',
      },
      env.JWT_DOWNLOAD_SECRET,
      { expiresIn: '-5s', issuer: 'pixelmart', audience: 'pixelmart-download' },
    );
    expect((await request(app).get(`/download/${expiredToken}`)).status).toBe(403);
  });

  it('admin refund revokes download entitlements and invalidates previously issued tokens', async () => {
    // Non-admin cannot refund -> 403
    expect(
      (
        await request(app)
          .post(`/api/v1/admin/payments/${checkout.paymentId}/refund`)
          .set(bearer(buyer.token))
          .send({ reason: 'I want money back' })
      ).status,
    ).toBe(403);

    const refundRes = await request(app)
      .post(`/api/v1/admin/payments/${checkout.paymentId}/refund`)
      .set(bearer(admin.token))
      .send({ reason: 'Customer requested refund' });
    expect(refundRes.status).toBe(200);
    expect(refundRes.body.data.status).toBe('refunded');

    // Previously valid signed URL is now rejected with 403
    const afterRefundDl = await request(app).get(minted.downloadPath);
    expect(afterRefundDl.status).toBe(403);

    // Minting a new token is also rejected with 403
    const afterRefundMint = await request(app)
      .post(`/api/v1/downloads/${order.id}/${order.items[0].id}`)
      .set(bearer(buyer.token));
    expect(afterRefundMint.status).toBe(403);
  });
});
