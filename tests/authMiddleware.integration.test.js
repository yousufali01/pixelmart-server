import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth, getAuth, getAuthDb } from '../src/auth/betterAuth.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { createApp } from '../src/app.js';
import { seed } from '../src/seeds/seed.js';
import { DEMO_PASSWORD } from '../src/seeds/data.js';
import { env } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { ROLES, verifyToken, verifyAdmin, verifySeller, verifyBuyer, requireAuth } from '../src/auth/guards.js';
import { Order } from '../src/models/Order.js';
import { Payment } from '../src/models/Payment.js';
import { User } from '../src/models/User.js';

/**
 * Challenge 4: how Express verifies Better Auth credentials, role middleware,
 * ownership, privilege escalation, blocked accounts and token errors.
 */

let replSet;
let app;
let admin;
let seller1;
let seller2;
let buyer1;
let buyer2;
let product;
let order;
let payment;
let review;

const PASSWORD = 'Str0ng!Passw0rd';
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function login(email, password = PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status, email).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user, cookie: res.headers['set-cookie'] };
}
async function register(name, email, extra = {}) {
  const res = await request(app).post('/api/v1/auth/register').send({ name, email, password: PASSWORD, ...extra });
  expect(res.status, email).toBe(201);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}
/** A raw Better Auth session token (what Better Auth's bearer flow hands out). */
async function betterAuthSessionToken(email) {
  const res = await getAuth().api.signInEmail({ body: { email, password: PASSWORD } });
  expect(res.token).toEqual(expect.any(String));
  return res.token;
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  admin = await login('admin@pixelmart.dev', DEMO_PASSWORD);
  seller1 = await register('Seller One', 'auth.seller1@example.com');
  seller2 = await register('Seller Two', 'auth.seller2@example.com');
  for (const [s, slug] of [[seller1, 'auth-seller-one'], [seller2, 'auth-seller-two']]) {
    await request(app).patch(`/api/v1/admin/users/${s.user.id}`).set(bearer(admin.token)).send({ role: 'seller' }).expect(200);
    await User.updateOne({ _id: s.user.id }, { $set: { sellerProfile: { shopName: slug, shopSlug: slug } } });
  }
  buyer1 = await register('Buyer One', 'auth.buyer1@example.com');
  buyer2 = await register('Buyer Two', 'auth.buyer2@example.com');

  const created = await request(app)
    .post('/api/v1/seller/products')
    .set(bearer(seller1.token)) // the token still says "buyer": the role is read live
    .send({
      title: 'Auth Matrix Pack',
      description: 'A product owned by seller one for the authorization tests.',
      category: '3d-icons',
      tags: ['auth'],
      price: 15,
      files: [{ fileName: 'pack.zip', storageKey: `private/sellers/${seller1.user.id}/auth.zip`, sizeBytes: 10 }],
    });
  expect(created.status).toBe(201);
  product = (await request(app).post(`/api/v1/admin/products/${created.body.data.id}/approve`).set(bearer(admin.token)).send({})).body.data;

  const o = await request(app).post('/api/v1/orders').set(bearer(buyer1.token)).send({ items: [{ productId: product.id, quantity: 1 }] });
  order = await Order.findById(o.body.data.id).lean();
  payment = await Payment.create({
    orderId: order._id,
    buyerId: order.buyerId,
    stripeCheckoutSessionId: `cs_test_auth_${order._id}`,
    stripePaymentIntentId: `pi_test_auth_${order._id}`,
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
        downloads: order.items.map((i) => ({ itemId: i._id, productId: i.productId, tokenVersion: 1, maxDownloads: 20, usedCount: 0, revoked: false })),
      },
    },
  );
  order = await Order.findById(order._id).lean();
  review = (await request(app).post(`/api/v1/products/${product.id}/reviews`).set(bearer(buyer1.token)).send({ rating: 4, comment: 'Solid pack, clean files and good naming.' })).body.data;
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Middleware and roles', () => {
  it('exposes verifyToken / verifyAdmin / verifySeller / verifyBuyer and exactly three roles', () => {
    expect(ROLES).toEqual(['buyer', 'seller', 'admin']);
    expect(verifyToken).toBe(requireAuth);
    for (const mw of [verifyAdmin, verifySeller, verifyBuyer]) {
      expect(mw).toHaveLength(2);
      expect(mw[0]).toBe(requireAuth);
    }
    expect(User.schema.path('role').enumValues).toEqual(ROLES);
  });

  it('refuses an account whose stored role is not one of the three', async () => {
    const odd = await register('Odd Role', 'auth.oddrole@example.com');
    await User.collection.updateOne({ _id: new (await import('mongoose')).default.Types.ObjectId(odd.user.id) }, { $set: { role: 'superadmin' } });
    const res = await request(app).get('/api/v1/auth/me').set(bearer(odd.token));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Account role is not recognised');
  });
});

