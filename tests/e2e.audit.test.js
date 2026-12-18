import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
let uploadTempDir;

const realStripe = new Stripe('sk_test_e2e_audit');
const TEST_WEBHOOK_SECRET = 'whsec_test_e2e_audit_123456';
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  uploadTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-e2e-audit-'));
  env.LOCAL_UPLOAD_DIR = uploadTempDir;
  env.STORAGE_PROVIDER = 'local';
  env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  env.STRIPE_SECRET_KEY = 'sk_test_e2e_audit';

  setStripeClient({
    webhooks: realStripe.webhooks,
    checkout: {
      sessions: {
        async create() {
          return {
            id: 'cs_e2e_1',
            url: 'https://checkout.stripe.test/pay/cs_e2e_1',
            payment_intent: 'pi_e2e_1',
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
}, 180_000);

afterAll(async () => {
  setStripeClient(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
  if (uploadTempDir) await fs.rm(uploadTempDir, { recursive: true, force: true }).catch(() => {});
});

describe('E2E Audit: Buyer → Seller App → Admin Approval → Product → Stripe → Webhook → Download → Review → Dashboards', () => {
  it('executes the complete marketplace lifecycle end-to-end with strict security & math', async () => {
    // 1. Admin logs in from seed
    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@pixelmart.dev', password: DEMO_PASSWORD });
    expect(adminLogin.status).toBe(200);
    const adminToken = adminLogin.body.data.accessToken;

    // 2. Creator registers (injected role:'admin' is stripped; defaults to buyer)
    const creatorReg = await request(app).post('/api/v1/auth/register').send({
      name: 'Creator Alice',
      email: 'alice-e2e@test.local',
      password: 'Password123!',
      roleChoice: 'seller',
      role: 'admin',
    });
    expect(creatorReg.status).toBe(201);
    expect(creatorReg.body.data.user.role).toBe('buyer');
    let aliceToken = creatorReg.body.data.accessToken;

    // 3. Creator submits seller application
    const appRes = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(aliceToken))
      .send({
        storeName: 'Alice Digital Studio',
        bio: 'High-craft design systems and Figma kits for modern SaaS teams.',
        category: 'ui-kits-figma',
        portfolioUrls: ['https://alice.example.com'],
      });
    expect(appRes.status).toBe(201);
    const applicationId = appRes.body.data._id;

    // 4. Admin approves seller application -> promotes Alice to seller
    const approveAppRes = await request(app)
      .post(`/api/v1/seller-applications/${applicationId}/approve`)
      .set(bearer(adminToken))
      .send({ note: 'Great portfolio' });
    expect(approveAppRes.status).toBe(200);
    expect(approveAppRes.body.data.user.role).toBe('seller');

    // 5. Alice refreshes JWT to pick up role='seller'
    const refreshRes = await request(app).post('/api/v1/auth/refresh').set(bearer(aliceToken));
    expect(refreshRes.status).toBe(200);
    aliceToken = refreshRes.body.data.accessToken;
    expect(refreshRes.body.data.user.role).toBe('seller');

    // 6. Alice uploads private digital asset
    const assetBytes = Buffer.from('PK\x03\x04-ALICE-E2E-ASSET-BYTES-2026');
    const uploadRes = await request(app)
      .post('/api/v1/seller/uploads')
      .set(bearer(aliceToken))
      .attach('file', assetBytes, { filename: 'alice-ui-kit.zip', contentType: 'application/zip' });
    expect(uploadRes.status).toBe(201);
    const uploadedFile = uploadRes.body.data.files[0];

    // 7. Alice creates product -> pending_review
    const createProdRes = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(aliceToken))
      .send({
        title: 'Alice Enterprise UI Kit',
        description: 'Complete enterprise Figma and Tailwind component kit with tokens.',
        category: 'ui-kits-figma',
        tags: ['figma', 'enterprise', 'ui-kit'],
        price: 100,
        files: [uploadedFile],
      });
    expect(createProdRes.status).toBe(201);
    expect(createProdRes.body.data.status).toBe('pending_review');
    const productId = createProdRes.body.data.id;
    const productSlug = createProdRes.body.data.slug;

    // Not visible publicly before approval
    expect((await request(app).get(`/api/v1/products/${productSlug}`)).status).toBe(404);

    // 8. Admin approves product -> visible in public search/pagination without storageKey
    const approveProdRes = await request(app)
      .post(`/api/v1/admin/products/${productId}/approve`)
      .set(bearer(adminToken))
      .send({ note: 'Approved for catalog' });
    expect(approveProdRes.status).toBe(200);
    expect(approveProdRes.body.data.status).toBe('approved');

    const catalogRes = await request(app).get('/api/v1/products?q=Enterprise&page=1&limit=10');
    expect(catalogRes.status).toBe(200);
    const found = catalogRes.body.data.find((p) => p.id === productId);
    expect(found).toBeTruthy();
    expect(found.files[0].storageKey).toBeUndefined();

    // 9. Second Buyer registers and creates order (tampered price/status ignored)
    const bobReg = await request(app).post('/api/v1/auth/register').send({
      name: 'Buyer Bob',
      email: 'bob-e2e@test.local',
      password: 'Password123!',
    });
    expect(bobReg.status).toBe(201);
    const bobToken = bobReg.body.data.accessToken;

    const orderRes = await request(app)
      .post('/api/v1/orders')
      .set(bearer(bobToken))
      .send({
        items: [{ productId, qty: 1, price: 0.01 }],
        total: 0.01,
        status: 'paid',
      });
    expect(orderRes.status).toBe(201);
    const order = orderRes.body.data;
    expect(order.status).toBe('pending');
    expect(order.total).toBe(100);
    expect(order.platformFee).toBe(10); // 10%
    expect(order.sellerNet).toBe(90); // 90%

    // 10. Buyer initiates Stripe Checkout + verified webhook marks paid (and duplicate is idempotent)
    const checkoutRes = await request(app)
      .post('/api/v1/payments/checkout')
      .set(bearer(bobToken))
      .send({ orderId: order.id });
    expect(checkoutRes.status).toBe(200);

    const whPayload = JSON.stringify({
      id: 'evt_e2e_paid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: checkoutRes.body.data.sessionId,
          payment_status: 'paid',
          payment_intent: 'pi_e2e_1',
          amount_total: 10000,
          metadata: { orderId: order.id, paymentId: checkoutRes.body.data.paymentId },
        },
      },
    });
    const sig = realStripe.webhooks.generateTestHeaderString({ payload: whPayload, secret: TEST_WEBHOOK_SECRET });

    const wh1 = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(whPayload);
    expect(wh1.status).toBe(200);
    expect(wh1.body.data.duplicate).toBe(false);

    const wh2 = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(whPayload);
    expect(wh2.status).toBe(200);
    expect(wh2.body.data.duplicate).toBe(true);

    // 11. Buyer mints signed download token and downloads exact private asset bytes
    const mintRes = await request(app)
      .post(`/api/v1/downloads/${order.id}/${order.items[0].id}`)
      .set(bearer(bobToken));
    expect(mintRes.status).toBe(200);

    const binaryParser = (res, cb) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    };
    const dlRes = await request(app).get(mintRes.body.data.downloadPath).buffer(true).parse(binaryParser);
    expect(dlRes.status).toBe(200);
    expect(Buffer.compare(dlRes.body, assetBytes)).toBe(0);

    // 12. Buyer submits verified-purchase review -> updates product rating
    const reviewRes = await request(app)
      .post(`/api/v1/products/${productId}/reviews`)
      .set(bearer(bobToken))
      .send({
        rating: 5,
        title: 'Excellent UI Kit',
        comment: 'Everything in this enterprise kit worked cleanly out of the box.',
      });
    expect(reviewRes.status).toBe(201);

    const ratedProd = await request(app).get(`/api/v1/products/${productSlug}`);
    expect(ratedProd.body.data.rating).toEqual({ avg: 5, count: 1 });

    // 13. Seller checks live earnings dashboard (90% = $90)
    const sellerDash = await request(app).get('/api/v1/dashboard/seller').set(bearer(aliceToken));
    expect(sellerDash.status).toBe(200);
    expect(sellerDash.body.data.revenue).toEqual({
      gross: 100,
      platformFee: 10,
      netEarnings: 90,
    });
    expect(sellerDash.body.data.unitsSold).toBe(1);
    expect(sellerDash.body.data.reviews).toEqual({ total: 1, avgRating: 5, pendingReplies: 1 });

    // 14. Admin checks live platform commission dashboard (10% = $10)
    const adminDash = await request(app).get('/api/v1/dashboard/admin').set(bearer(adminToken));
    expect(adminDash.status).toBe(200);
    expect(adminDash.body.data.orders.gmv).toBe(100);
    expect(adminDash.body.data.orders.platformCommission).toBe(10);
    expect(adminDash.body.data.orders.sellerNet).toBe(90);
    expect(adminDash.body.data.payments.commissionTotal).toBe(10);
  });
});
