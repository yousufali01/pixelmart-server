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
import { signAccessToken, verifyAccessToken } from '../src/auth/jwt.js';
import { User } from '../src/models/User.js';

/**
 * End-to-end auth/RBAC suite against a real MongoDB (replica set — exercises
 * the approval transaction path) with Better Auth fully mounted:
 *   - native Better Auth endpoints (/api/auth/*)
 *   - wrapper endpoints (/api/v1/auth/*) + JWT Bearer verification
 *   - session-cookie verification
 *   - role escalation prevention, ownership, RBAC matrix
 *   - seller application lifecycle incl. admin approve/reject
 *   - demo seed credentials (better-auth hashPassword round-trip)
 */

let replSet;
let app;
let seq = 0;

// Seeded demo accounts (src/seeds/seed.js)
let seededBuyer;
let seededSeller;
let seededAdmin;

// Fresh accounts
let applicantA;
let applicantB;
let applicantC;
let roleTarget;
let applicationA;

const uniqueEmail = (prefix) => `${prefix}-${Date.now().toString(36)}-${(seq += 1)}@test.local`;
const cookiesOf = (res) => (res.headers['set-cookie'] || []).map((cookie) => cookie.split(';')[0]).join('; ');

async function registerUser(overrides = {}) {
  const email = overrides.email ?? uniqueEmail('user');
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Test User', password: 'Secret123!', email, ...overrides });
  return { res, email, token: res.body?.data?.accessToken, cookie: cookiesOf(res) };
}

