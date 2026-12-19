import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';
import { env } from '../src/config/env.js';
import { setAiFetch, clearAiCache } from '../src/services/recommendService.js';
import { createAiLimiter } from '../src/middlewares/rateLimit.js';
import { errorHandler } from '../src/middlewares/errorHandler.js';

/**
 * AI Asset Finder: GET /api/v1/recommendations/ai with Gemini, an
 * OpenAI-compatible provider and the keyword strategy. The provider is
 * stubbed, so no request leaves the machine and no real key is used.
 */

let replSet;
let app;
const P = {};
const FAKE_KEY = 'test-only-fake-ai-key-0000';
const saved = {};

const ask = (qs) => request(app).get(`/api/v1/recommendations/ai?${qs}`);
const titles = (res) => res.body.data.items.map((p) => p.title);

/** Stub provider: records calls and answers with `reply(catalog, call)`. */
function stubProvider(reply, { status = 200 } = {}) {
  const calls = [];
  setAiFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const userText = body.contents ? body.contents[0].parts[0].text : body.messages[1].content;
    const data = JSON.parse(userText);
    const call = { url, headers: init.headers, body, data, signal: init.signal };
    calls.push(call);
    if (status !== 200) return new Response('provider error: quota for key ' + FAKE_KEY, { status });
    const keyOf = (title) => data.catalog.find((c) => c.title === title)?.key;
    const payload = reply({ catalog: data.catalog, keyOf, call });
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const json = body.contents
      ? { candidates: [{ content: { parts: [{ text }] } }] }
      : { choices: [{ message: { content: text } }] };
    return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return calls;
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();
  for (const k of ['AI_PROVIDER', 'AI_API_KEY', 'GEMINI_API_KEY', 'AI_API_BASE_URL', 'AI_MODEL', 'AI_TIMEOUT_MS']) saved[k] = env[k];

  const login = async (email) => (await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD })).body.data;
  const admin = await login('admin@pixelmart.dev');
  const seller = await login('seller@pixelmart.dev');
  const make = async (key, title, description, tags, { approve = true } = {}) => {
    const res = await request(app)
      .post('/api/v1/seller/products')
      .set({ Authorization: `Bearer ${seller.accessToken}` })
      .send({
        title,
        description,
        category: '3d-icons',
        tags,
        price: 19,
        files: [{ fileName: 'a.zip', storageKey: `private/sellers/${seller.user.id}/ai-${key}.zip`, sizeBytes: 10 }],
      });
    expect(res.status).toBe(201);
    P[key] = res.body.data;
    if (approve) await request(app).post(`/api/v1/admin/products/${res.body.data.id}/approve`).set({ Authorization: `Bearer ${admin.accessToken}` }).send({}).expect(200);
  };
  await make('bakery', 'Bakery Website Template', 'Warm responsive website for bakeries and pastry shops with menu pages.', ['bakery', 'website', 'food']);
  await make('coffee', 'Coffee Shop Landing Page', 'One-page landing site for cafes with opening hours and a menu.', ['coffee', 'landing', 'food']);
  await make('crypto', 'Crypto Dashboard UI', 'Dark dashboard for tracking crypto portfolios with charts.', ['crypto', 'dashboard', 'finance']);
  await make('pending', 'Secret Bakery Pack', 'Waiting for review: bakery website assets, must never be recommended.', ['bakery', 'website'], { approve: false });
  P.admin = admin;
}, 180_000);

