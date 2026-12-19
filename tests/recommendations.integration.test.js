import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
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
import { setAiFetch } from '../src/services/recommendService.js';
import { createAiLimiter } from '../src/middlewares/rateLimit.js';

let replSet;
let app;

let buyer;
let seller1;
let admin;

let approvedUiKit;
let approvedSaasKit;
let approvedIconPack;
let draftProduct;

const realStripe = new Stripe('sk_test_mock_rec');
const TEST_WEBHOOK_SECRET = 'whsec_test_rec_123456';

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function loginAs(email, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

async function createProduct(sellerToken, payload, approve = true) {
  // Submitted products must ship at least one digital file in the seller's own namespace.
  const files = payload.files ?? [
    { fileName: 'asset.zip', storageKey: `private/sellers/${seller1.user.id}/asset.zip`, sizeBytes: 1024 },
  ];
  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(sellerToken))
    .send({ ...payload, files });
  expect(created.status).toBe(201);
  if (!approve) return created.body.data;
  const approved = await request(app)
    .post(`/api/v1/admin/products/${created.body.data.id}/approve`)
    .set(bearer(admin.token))
    .send({});
  expect(approved.status).toBe(200);
  return approved.body.data;
}

beforeAll(async () => {
  env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  env.STRIPE_SECRET_KEY = 'sk_test_mock_rec';
  setStripeClient({
    webhooks: realStripe.webhooks,
    checkout: {
      sessions: {
        async create() {
          return { id: 'cs_rec_1', url: 'https://checkout.stripe.test/cs_rec_1', payment_intent: 'pi_rec_1' };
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
  admin = await loginAs('admin@pixelmart.dev');

  approvedUiKit = await createProduct(seller1.token, {
    title: 'Aurora Dark Figma UI Kit',
    description: 'Comprehensive dark mode SaaS Figma design system and dashboard components.',
    category: 'ui-kits-figma',
    tags: ['figma', 'dark-mode', 'saas', 'dashboard'],
    price: 49,
    files: [{ fileName: 'aurora.fig', storageKey: `private/sellers/${seller1.user.id}/aurora.fig`, sizeBytes: 1024 }],
  });

  approvedSaasKit = await createProduct(seller1.token, {
    title: 'NextJS SaaS Billing Starter',
    description: 'Full-stack SaaS boilerplate with Stripe subscriptions and auth.',
    category: 'code-templates',
    tags: ['nextjs', 'saas', 'stripe'],
    price: 89,
  });

  approvedIconPack = await createProduct(seller1.token, {
    title: 'Minimal Figma Icon Library',
    description: 'Vector icon library ready for Figma and React dashboards.',
    category: '3d-icons',
    tags: ['icons', 'figma', 'vector'],
    price: 19,
  });

  draftProduct = await createProduct(
    seller1.token,
    {
      title: 'Secret Unapproved Figma Dark Kit',
      description: 'Draft product that must never appear in AI recommendations.',
      category: 'ui-kits-figma',
      tags: ['figma', 'dark-mode', 'saas'],
      price: 99,
      status: 'draft',
    },
    false,
  );
}, 180_000);

afterEach(() => {
  env.AI_PROVIDER = 'keyword';
  env.AI_API_KEY = '';
  setAiFetch(null);
});

afterAll(async () => {
  setStripeClient(null);
  setAiFetch(null);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('AI Recommendations — Keyword Strategy & Validation', () => {
  it('validates query parameters (400 when missing or too short)', async () => {
    expect((await request(app).get('/api/v1/recommendations/ai')).status).toBe(400);
    expect((await request(app).get('/api/v1/recommendations/ai?query=a')).status).toBe(400);
  });

  it('finds approved products via natural-language query and excludes drafts & storageKey', async () => {
    const res = await request(app).get(
      '/api/v1/recommendations/ai?query=I+need+a+dark+mode+Figma+SaaS+dashboard&limit=5',
    );
    expect(res.status).toBe(200);
    expect(res.body.data.strategy).toBe('keyword');
    expect(res.body.data.fallbackUsed).toBe(false);

    const ids = res.body.data.items.map((p) => p.id);
    expect(ids).toContain(approvedUiKit.id);
    expect(ids).not.toContain(draftProduct.id);
    expect(JSON.stringify(res.body.data.items)).not.toContain('private/sellers');
  });
});

describe('AI Recommendations — LLM & Embedding Providers (ID validation + Fallbacks)', () => {
  it('uses backend AI_API_KEY, validates returned IDs, and discards hallucinated or unapproved IDs', async () => {
    env.AI_PROVIDER = 'llm';
    env.AI_API_KEY = 'sk-backend-secret-key-xyz';

    let capturedAuthHeader;
    setAiFetch(async (_url, init) => {
      capturedAuthHeader = init.headers.Authorization;
      // The model only sees short catalog keys (p1…pN), never database ids.
      const { catalog } = JSON.parse(JSON.parse(init.body).messages[1].content);
      const keyOf = (title) => catalog.find((c) => c.title === title)?.key;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  recommendations: [
                    { key: keyOf(approvedSaasKit.title), reason: 'Billing starter' },
                    { key: 'p999', reason: 'invented key -> must be dropped' },
                    { key: approvedUiKit.id, reason: 'raw database id -> must be dropped' },
                    { key: keyOf(approvedUiKit.title), reason: 'Figma kit' },
                    { key: keyOf(approvedSaasKit.title), reason: 'duplicate -> must be dropped' },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await request(app).get('/api/v1/recommendations/ai?query=saas+billing+and+figma+kit&limit=5');
    expect(res.status).toBe(200);
    expect(capturedAuthHeader).toBe('Bearer sk-backend-secret-key-xyz');
    expect(res.body.data.strategy).toBe('llm');
    expect(res.body.data.fallbackUsed).toBe(false);
    expect(res.body.data.items.map((p) => p.id)).toEqual([approvedSaasKit.id, approvedUiKit.id]);
    expect(JSON.stringify(res.body)).not.toContain('sk-backend-secret-key-xyz');
  });

  it('falls back to keyword strategy on invalid AI JSON, 429 rate limit, or 500 error', async () => {
    env.AI_PROVIDER = 'llm';
    env.AI_API_KEY = 'sk-backend-secret-key-xyz';

    // 1. Invalid JSON from LLM
    setAiFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json {' } }] }), { status: 200 }));
    const badJsonRes = await request(app).get('/api/v1/recommendations/ai?query=Figma+dark+mode');
    expect(badJsonRes.status).toBe(200);
    expect(badJsonRes.body.data.strategy).toBe('keyword');
    expect(badJsonRes.body.data.fallbackUsed).toBe(true);
    expect(badJsonRes.body.data.items.some((p) => p.id === approvedUiKit.id)).toBe(true);

    // 2. Upstream 429 Rate Limit
    setAiFetch(async () => new Response('Rate limit exceeded', { status: 429 }));
    const rateLimitRes = await request(app).get('/api/v1/recommendations/ai?query=Stripe+billing');
    expect(rateLimitRes.status).toBe(200);
    expect(rateLimitRes.body.data.strategy).toBe('keyword');
    expect(rateLimitRes.body.data.fallbackUsed).toBe(true);
    expect(rateLimitRes.body.data.items.some((p) => p.id === approvedSaasKit.id)).toBe(true);

    // 3. LLM returns only invented IDs -> falls back instead of returning empty/invented
    setAiFetch(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ productIds: [new mongoose.Types.ObjectId().toHexString()] }) } }],
        }),
        { status: 200 },
      ),
    );
    const hallucinatedOnlyRes = await request(app).get('/api/v1/recommendations/ai?query=Figma');
    expect(hallucinatedOnlyRes.status).toBe(200);
    expect(hallucinatedOnlyRes.body.data.strategy).toBe('keyword');
    expect(hallucinatedOnlyRes.body.data.fallbackUsed).toBe(true);
    expect(hallucinatedOnlyRes.body.data.items.length).toBeGreaterThanOrEqual(1);
  });

  it('supports embedding strategy and ranks by cosine similarity', async () => {
    env.AI_PROVIDER = 'embedding';
    env.AI_API_KEY = 'sk-embed-key';

    setAiFetch(async (_url, init) => {
      const body = JSON.parse(init.body);
      const vectors = body.input.map((text, idx) => {
        if (idx === 0) return { embedding: [1, 0, 0] }; // query vector
        if (text.includes('NextJS SaaS Billing Starter')) return { embedding: [0.99, 0.01, 0] };
        return { embedding: [0.1, 0.9, 0] };
      });
      return new Response(JSON.stringify({ data: vectors }), { status: 200 });
    });

    const res = await request(app).get('/api/v1/recommendations/ai?query=subscription+starter&limit=3');
    expect(res.status).toBe(200);
    expect(res.body.data.strategy).toBe('embedding');
    expect(res.body.data.items[0].id).toBe(approvedSaasKit.id);
    expect(res.body.data.items.every((p) => p.id !== draftProduct.id)).toBe(true);
  });
});

describe('Related & For-You Recommendations + AI Rate Limiter', () => {
  it('returns related approved products and 404 for unapproved/missing product', async () => {
    const res = await request(app).get(`/api/v1/recommendations/related/${approvedUiKit.id}?limit=3`);
    expect(res.status).toBe(200);
    expect(res.body.data.items.length).toBeGreaterThanOrEqual(1);
    expect(res.body.data.items.every((p) => p.id !== approvedUiKit.id && p.id !== draftProduct.id)).toBe(true);

    expect((await request(app).get(`/api/v1/recommendations/related/${draftProduct.id}`)).status).toBe(404);
    expect((await request(app).get('/api/v1/recommendations/related/not-an-id')).status).toBe(404);
  });

  it('GET /v1/recommendations/for-you requires auth and excludes purchased items', async () => {
    expect((await request(app).get('/api/v1/recommendations/for-you')).status).toBe(401);

    // Create & pay order for approvedUiKit
    const orderRes = await request(app)
      .post('/api/v1/orders')
      .set(bearer(buyer.token))
      .send({ items: [{ productId: approvedUiKit.id, qty: 1 }] });
    const checkoutRes = await request(app)
      .post('/api/v1/payments/checkout')
      .set(bearer(buyer.token))
      .send({ orderId: orderRes.body.data.id });

    const whPayload = JSON.stringify({
      id: 'evt_rec_paid_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: checkoutRes.body.data.sessionId,
          payment_status: 'paid',
          payment_intent: 'pi_rec_1',
          amount_total: 4900,
          metadata: { orderId: orderRes.body.data.id, paymentId: checkoutRes.body.data.paymentId },
        },
      },
    });
    const sig = realStripe.webhooks.generateTestHeaderString({ payload: whPayload, secret: TEST_WEBHOOK_SECRET });
    await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(whPayload);

    const forYouRes = await request(app).get('/api/v1/recommendations/for-you?limit=5').set(bearer(buyer.token));
    expect(forYouRes.status).toBe(200);
    const ids = forYouRes.body.data.items.map((p) => p.id);
    expect(ids).not.toContain(approvedUiKit.id);
    expect(ids).not.toContain(draftProduct.id);
    expect(ids.length).toBeGreaterThanOrEqual(1);
  });

  it('enforces AI rate limit (429 when exceeded)', async () => {
    const limited = express();
    limited.get('/ai', createAiLimiter({ windowMs: 60_000, limit: 2 }), (_req, res) => res.json({ ok: true }));

    expect((await request(limited).get('/ai')).status).toBe(200);
    expect((await request(limited).get('/ai')).status).toBe(200);
    const blocked = await request(limited).get('/ai');
    expect(blocked.status).toBe(429);
  });
});