describe('Missing, invalid and expired credentials (401)', () => {
  const probe = (headers = {}) => request(app).get('/api/v1/orders').set(headers);

  it('answers 401 with a clear message for each bad credential', async () => {
    const cases = [
      [{}, /Authentication required|Unauthorized/i],
      [{ Authorization: 'Bearer' }, /Missing access token|Invalid access token/],
      [{ Authorization: 'Bearer    ' }, /Missing access token|Invalid access token/],
      [{ Authorization: 'Bearer not-a-real-token' }, /Invalid access token/],
      [{ Authorization: 'Basic dXNlcjpwYXNz' }, /./], // not a Bearer → no credential
      [bearer(`${buyer1.token.slice(0, -4)}AAAA`), /Invalid access token/], // tampered signature
      [bearer(signAccessToken({ sub: buyer1.user.id }, { expiresIn: '-10s' })), /Access token expired/],
      [bearer(jwt.sign({ sub: buyer1.user.id, role: 'buyer' }, 'a-different-secret-entirely', { issuer: 'pixelmart', audience: 'pixelmart-api' })), /Invalid access token/],
      [bearer(jwt.sign({ sub: buyer1.user.id, role: 'buyer' }, env.JWT_ACCESS_SECRET, { issuer: 'someone-else', audience: 'pixelmart-api' })), /Invalid access token/],
      [bearer(jwt.sign({ sub: buyer1.user.id }, env.JWT_ACCESS_SECRET, { algorithm: 'HS512', issuer: 'pixelmart', audience: 'pixelmart-download' })), /Invalid access token/],
      [{ Cookie: 'better-auth.session_token=forged.value' }, /./],
    ];
    for (const [headers, message] of cases) {
      const res = await probe(headers);
      expect(res.status, JSON.stringify(headers).slice(0, 80)).toBe(401);
      expect(res.body).toMatchObject({ success: false, message: expect.stringMatching(message) });
    }
  });

  it('rejects a valid token for an account that no longer exists', async () => {
    const ghost = await register('Ghost User', 'auth.ghost@example.com');
    await User.deleteOne({ _id: ghost.user.id });
    const res = await request(app).get('/api/v1/orders').set(bearer(ghost.token));
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Account no longer exists');
  });
});