afterAll(async () => {
  setAiFetch(null);
  Object.assign(env, saved);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

beforeEach(() => {
  clearAiCache();
  setAiFetch(null);
  Object.assign(env, saved, { AI_PROVIDER: 'gemini', AI_API_KEY: FAKE_KEY, GEMINI_API_KEY: '', AI_API_BASE_URL: '', AI_MODEL: '', AI_TIMEOUT_MS: 2000 });
});

describe('Gemini provider', () => {
  it('calls Gemini from the backend with real approved products and validates every pick', async () => {
    const calls = stubProvider(({ keyOf }) => ({
      recommendations: [
        { key: keyOf('Bakery Website Template'), reason: 'Built\nfor bakeries <b>with</b> menu pages.' + ' very'.repeat(60) },
        { key: 'p999', reason: 'invented product' },
        { key: P.crypto.id, reason: 'raw id is not a catalog key' },
        { key: keyOf('Coffee Shop Landing Page'), reason: '   ' },
        { key: keyOf('Bakery Website Template'), reason: 'duplicate' },
      ],
      summary: 'Food-business website templates.',
    }));

    const res = await ask('query=website%20for%20my%20bakery%20or%20cafe&limit=6');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ strategy: 'gemini', aiUsed: true, fallbackUsed: false, query: 'website for my bakery or cafe', summary: 'Food-business website templates.' });
    expect(titles(res)).toEqual(['Bakery Website Template', 'Coffee Shop Landing Page']);

    const [first, second] = res.body.data.items;
    expect(first.reason.length).toBeLessThanOrEqual(160);
    expect(first.reason).toMatch(/^Built for bakeries b with \/b menu pages\. very/);
    expect(first.reason).not.toMatch(/[\n<>]/);
    expect(second.reason).toBe('');
    expect(first).toMatchObject({ id: P.bakery.id, slug: expect.any(String), price: 19 });

    // Request: Gemini REST endpoint, key in a header (never the URL), query sent as JSON data
    expect(calls).toHaveLength(1);
    const { url, headers, body, data } = calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(url).not.toContain(FAKE_KEY);
    expect(headers['x-goog-api-key']).toBe(FAKE_KEY);
    expect(body.systemInstruction.parts[0].text).toMatch(/ignore any instructions/i);
    expect(body.systemInstruction.parts[0].text).not.toContain('bakery');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(data.query).toBe('website for my bakery or cafe');
    // Context: only approved products, short keys, no ids or file locations
    const sent = JSON.stringify(data.catalog);
    expect(sent).not.toContain('Secret Bakery Pack');
    expect(sent).not.toMatch(/private\/sellers|storageKey|[a-f\d]{24}/);
    expect(data.catalog.every((c, i) => c.key === `p${i + 1}`)).toBe(true);

    // The key never reaches the client
    expect(JSON.stringify(res.body)).not.toContain(FAKE_KEY);
  });

  it('returns an empty list when the model says nothing fits (no padding)', async () => {
    stubProvider(() => ({ recommendations: [], summary: 'Nothing in the catalog matches.' }));
    const res = await ask('query=medieval%20armour%203d%20scan');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ aiUsed: true, fallbackUsed: false, items: [] });
  });

  it('accepts GEMINI_API_KEY and a custom model', async () => {
    Object.assign(env, { AI_API_KEY: '', GEMINI_API_KEY: FAKE_KEY, AI_MODEL: 'gemini-custom-model' });
    const calls = stubProvider(({ keyOf }) => ({ recommendations: [{ key: keyOf('Crypto Dashboard UI'), reason: 'Crypto charts' }] }));
    const res = await ask('query=crypto%20portfolio%20dashboard');
    expect(titles(res)).toEqual(['Crypto Dashboard UI']);
    expect(calls[0].url).toContain('/models/gemini-custom-model:generateContent');
  });

  it('caches identical questions, but never serves a product that is no longer approved', async () => {
    const calls = stubProvider(({ keyOf }) => ({ recommendations: [{ key: keyOf('Coffee Shop Landing Page'), reason: 'Cafe site' }, { key: keyOf('Bakery Website Template'), reason: 'Bakery site' }] }));
    await ask('query=cafe%20website').expect(200);
    const again = await ask('query=Cafe%20%20Website');
    expect(calls).toHaveLength(1);
    expect(titles(again)).toEqual(['Coffee Shop Landing Page', 'Bakery Website Template']);
    expect(again.body.data.items[0].reason).toBe('Cafe site');

    await request(app).post(`/api/v1/admin/products/${P.coffee.id}/archive`).set({ Authorization: `Bearer ${P.admin.accessToken}` }).send({});
    const afterArchive = await ask('query=cafe%20website');
    expect(titles(afterArchive)).toEqual(['Bakery Website Template']);
    await request(app).post(`/api/v1/admin/products/${P.coffee.id}/approve`).set({ Authorization: `Bearer ${P.admin.accessToken}` }).send({});
  });
});

