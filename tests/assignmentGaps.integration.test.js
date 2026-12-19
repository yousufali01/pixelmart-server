import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';

/**
 * Assignment rules: password policy, short description, public seller profile,
 * six featured products, and keyword search on a database with NO indexes built.
 */

let replSet;
let app;
let seller;
let admin;

const login = async (email) => (await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD })).body.data;
const as = (who) => ({ Authorization: `Bearer ${who.accessToken}` });

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await seed();
  app = createApp();
  seller = await login('seller@pixelmart.dev');
  admin = await login('admin@pixelmart.dev');
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('password rule: 6+ characters with upper and lower case', () => {
  const register = (password, email) => request(app).post('/api/v1/auth/register').send({ name: 'New Buyer', email, password });
  const signUp = (password, email) =>
    request(app).post('/api/auth/sign-up/email').set('Origin', 'http://localhost:3000').send({ name: 'New Buyer', email, password });

  it('accepts "Abcdef" and rejects weaker passwords on both sign-up routes', async () => {
    expect((await register('Abcdef', 'ok1@example.com')).status).toBe(201);
    expect((await signUp('Abcdef', 'ok2@example.com')).status).toBe(200);
    for (const [i, weak] of ['Abcde', 'abcdefgh', 'ABCDEFGH'].entries()) {
      expect((await register(weak, `bad${i}@example.com`)).status, weak).toBe(400);
      expect((await signUp(weak, `worse${i}@example.com`)).status, weak).toBe(400);
    }
  });
});

describe('buyer profile phone and bio', () => {
  it('saves them, returns them on /me and ignores role changes', async () => {
    const buyer = await login('buyer@pixelmart.dev');
    const res = await request(app).patch('/api/v1/auth/me').set(as(buyer)).send({ phone: '+880 1700-000000', bio: 'I collect icon packs.', role: 'admin' });
    expect(res.status).toBe(200);
    const me = await request(app).get('/api/v1/auth/me').set(as(buyer));
    expect(me.body.data).toMatchObject({ phone: '+880 1700-000000', bio: 'I collect icon packs.', role: 'buyer' });
    expect((await request(app).patch('/api/v1/auth/me').set(as(buyer)).send({ phone: '<script>' })).status).toBe(400);
  });
});

describe('search and featured on a database without indexes', () => {
  it('answers keyword search for public, seller, admin and AI finder', async () => {
    for (const [url, who] of [
      ['/api/v1/products?q=icon'],
      ['/api/v1/recommendations/ai?query=dashboard'],
      ['/api/v1/seller/products?q=icon', seller],
      ['/api/v1/admin/products?q=icon', admin],
    ]) {
      const res = await request(app).get(url).set(who ? as(who) : {});
      expect(res.status, url).toBe(200);
    }
  });

  it('returns six featured products even when fewer are flagged', async () => {
    const res = await request(app).get('/api/v1/products/featured?limit=6');
    expect(res.body.data).toHaveLength(6);
  });
});

describe('short description and public seller profile', () => {
  it('stores and returns shortDescription, capped at 200 characters', async () => {
    const body = {
      title: 'Short Blurb Kit',
      description: 'A full description that is long enough to be accepted.',
      shortDescription: 'A tidy one-line summary.',
      category: '3d-icons',
      price: 10,
      status: 'draft',
    };
    const created = await request(app).post('/api/v1/seller/products').set(as(seller)).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data.shortDescription).toBe('A tidy one-line summary.');
    const tooLong = await request(app).post('/api/v1/seller/products').set(as(seller)).send({ ...body, shortDescription: 'x'.repeat(201) });
    expect(tooLong.status).toBe(400);
  });

  it('GET /creators/:id shows safe fields, and ?seller= lists only approved products', async () => {
    const res = await request(app).get(`/api/v1/creators/${seller.user.id}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(['bio', 'id', 'image', 'joinedAt', 'name', 'productCount', 'shopName']);
    const list = await request(app).get(`/api/v1/products?seller=${seller.user.id}&limit=50`);
    expect(list.body.data).toHaveLength(Math.min(res.body.data.productCount, 50));
    expect(list.body.data.every((p) => p.sellerId === seller.user.id && p.status === 'approved')).toBe(true);
    expect((await request(app).get(`/api/v1/creators/${admin.user.id}`)).status).toBe(404);
    expect((await request(app).get('/api/v1/creators/nope')).status).toBe(404);
    expect((await request(app).get('/api/v1/products?seller=nope')).status).toBe(400);
  });
});