describe('Better Auth credentials verified by Express', () => {
  it('accepts the Better Auth session cookie and a Better Auth session token as Bearer', async () => {
    const viaCookie = await login('auth.buyer1@example.com');
    const me1 = await request(app).get('/api/v1/auth/me').set('Cookie', viaCookie.cookie);
    expect(me1.status).toBe(200);
    expect(me1.body.data.id).toBe(buyer1.user.id);

    const sessionToken = await betterAuthSessionToken('auth.buyer1@example.com');
    const me2 = await request(app).get('/api/v1/auth/me').set(bearer(sessionToken));
    expect(me2.status).toBe(200);
    expect(me2.body.data).toMatchObject({ id: buyer1.user.id, role: 'buyer' });
  });

  it('rejects an expired or signed-out Better Auth session token', async () => {
    const sessionToken = await betterAuthSessionToken('auth.buyer2@example.com');
    await getAuthDb().collection('sessions').updateOne({ token: sessionToken }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await request(app).get('/api/v1/auth/me').set(bearer(sessionToken));
    expect(expired.status).toBe(401);
    expect(expired.body.message).toBe('Session expired');

    const other = await betterAuthSessionToken('auth.buyer2@example.com');
    await getAuthDb().collection('sessions').deleteOne({ token: other });
    expect((await request(app).get('/api/v1/auth/me').set(bearer(other))).status).toBe(401);
  });
});

describe('Identity and role come only from verified credentials', () => {
  it('ignores roles claimed in headers, query, body or a self-made token', async () => {
    const tries = [
      request(app).get('/api/v1/admin/users').set(bearer(buyer1.token)).set('X-User-Role', 'admin').set('X-User-Id', admin.user.id),
      request(app).get('/api/v1/admin/users?role=admin&userId=' + admin.user.id).set(bearer(buyer1.token)),
      request(app).get('/api/v1/dashboard/admin').set(bearer(buyer1.token)).send({ role: 'admin', userId: admin.user.id }),
      // Correctly signed token that *claims* admin: role is still read from the database
      request(app).get('/api/v1/admin/users').set(bearer(signAccessToken({ sub: buyer1.user.id, role: 'admin' }))),
    ];
    for (const t of tries) expect((await t).status).toBe(403);

    // Acting "as someone else" through the body has no effect: the order belongs to the caller
    const res = await request(app)
      .post('/api/v1/orders')
      .set(bearer(buyer2.token))
      .send({ buyerId: buyer1.user.id, items: [{ productId: product.id, quantity: 1 }] });
    expect(res.status).toBe(201);
    expect(res.body.data.buyerId).toBe(buyer2.user.id);
  });

  it('prevents privilege escalation through registration and profile updates', async () => {
    const r = await register('Wants Admin', 'auth.escalate@example.com', { role: 'admin', status: 'active', roleChoice: 'seller' });
    expect(r.user.role).toBe('buyer');

    // Better Auth's own sign-up endpoint
    const direct = await request(app)
      .post('/api/auth/sign-up/email')
      .set('Origin', 'http://localhost:3000')
      .send({ name: 'Direct Admin', email: 'auth.direct@example.com', password: PASSWORD, role: 'admin', status: 'active' });
    expect([200, 400]).toContain(direct.status);
    const directUser = await User.findOne({ email: 'auth.direct@example.com' }).lean();
    if (directUser) expect(directUser.role).toBe('buyer');

    const patch = await request(app)
      .patch('/api/v1/auth/me')
      .set(bearer(r.token))
      .send({ name: 'Still A Buyer', role: 'admin', status: 'active', email: 'admin@pixelmart.dev', sellerProfile: { shopSlug: 'x' } });
    expect(patch.status).toBe(200);
    expect(patch.body.data).toMatchObject({ name: 'Still A Buyer', role: 'buyer', email: 'auth.escalate@example.com', sellerProfile: null });

    expect((await request(app).patch('/api/v1/auth/me').set(bearer(r.token)).send({ image: 'javascript:alert(1)' })).status).toBe(400);
    // Only admins change roles, and never their own
    expect((await request(app).patch(`/api/v1/admin/users/${r.user.id}`).set(bearer(r.token)).send({ role: 'admin' })).status).toBe(403);
    expect((await request(app).patch(`/api/v1/admin/users/${admin.user.id}`).set(bearer(admin.token)).send({ role: 'buyer' })).status).toBe(403);
    expect((await User.findById(r.user.id).lean()).role).toBe('buyer');
  });
});

describe('Wrong role (403)', () => {
  it('enforces verifyAdmin, verifySeller and verifyBuyer', async () => {
    const matrix = [
      // [method, path, caller, expected]
      ['get', '/api/v1/admin/users', () => buyer1, 403],
      ['get', '/api/v1/admin/users', () => seller1, 403],
      ['get', '/api/v1/admin/users', () => admin, 200],
      ['get', '/api/v1/dashboard/admin', () => seller1, 403],
      ['get', '/api/v1/seller/products', () => buyer1, 403],
      ['get', '/api/v1/seller/orders', () => buyer1, 403],
      ['get', '/api/v1/seller/reviews', () => buyer1, 403],
      ['post', '/api/v1/seller/uploads/presign', () => buyer1, 403],
      ['get', '/api/v1/dashboard/seller', () => buyer1, 403],
      ['get', '/api/v1/seller/products', () => seller1, 200],
      ['get', '/api/v1/seller-applications', () => seller1, 403],
      ['post', '/api/v1/seller-applications', () => seller1, 403], // verifyBuyer: sellers cannot apply
      ['post', '/api/v1/seller-applications', () => admin, 403],
      ['post', `/api/v1/reviews/${review?.id}/reply`, () => buyer2, 403],
    ];
    for (const [method, path, who, expected] of matrix) {
      const res = await request(app)[method](path).set(bearer(who().token)).send({});
      expect(res.status, `${method.toUpperCase()} ${path} as ${who().user.email}`).toBe(expected);
      if (expected === 403) expect(res.body.message).toMatch(/requires role/);
    }
  });
});

describe('Resource ownership (unauthorized owner → 403)', () => {
  it('buyers can only reach their own orders, payments, downloads and reviews', async () => {
    const asOther = (req) => req.set(bearer(buyer2.token));
    expect((await asOther(request(app).get(`/api/v1/orders/${order._id}`))).status).toBe(403);
    expect((await asOther(request(app).get(`/api/v1/payments/${payment._id}`))).status).toBe(403);
    expect([403, 404]).toContain((await asOther(request(app).post(`/api/v1/downloads/${order._id}/${order.items[0]._id}`))).status);
    expect((await asOther(request(app).patch(`/api/v1/reviews/${review.id}`)).send({ rating: 1 })).status).toBe(403);
    expect((await asOther(request(app).delete(`/api/v1/reviews/${review.id}`)).send({})).status).toBe(403);
    // The owner and admins pass; a missing resource is 404, not 403
    expect((await request(app).get(`/api/v1/orders/${order._id}`).set(bearer(buyer1.token))).status).toBe(200);
    expect((await request(app).get(`/api/v1/orders/${order._id}`).set(bearer(admin.token))).status).toBe(200);
    expect((await asOther(request(app).get('/api/v1/orders/000000000000000000000000'))).status).toBe(404);
    // Lists only ever contain the caller's own records
    const mine = await asOther(request(app).get('/api/v1/orders'));
    expect(mine.body.data.every((o) => o.buyerId === buyer2.user.id)).toBe(true);
  });

  it('sellers can only change their own products, sales and reviews', async () => {
    const asOther = (req) => req.set(bearer(seller2.token));
    expect((await asOther(request(app).get(`/api/v1/seller/products/${product.id}`))).status).toBe(403);
    expect((await asOther(request(app).patch(`/api/v1/seller/products/${product.id}`)).send({ price: 1 })).status).toBe(403);
    expect((await asOther(request(app).delete(`/api/v1/seller/products/${product.id}`))).status).toBe(403);
    expect((await asOther(request(app).post(`/api/v1/seller/products/${product.id}/submit`))).status).toBe(403);
    expect((await asOther(request(app).patch(`/api/v1/seller/orders/${order._id}/items/${order.items[0]._id}`)).send({ status: 'fulfilled' })).status).toBe(403);
    expect((await asOther(request(app).post(`/api/v1/reviews/${review.id}/reply`)).send({ text: 'Thanks for buying from my shop!' })).status).toBe(403);
    expect((await asOther(request(app).get(`/api/v1/seller/reviews?productId=${product.id}`))).status).toBe(404);
    const sales = await asOther(request(app).get('/api/v1/seller/orders'));
    expect(sales.body.data).toEqual([]);
    // Unchanged, and the owner can still act
    expect((await request(app).patch(`/api/v1/seller/orders/${order._id}/items/${order.items[0]._id}`).set(bearer(seller1.token)).send({ status: 'fulfilled' })).status).toBe(200);
  });
});

describe('Blocked accounts and role changes take effect immediately', () => {
  it('a suspended user is refused on every credential type and cannot start a new session', async () => {
    const victim = await register('Soon Blocked', 'auth.blocked@example.com');
    const viaCookie = await login('auth.blocked@example.com');
    const sessionToken = await betterAuthSessionToken('auth.blocked@example.com');

    await request(app).patch(`/api/v1/admin/users/${victim.user.id}`).set(bearer(admin.token)).send({ status: 'suspended' }).expect(200);

    const routes = [
      ['get', '/api/v1/auth/me'],
      ['get', '/api/v1/orders'],
      ['post', '/api/v1/orders'],
      ['get', '/api/v1/dashboard/buyer'],
      ['get', '/api/v1/downloads'],
      ['patch', '/api/v1/auth/me'],
      ['post', '/api/v1/auth/refresh'],
      ['get', '/api/v1/recommendations/for-you'],
    ];
    for (const creds of [bearer(victim.token), bearer(sessionToken), { Cookie: viaCookie.cookie }]) {
      for (const [method, path] of routes) {
        const res = await request(app)[method](path).set(creds).send({ name: 'x' });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(res.body.message).toBe('Account suspended');
      }
    }

    // New sign-ins: ours and Better Auth's own endpoint; a wrong password stays 401
    expect((await request(app).post('/api/v1/auth/login').send({ email: 'auth.blocked@example.com', password: PASSWORD })).status).toBe(403);
    const sessionsBefore = await getAuthDb().collection('sessions').countDocuments({});
    const direct = await request(app).post('/api/auth/sign-in/email').set('Origin', 'http://localhost:3000').send({ email: 'auth.blocked@example.com', password: PASSWORD });
    expect(direct.status).toBe(403);
    expect(direct.headers['set-cookie'] ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/session_token=[^;]+/)]));
    expect(await getAuthDb().collection('sessions').countDocuments({})).toBe(sessionsBefore);
    expect((await request(app).post('/api/v1/auth/login').send({ email: 'auth.blocked@example.com', password: 'WrongPassw0rd!' })).status).toBe(401);

    // Unblocked: the same old token works again
    await request(app).patch(`/api/v1/admin/users/${victim.user.id}`).set(bearer(admin.token)).send({ status: 'active' }).expect(200);
    expect((await request(app).get('/api/v1/orders').set(bearer(victim.token))).status).toBe(200);
  });

  it('promotion and demotion apply on the next request without a new token', async () => {
    const p = await register('Role Changer', 'auth.rolechange@example.com');
    expect((await request(app).get('/api/v1/seller/products').set(bearer(p.token))).status).toBe(403);
    await request(app).patch(`/api/v1/admin/users/${p.user.id}`).set(bearer(admin.token)).send({ role: 'seller' }).expect(200);
    expect((await request(app).get('/api/v1/seller/products').set(bearer(p.token))).status).toBe(200);
    await request(app).patch(`/api/v1/admin/users/${p.user.id}`).set(bearer(admin.token)).send({ role: 'buyer' }).expect(200);
    expect((await request(app).get('/api/v1/seller/products').set(bearer(p.token))).status).toBe(403);
    // A refreshed token carries the current role
    const refreshed = await request(app).post('/api/v1/auth/refresh').set(bearer(p.token));
    expect(jwt.decode(refreshed.body.data.accessToken).role).toBe('buyer');
  });
});