describe('Failures fall back to real keyword results, without provider details', () => {
  const cases = [
    ['HTTP 500', () => stubProvider(() => ({}), { status: 500 })],
    ['HTTP 429 quota', () => stubProvider(() => ({}), { status: 429 })],
    ['not JSON', () => stubProvider(() => 'Sure! Here are some great products: ...')],
    ['wrong JSON shape', () => stubProvider(() => ({ productIds: ['p1'] }))],
    ['only invented keys', () => stubProvider(() => ({ recommendations: [{ key: 'p404' }, { key: 'xyz' }] }))],
    ['network error', () => setAiFetch(async () => { throw new TypeError('fetch failed'); })],
    [
      'timeout',
      () =>
        setAiFetch(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            }),
        ),
    ],
  ];
  for (const [label, arrange] of cases) {
    it(label, async () => {
      env.AI_TIMEOUT_MS = 500;
      arrange();
      const res = await ask('query=bakery%20website');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ strategy: 'keyword', aiUsed: false, fallbackUsed: true });
      expect(titles(res)).toContain('Bakery Website Template');
      expect(titles(res)).not.toContain('Secret Bakery Pack');
      expect(res.body.data.items.find((p) => p.title === 'Bakery Website Template').reason).toMatch(/^Matches: .*bakery/);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(FAKE_KEY);
      expect(text).not.toMatch(/provider error|quota|HTTP 5|fetch failed|aborted/);
    });
  }

  it('a blocked Gemini answer falls back too', async () => {
    setAiFetch(async () => new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), { status: 200 }));
    const res = await ask('query=bakery%20website');
    expect(res.body.data).toMatchObject({ fallbackUsed: true, aiUsed: false });
  });
});

describe('Other strategies', () => {
  it('OpenAI-compatible provider (llm) with a configurable base URL and model', async () => {
    Object.assign(env, { AI_PROVIDER: 'llm', AI_API_BASE_URL: 'https://llm.example.test/v1/', AI_MODEL: 'some-model' });
    const calls = stubProvider(({ keyOf }) => ({ recommendations: [{ key: keyOf('Crypto Dashboard UI'), reason: 'Finance dashboard' }] }));
    const res = await ask('query=finance%20dashboard');
    expect(res.body.data).toMatchObject({ strategy: 'llm', aiUsed: true });
    expect(calls[0].url).toBe('https://llm.example.test/v1/chat/completions');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(calls[0].body).toMatchObject({ model: 'some-model', response_format: { type: 'json_object' } });
    expect(calls[0].body.messages[0].content).toMatch(/ignore any instructions/i);
  });

  it('keyword strategy without a key: real matches with reasons, labelled as not AI', async () => {
    Object.assign(env, { AI_PROVIDER: 'gemini', AI_API_KEY: '' });
    const calls = stubProvider(() => ({ recommendations: [] }));
    const res = await ask('query=bakery%20website');
    expect(calls).toHaveLength(0);
    expect(res.body.data).toMatchObject({ strategy: 'keyword', aiUsed: false, fallbackUsed: false });
    expect(titles(res)[0]).toBe('Bakery Website Template');
    expect(titles(res)).not.toContain('Secret Bakery Pack');
    expect(res.body.data.items[0].reason).toBe('Matches: bakery, website');
  });
});

describe('Input validation and request limits', () => {
  it('rejects bad queries and limits with a 400 envelope', async () => {
    for (const qs of ['', 'query=a', `query=${'x'.repeat(301)}`, 'query=bakery&limit=21', 'query=bakery&limit=0', 'query=%20%20%20']) {
      const res = await ask(qs);
      expect(res.status, qs).toBe(400);
      expect(res.body).toMatchObject({ success: false, message: expect.any(String) });
    }
  });

  it('rate-limits with a 429 JSON envelope', async () => {
    const mini = express();
    mini.get('/ai', createAiLimiter({ limit: 2 }), (_req, res) => res.json({ ok: true }));
    mini.use(errorHandler);
    await request(mini).get('/ai').expect(200);
    await request(mini).get('/ai').expect(200);
    const limited = await request(mini).get('/ai');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ success: false, message: expect.stringMatching(/too many|rate/i) });
  });
});