async function loginAs(email, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status, `login failed for ${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return { token: res.body.data.accessToken, cookie: cookiesOf(res), user: res.body.data.user };
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Better Auth native endpoints (/api/auth)', () => {
  let nativeEmail;
  let nativeCookie;

  it('GET /api/auth/ok confirms the handler is mounted', async () => {
    const res = await request(app).get('/api/auth/ok');
    expect(res.status).toBe(200);
  });

  it('POST /api/auth/sign-up/email creates a buyer with the default role', async () => {
    nativeEmail = uniqueEmail('native');
    const res = await request(app)
      .post('/api/auth/sign-up/email')
      .send({ name: 'Native User', email: nativeEmail, password: 'Secret123!' });
    expect(res.status).toBeLessThan(300);
    expect(res.headers['set-cookie']).toBeDefined();

    const user = await User.findOne({ email: nativeEmail }).lean();
    expect(user).toBeTruthy();
    expect(user.role).toBe('buyer'); // additionalFields defaultValue — not client-settable
  });

  it('ignores a role injected into the native sign-up body (escalation guard)', async () => {
    const email = uniqueEmail('native-escalate');
    const res = await request(app)
      .post('/api/auth/sign-up/email')
      .send({ name: 'Sneaky User', email, password: 'Secret123!', role: 'admin', status: 'suspended' });
    expect(res.status).toBeLessThan(300);

    const user = await User.findOne({ email }).lean();
    expect(user.role).toBe('buyer');
    expect(user.status).toBe('active');
  });

  it('POST /api/auth/sign-in/email returns a session for valid credentials', async () => {
    const res = await request(app)
      .post('/api/auth/sign-in/email')
      .send({ email: nativeEmail, password: 'Secret123!' });
    expect(res.status).toBe(200);
    expect(res.body.user?.email).toBe(nativeEmail);
    nativeCookie = cookiesOf(res);
    expect(nativeCookie).toContain('=');
  });

  it('GET /api/auth/get-session resolves the session user from the cookie', async () => {
    const res = await request(app).get('/api/auth/get-session').set('Cookie', nativeCookie);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(nativeEmail);
  });

  it('POST /api/auth/sign-out invalidates the session', async () => {
    const out = await request(app)
      .post('/api/auth/sign-out')
      .set('Cookie', nativeCookie)
      .set('Origin', 'http://localhost:5173');
    expect(out.status).toBeLessThan(300);

    const session = await request(app).get('/api/auth/get-session').set('Cookie', nativeCookie);
    expect(JSON.stringify(session.body)).not.toContain(nativeEmail);

    const me = await request(app).get('/api/v1/auth/me').set('Cookie', nativeCookie);
    expect(me.status).toBe(401);
  });
});

describe('POST /api/v1/auth/register', () => {
  it('returns 201 with an access token, session cookie and roleChoice default', async () => {
    const { res, token } = await registerUser({ email: uniqueEmail('buyer') });
    expect(res.status).toBe(201);
    expect(token).toBeTruthy();
    expect(res.body.data.user.role).toBe('buyer');
    expect(res.body.data.roleChoice).toBe('buyer');
    expect(res.headers['set-cookie']).toBeDefined(); // session cookie forwarded from Better Auth
  });

  it('never grants admin from the payload (roleChoice seller + injected role)', async () => {
    const email = uniqueEmail('seller-choice');
    const { res } = await registerUser({ email, roleChoice: 'seller', role: 'admin', status: 'admin' });
    expect(res.status).toBe(201);
    expect(res.body.data.roleChoice).toBe('seller'); // client routing hint only
    expect(res.body.data.user.role).toBe('buyer');
    expect(res.body.data.user.sellerProfile).toBeNull();

    const user = await User.findOne({ email }).lean();
    expect(user.role).toBe('buyer');
    expect(user.status).toBe('active');
    expect(user.sellerProfile ?? null).toBeNull();
  });

  it('rejects a duplicate email with 409', async () => {
    const email = uniqueEmail('dup');
    expect((await registerUser({ email })).res.status).toBe(201);
    const second = await registerUser({ email });
    expect(second.res.status).toBe(409);
    expect(second.res.body.success).toBe(false);
  });

  it('rejects a weak password and an invalid email with 400', async () => {
    const weak = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Weak', email: uniqueEmail('weak'), password: 'short' });
    expect(weak.status).toBe(400);

    const badEmail = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'No Mail', email: 'not-an-email', password: 'Secret123!' });
    expect(badEmail.status).toBe(400);
  });
});

describe('POST /api/v1/auth/login', () => {
  it('returns an access token and profile for valid credentials', async () => {
    const email = uniqueEmail('login');
    await registerUser({ email });
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: 'Secret123!' });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.user.email).toBe(email);
    expect(res.headers['set-cookie']).toBeDefined();
  });

  it('POST /api/v1/auth/logout invalidates the session cookie', async () => {
    const email = uniqueEmail('logout');
    const createdUser = await registerUser({ email });
    expect(createdUser.res.status).toBe(201);

    const out = await request(app).post('/api/v1/auth/logout').set('Cookie', createdUser.cookie);
    expect(out.status).toBe(200);
    expect(out.body.data.signedOut).toBe(true);

    const me = await request(app).get('/api/v1/auth/me').set('Cookie', createdUser.cookie);
    expect(me.status).toBe(401);
  });

  it('rejects a wrong password with 401', async () => {
    const email = uniqueEmail('login-wrong');
    await registerUser({ email });
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: 'WrongPass1!' });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('rejects an unknown email with 401', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: uniqueEmail('ghost'), password: 'Secret123!' });
    expect(res.status).toBe(401);
  });
});

describe('GET & PATCH /api/v1/auth/me', () => {
  let member;

  beforeAll(async () => {
    member = await registerUser({ email: uniqueEmail('me') });
    expect(member.res.status).toBe(201);
  });

  it('401 without credentials', async () => {
    const res = await request(app).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
  });

  it('200 via Bearer JWT', async () => {
    const res = await request(app).get('/api/v1/auth/me').set(bearer(member.token));
    expect(res.status).toBe(200);
    expect(res.body.data.email).toBe(member.email);
    expect(res.body.data.role).toBe('buyer');
  });

  it('200 via Better Auth session cookie only (session verification)', async () => {
    const res = await request(app).get('/api/v1/auth/me').set('Cookie', member.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.email).toBe(member.email);
  });

  it('401 for an expired or tampered token, or non-ObjectId subject', async () => {
    const expired = signAccessToken({ sub: 'someone' }, { expiresIn: '-5s' });
    const expiredRes = await request(app).get('/api/v1/auth/me').set(bearer(expired));
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.message).toBe('Access token expired');

    const badSub = signAccessToken({ sub: 'not-an-object-id', role: 'buyer' });
    const badSubRes = await request(app).get('/api/v1/auth/me').set(bearer(badSub));
    expect(badSubRes.status).toBe(401);

    const tamperedRes = await request(app)
      .get('/api/v1/auth/me')
      .set(bearer(`${member.token.slice(0, -3)}xxx`));
    expect(tamperedRes.status).toBe(401);
  });

  it('updates name/image but strips role/status/sellerProfile injections', async () => {
    const res = await request(app)
      .patch('/api/v1/auth/me')
      .set(bearer(member.token))
      .send({
        name: 'Renamed User',
        role: 'admin',
        status: 'suspended',
        sellerProfile: { shopSlug: 'hijacked' },
        email: 'attacker@evil.example',
      });
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe('Renamed User');
    expect(res.body.data.role).toBe('buyer');
    expect(res.body.data.status).toBe('active');
    expect(res.body.data.email).toBe(member.email); // unchanged
    expect(res.body.data.sellerProfile).toBeNull();

    const db = await User.findOne({ email: member.email }).lean();
    expect(db.role).toBe('buyer');
    expect(db.name).toBe('Renamed User');
  });

  it('400 when the body contains no updatable fields', async () => {
    const res = await request(app).patch('/api/v1/auth/me').set(bearer(member.token)).send({ role: 'admin' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/v1/auth/refresh', () => {
  let member;

  beforeAll(async () => {
    member = await registerUser({ email: uniqueEmail('refresh') });
  });

  it('issues a fresh token from a valid Bearer token', async () => {
    const res = await request(app).post('/api/v1/auth/refresh').set(bearer(member.token));
    expect(res.status).toBe(200);
    expect(verifyAccessToken(res.body.data.accessToken).sub).toBe(res.body.data.user.id);
  });

  it('issues a token from the session cookie alone', async () => {
    const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', member.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
  });

  it('401 with no credentials and for an expired token', async () => {
    expect((await request(app).post('/api/v1/auth/refresh')).status).toBe(401);
    const expired = signAccessToken({ sub: 'someone' }, { expiresIn: '-5s' });
    expect((await request(app).post('/api/v1/auth/refresh').set(bearer(expired))).status).toBe(401);
  });
});

describe('RBAC matrix & admin user management', () => {
  beforeAll(async () => {
    seededBuyer = await loginAs('buyer@pixelmart.dev');
    seededSeller = await loginAs('seller@pixelmart.dev');
    seededAdmin = await loginAs('admin@pixelmart.dev');
    roleTarget = await registerUser({ email: uniqueEmail('roletarget') });
    expect(roleTarget.res.status).toBe(201);
  });

  it('GET /api/v1/seller-applications enforces auth then the admin role', async () => {
    const anon = await request(app).get('/api/v1/seller-applications');
    expect(anon.status).toBe(401);

    const buyer = await request(app).get('/api/v1/seller-applications').set(bearer(seededBuyer.token));
    expect(buyer.status).toBe(403);

    const seller = await request(app).get('/api/v1/seller-applications').set(bearer(seededSeller.token));
    expect(seller.status).toBe(403);

    const admin = await request(app).get('/api/v1/seller-applications').set(bearer(seededAdmin.token));
    expect(admin.status).toBe(200);
    expect(Array.isArray(admin.body.data)).toBe(true);
    expect(admin.body.meta).toMatchObject({ page: 1, limit: expect.any(Number) });
  });

  it('PATCH /api/v1/admin/users/:id — buyer forbidden, admin allowed', async () => {
    const targetId = roleTarget.res.body.data.user.id;

    const buyer = await request(app)
      .patch(`/api/v1/admin/users/${targetId}`)
      .set(bearer(seededBuyer.token))
      .send({ role: 'seller' });
    expect(buyer.status).toBe(403);

    const anon = await request(app).patch(`/api/v1/admin/users/${targetId}`).send({ role: 'seller' });
    expect(anon.status).toBe(401);

    const admin = await request(app)
      .patch(`/api/v1/admin/users/${targetId}`)
      .set(bearer(seededAdmin.token))
      .send({ role: 'seller' });
    expect(admin.status).toBe(200);
    expect(admin.body.data.role).toBe('seller');

    const db = await User.findById(targetId).lean();
    expect(db.role).toBe('seller');
  });

  it('admin cannot change their own role or status', async () => {
    const adminId = seededAdmin.user.id;
    const res = await request(app)
      .patch(`/api/v1/admin/users/${adminId}`)
      .set(bearer(seededAdmin.token))
      .send({ role: 'buyer' });
    expect(res.status).toBe(403);

    const db = await User.findById(adminId).lean();
    expect(db.role).toBe('admin');
  });

  it('a suspended account is blocked with 403 on session, JWT /me, and login', async () => {
    const targetId = roleTarget.res.body.data.user.id;
    const targetEmail = roleTarget.email;
    const suspend = await request(app)
      .patch(`/api/v1/admin/users/${targetId}`)
      .set(bearer(seededAdmin.token))
      .send({ status: 'suspended' });
    expect(suspend.status).toBe(200);

    const blockedSession = await request(app).get('/api/v1/auth/me').set('Cookie', roleTarget.cookie);
    expect(blockedSession.status).toBe(403);
    expect(blockedSession.body.message).toBe('Account suspended');

    const blockedJwt = await request(app).get('/api/v1/auth/me').set(bearer(roleTarget.token));
    expect(blockedJwt.status).toBe(403);

    const blockedLogin = await request(app).post('/api/v1/auth/login').send({ email: targetEmail, password: 'Secret123!' });
    expect(blockedLogin.status).toBe(403);
    expect(blockedLogin.body.message).toBe('Account suspended');

    const wrongPassLogin = await request(app).post('/api/v1/auth/login').send({ email: targetEmail, password: 'WrongPassword1!' });
    expect(wrongPassLogin.status).toBe(401);

    const reactivate = await request(app)
      .patch(`/api/v1/admin/users/${targetId}`)
      .set(bearer(seededAdmin.token))
      .send({ status: 'active' });
    expect(reactivate.status).toBe(200);
  });

  it('GET /api/v1/admin/users & :id enforce admin RBAC and support search/filter/404', async () => {
    expect((await request(app).get('/api/v1/admin/users')).status).toBe(401);
    expect((await request(app).get('/api/v1/admin/users').set(bearer(seededBuyer.token))).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/users').set(bearer(seededSeller.token))).status).toBe(403);

    const filtered = await request(app)
      .get('/api/v1/admin/users?role=seller&q=pixelforge&page=1&limit=10')
      .set(bearer(seededAdmin.token));
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.length).toBeGreaterThanOrEqual(1);
    expect(filtered.body.data.every((u) => u.role === 'seller')).toBe(true);
    expect(filtered.body.meta).toMatchObject({ page: 1, limit: 10 });

    const targetId = roleTarget.res.body.data.user.id;
    expect((await request(app).get(`/api/v1/admin/users/${targetId}`).set(bearer(seededBuyer.token))).status).toBe(403);

    const detail = await request(app).get(`/api/v1/admin/users/${targetId}`).set(bearer(seededAdmin.token));
    expect(detail.status).toBe(200);
    expect(detail.body.data.id).toBe(targetId);

    expect((await request(app).get('/api/v1/admin/users/not-an-id').set(bearer(seededAdmin.token))).status).toBe(404);
    expect(
      (
        await request(app)
          .patch('/api/v1/admin/users/not-an-id')
          .set(bearer(seededAdmin.token))
          .send({ status: 'active' })
      ).status,
    ).toBe(404);
  });

  it('validates the admin payload', async () => {
    const targetId = roleTarget.res.body.data.user.id;
    const res = await request(app)
      .patch(`/api/v1/admin/users/${targetId}`)
      .set(bearer(seededAdmin.token))
      .send({});
    expect(res.status).toBe(400);
  });
});

describe('seller application lifecycle & ownership', () => {
  beforeAll(async () => {
    applicantA = await registerUser({ email: uniqueEmail('applicant-a') });
    applicantB = await registerUser({ email: uniqueEmail('applicant-b') });
    applicantC = await registerUser({ email: uniqueEmail('applicant-c') });
    expect(applicantA.res.status).toBe(201);
    expect(applicantB.res.status).toBe(201);
    expect(applicantC.res.status).toBe(201);
  });

  it('GET /me returns null before applying (client shows the form)', async () => {
    const res = await request(app).get('/api/v1/seller-applications/me').set(bearer(applicantA.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
  });

  it('buyer submits the form → 201 pending with a generated shopSlug', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantA.token))
      .send({
        shopName: 'Aurora Assets',
        bio: 'A studio crafting premium design assets and illustration packs.',
        category: 'Illustrations',
        portfolioUrls: ['https://aurora.example'],
      });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
    expect(res.body.data.shopSlug).toBe('aurora-assets');
    applicationA = res.body.data;
  });

  it('blocks a second pending application from the same buyer (409)', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantA.token))
      .send({ shopName: 'Aurora Two', bio: 'Trying a second application while one is open.', category: 'Illustrations' });
    expect(res.status).toBe(409);
  });

  it('blocks an existing seller from applying (403, verifyBuyer)', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(seededSeller.token))
      .send({ shopName: 'Seller Again', bio: 'An already approved seller trying to re-apply here.', category: 'Web Themes' });
    expect(res.status).toBe(403); // wrong role: only buyers may apply
  });

  it('validates required form fields (400)', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantB.token))
      .send({ shopName: 'B', bio: 'short', category: '' });
    expect(res.status).toBe(400);
    expect(Array.isArray(res.body.errors)).toBe(true);
  });

  it('a second buyer submits their own application', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantB.token))
      .send({
        shopName: 'Bravo Hub',
        bio: 'Code templates and starter kits for fast product launches.',
        category: 'Code Templates',
      });
    expect(res.status).toBe(201);
    expect(res.body.data.shopSlug).toBe('bravo-hub');
  });

  it('ownership: owner 200 · other buyer 403 · admin 200 · missing/invalid 404', async () => {
    const url = `/api/v1/seller-applications/${applicationA._id}`;

    expect((await request(app).get(url).set(bearer(applicantA.token))).status).toBe(200);

    const other = await request(app).get(url).set(bearer(applicantB.token));
    expect(other.status).toBe(403);
    expect(other.body.message).toContain('own');

    expect((await request(app).get(url).set(bearer(seededAdmin.token))).status).toBe(200);
    expect((await request(app).get(url)).status).toBe(401);

    const missing = await request(app)
      .get(`/api/v1/seller-applications/${new mongoose.Types.ObjectId()}`)
      .set(bearer(seededAdmin.token));
    expect(missing.status).toBe(404);

    const invalid = await request(app)
      .get('/api/v1/seller-applications/not-an-id')
      .set(bearer(seededAdmin.token));
    expect(invalid.status).toBe(404);
  });

  it('only admins can approve (403 for buyers/sellers)', async () => {
    const buyer = await request(app)
      .post(`/api/v1/seller-applications/${applicationA._id}/approve`)
      .set(bearer(applicantB.token))
      .send({});
    expect(buyer.status).toBe(403);

    const seller = await request(app)
      .post(`/api/v1/seller-applications/${applicationA._id}/approve`)
      .set(bearer(seededSeller.token))
      .send({});
    expect(seller.status).toBe(403);
  });

  it('admin approval promotes the buyer to seller with a sellerProfile (transaction)', async () => {
    const res = await request(app)
      .post(`/api/v1/seller-applications/${applicationA._id}/approve`)
      .set(bearer(seededAdmin.token))
      .send({ note: 'Verified portfolio' });
    expect(res.status).toBe(200);
    expect(res.body.data.application.status).toBe('approved');
    expect(res.body.data.application.reviewedBy).toBe(seededAdmin.user.id);
    expect(res.body.data.user.role).toBe('seller');
    expect(res.body.data.user.sellerProfile.shopSlug).toBe('aurora-assets');
    expect(res.body.data.user.sellerProfile.payoutEmail).toBe(applicantA.email);

    const db = await User.findById(applicantA.res.body.data.user.id).lean();
    expect(db.role).toBe('seller');
    expect(db.sellerProfile.shopName).toBe('Aurora Assets');
  });

  it('rejects re-approval of an already processed application (409)', async () => {
    const res = await request(app)
      .post(`/api/v1/seller-applications/${applicationA._id}/approve`)
      .set(bearer(seededAdmin.token))
      .send({});
    expect(res.status).toBe(409);
  });

  it('the promoted seller can no longer apply (403, verifyBuyer)', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantA.token))
      .send({ shopName: 'Aurora Again', bio: 'Trying to apply again after already being approved.', category: 'Illustrations' });
    expect(res.status).toBe(403); // wrong role: only buyers may apply
  });

  it('admin rejection stores the note and keeps the buyer a buyer', async () => {
    const bApp = await request(app).get('/api/v1/seller-applications/me').set(bearer(applicantB.token));
    const id = bApp.body.data._id;

    const res = await request(app)
      .post(`/api/v1/seller-applications/${id}/reject`)
      .set(bearer(seededAdmin.token))
      .send({ note: 'Portfolio links are unreachable' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('rejected');
    expect(res.body.data.adminNote).toBe('Portfolio links are unreachable');

    const user = await User.findById(applicantB.res.body.data.user.id).lean();
    expect(user.role).toBe('buyer');
    expect(user.sellerProfile ?? null).toBeNull();
  });

  it('rejection requires a note (400) and rejected applicants may re-apply (201)', async () => {
    const bApp = await request(app).get('/api/v1/seller-applications/me').set(bearer(applicantB.token));
    const rejectedId = bApp.body.data._id; // most recent = the rejected one

    const noNote = await request(app)
      .post(`/api/v1/seller-applications/${rejectedId}/reject`)
      .set(bearer(seededAdmin.token))
      .send({});
    expect(noNote.status).toBe(400); // already rejected anyway — note validation fires first

    const reapplied = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantB.token))
      .send({
        shopName: 'Bravo Hub',
        bio: 'Fixed the portfolio links and improved the store description.',
        category: 'Code Templates',
      });
    expect(reapplied.status).toBe(201);
    expect(reapplied.body.data.status).toBe('pending');
    expect(reapplied.body.data.shopSlug).toBe('bravo-hub'); // rejected record no longer blocks the slug
  });

  it('shopSlug stays unique among pending+approved and existing sellers (409 on collision)', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantC.token))
      .send({
        shopName: 'Aurora Assets', // same name as the APPROVED shop
        bio: 'A copycat application trying to reuse an approved shop name.',
        category: 'Illustrations',
      });
    expect(res.status).toBe(409);

    const seededCollision = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantC.token))
      .send({
        storeName: 'PixelForge', // collides with seeded seller's sellerProfile.shopSlug
        bio: 'A copycat application trying to reuse a seeded seller slug.',
        category: 'UI Kits & Figma',
      });
    expect(seededCollision.status).toBe(409);
  });

  it('accepts client storeName alias on POST /api/v1/seller-applications', async () => {
    const res = await request(app)
      .post('/api/v1/seller-applications')
      .set(bearer(applicantC.token))
      .send({
        storeName: 'Cobalt Vector',
        bio: 'Minimalist vector icons and UI illustrations for web apps.',
        category: 'Illustrations',
      });
    expect(res.status).toBe(201);
    expect(res.body.data.shopName).toBe('Cobalt Vector');
    expect(res.body.data.shopSlug).toBe('cobalt-vector');
  });

  it('admin queue filters by status with pagination meta', async () => {
    const res = await request(app)
      .get('/api/v1/seller-applications?status=pending&page=1&limit=10')
      .set(bearer(seededAdmin.token));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.every((item) => item.status === 'pending')).toBe(true);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 10 });
    expect(res.body.meta.total).toBeGreaterThanOrEqual(res.body.data.length);
  });
});

describe('demo seed credentials', () => {
  it('re-seeding is idempotent and never resets an existing password', async () => {
    const again = await seed();
    expect(again.credentials).toBe(0); // accounts already exist → skipped
    expect(again.users).toBe(0);
  });

  it('seeded accounts can log in through Better Auth (hashPassword round-trip)', async () => {
    const admin = await loginAs('admin@pixelmart.dev');
    expect(admin.user.role).toBe('admin');

    const buyer = await loginAs('buyer@pixelmart.dev');
    expect(buyer.user.role).toBe('buyer');
  });

  it('rejects a wrong demo password with 401', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@pixelmart.dev', password: 'wrong-password' });
    expect(res.status).toBe(401);
  });
});
