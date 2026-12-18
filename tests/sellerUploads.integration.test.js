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

/**
 * Seller product upload flow against a simulated R2 account:
 * presign → PUT → confirm (digital file + thumbnail + preview) → create product.
 * Only the bucket hosts are faked (in-memory objects); SigV4 signing is real.
 */

const R2_HOST = 'acct-test.r2.cloudflarestorage.com';
const MEDIA_PUBLIC_URL = 'https://media.pixelmart.test';
const STORAGE_ENV = {
  STORAGE_PROVIDER: 's3',
  S3_ENDPOINT: `https://${R2_HOST}`,
  S3_REGION: 'auto',
  S3_BUCKET: 'pm-private',
  S3_ACCESS_KEY_ID: 'test-access-key-id',
  S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
  S3_FORCE_PATH_STYLE: true,
  S3_MEDIA_BUCKET: 'pm-media',
  S3_MEDIA_PUBLIC_URL: MEDIA_PUBLIC_URL,
};

const objects = new Map(); // `${bucket}/${key}` → { size, type }
const deleted = [];
let realFetch;
const savedEnv = {};

let replSet;
let app;
let buyer;
let seller1;
let seller2;
let admin;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function loginAs(email) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

function fakeR2Fetch(input, init = {}) {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname !== R2_HOST) return realFetch(input, init);
  const [, bucket, ...keyParts] = url.pathname.split('/');
  const id = `${bucket}/${keyParts.map(decodeURIComponent).join('/')}`;
  const obj = objects.get(id);
  if (req.method === 'DELETE') {
    objects.delete(id);
    deleted.push(id);
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  if (req.method === 'HEAD') {
    if (!obj) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(
      new Response(null, { status: 200, headers: { 'content-length': String(obj.size), 'content-type': obj.type } }),
    );
  }
  return Promise.resolve(new Response(null, { status: 400 }));
}

/** Simulate the browser's PUT to a presigned URL (only checks the signature params exist). */
function putToPresignedUrl(presign, size, contentType = presign.headers['Content-Type']) {
  const url = new URL(presign.uploadUrl);
  expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
  const [, bucket, ...keyParts] = url.pathname.split('/');
  objects.set(`${bucket}/${keyParts.map(decodeURIComponent).join('/')}`, { size, type: contentType });
}

async function presign(user, body) {
  return request(app).post('/api/v1/seller/uploads/presign').set(bearer(user.token)).send(body);
}

async function confirm(user, storageKey) {
  return request(app).post('/api/v1/seller/uploads/confirm').set(bearer(user.token)).send({ storageKey });
}

/** Full presign → PUT → confirm for one asset; returns the confirmed payload. */
async function uploadAsset(user, body, size = 2048) {
  const signed = await presign(user, body);
  expect(signed.status).toBe(200);
  putToPresignedUrl(signed.body.data, size);
  const confirmed = await confirm(user, signed.body.data.storageKey);
  expect(confirmed.status).toBe(200);
  return confirmed.body.data;
}

function productPayload(overrides = {}) {
  return {
    title: 'Nebula Icon System',
    description: 'Three hundred hand-tuned vector icons with Figma components and SVG exports.',
    category: '3d-icons',
    tags: ['icons', 'figma'],
    price: 24,
    ...overrides,
  };
}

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

  for (const [key, value] of Object.entries(STORAGE_ENV)) {
    savedEnv[key] = env[key];
    env[key] = value;
  }
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeR2Fetch;
}, 180_000);

afterAll(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  Object.assign(env, savedEnv);
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Upload authorization', () => {
  it('requires an authenticated seller (401 anonymous, 403 buyer)', async () => {
    const body = { fileName: 'kit.zip', mimeType: 'application/zip', sizeBytes: 100 };
    expect((await request(app).post('/api/v1/seller/uploads/presign').send(body)).status).toBe(401);
    expect((await presign(buyer, body)).status).toBe(403);
    expect((await request(app).post('/api/v1/seller/uploads/confirm').send({ storageKey: 'x' })).status).toBe(401);
    expect((await confirm(buyer, `private/sellers/${buyer.user.id}/kit.zip`)).status).toBe(403);
  });

  it("puts every upload in the caller's namespace and refuses to confirm another seller's keys", async () => {
    const file = await presign(seller1, { fileName: 'kit.zip', mimeType: 'application/zip', sizeBytes: 100 });
    expect(file.body.data.storageKey.startsWith(`private/sellers/${seller1.user.id}/`)).toBe(true);
    expect(file.body.data.purpose).toBe('file');

    const thumb = await presign(seller1, { purpose: 'thumbnail', fileName: 'cover.png', mimeType: 'image/png', sizeBytes: 100 });
    expect(thumb.status).toBe(200);
    expect(thumb.body.data.storageKey.startsWith(`media/sellers/${seller1.user.id}/`)).toBe(true);
    expect(thumb.body.data.publicUrl.startsWith(`${MEDIA_PUBLIC_URL}/media/sellers/`)).toBe(true);
    expect(new URL(thumb.body.data.uploadUrl).pathname.startsWith('/pm-media/')).toBe(true);
    expect(new URL(file.body.data.uploadUrl).pathname.startsWith('/pm-private/')).toBe(true);

    putToPresignedUrl(file.body.data, 100);
    putToPresignedUrl(thumb.body.data, 100);
    expect((await confirm(seller2, file.body.data.storageKey)).status).toBe(403);
    expect((await confirm(seller2, thumb.body.data.storageKey)).status).toBe(403);
  });
});

describe('Upload validation', () => {
  it('rejects disallowed types, mismatched MIME and oversized files at presign time', async () => {
    expect((await presign(seller1, { fileName: 'setup.exe', sizeBytes: 100 })).status).toBe(400);
    expect((await presign(seller1, { fileName: 'kit.zip', mimeType: 'text/html', sizeBytes: 100 })).status).toBe(400);
    expect(
      (await presign(seller1, { fileName: 'kit.zip', sizeBytes: env.STORAGE_MAX_UPLOAD_MB * 1024 * 1024 + 1 })).status,
    ).toBe(413);

    // Images: real image MIME required; SVG / octet-stream refused; own (smaller) size limit
    expect((await presign(seller1, { purpose: 'thumbnail', fileName: 'logo.svg', mimeType: 'image/svg+xml', sizeBytes: 10 })).status).toBe(400);
    expect((await presign(seller1, { purpose: 'preview', fileName: 'shot.png', sizeBytes: 10 })).status).toBe(400);
    expect((await presign(seller1, { purpose: 'preview', fileName: 'shot.png', mimeType: 'image/jpeg', sizeBytes: 10 })).status).toBe(400);
    expect(
      (
        await presign(seller1, {
          purpose: 'thumbnail',
          fileName: 'huge.png',
          mimeType: 'image/png',
          sizeBytes: env.STORAGE_MAX_IMAGE_MB * 1024 * 1024 + 1,
        })
      ).status,
    ).toBe(413);
    expect((await presign(seller1, { purpose: 'banner', fileName: 'a.png', mimeType: 'image/png', sizeBytes: 10 })).status).toBe(400);
  });

  it('re-checks the stored object on confirm and deletes oversized or missing uploads', async () => {
    const signed = await presign(seller1, { purpose: 'thumbnail', fileName: 'cover.png', mimeType: 'image/png', sizeBytes: 100 });
    expect((await confirm(seller1, signed.body.data.storageKey)).status).toBe(404); // never PUT

    putToPresignedUrl(signed.body.data, env.STORAGE_MAX_IMAGE_MB * 1024 * 1024 + 1); // lied about size
    const res = await confirm(seller1, signed.body.data.storageKey);
    expect(res.status).toBe(413);
    expect(deleted).toContain(`pm-media/${signed.body.data.storageKey}`);

    const wrongType = await presign(seller1, { fileName: 'kit.zip', mimeType: 'application/zip', sizeBytes: 100 });
    putToPresignedUrl(wrongType.body.data, 100, 'text/html');
    expect((await confirm(seller1, wrongType.body.data.storageKey)).status).toBe(400);
    expect(deleted).toContain(`pm-private/${wrongType.body.data.storageKey}`);
  });
});

describe('Product submission & persistence', () => {
  let file;
  let thumbnail;
  let preview;
  let productId;

  beforeAll(async () => {
    file = await uploadAsset(seller1, { fileName: 'nebula-icons.zip', mimeType: 'application/zip', sizeBytes: 5000 }, 5000);
    thumbnail = await uploadAsset(seller1, { purpose: 'thumbnail', fileName: 'cover.webp', mimeType: 'image/webp', sizeBytes: 800 }, 800);
    preview = await uploadAsset(seller1, { purpose: 'preview', fileName: 'preview-1.jpg', mimeType: 'image/jpeg', sizeBytes: 900 }, 900);
  });

  it('confirm returns verified metadata (real size/type) and public URLs for images only', () => {
    expect(file).toMatchObject({ fileName: 'nebula-icons.zip', sizeBytes: 5000, mimeType: 'application/zip' });
    expect(file).not.toHaveProperty('url');
    expect(thumbnail).toMatchObject({ kind: 'image', sizeBytes: 800, mimeType: 'image/webp' });
    expect(thumbnail.url).toBe(`${MEDIA_PUBLIC_URL}/${thumbnail.storageKey}`);
  });

  it('validates required fields, digital files, prices and image URLs', async () => {
    const send = (body, user = seller1) =>
      request(app).post('/api/v1/seller/products').set(bearer(user.token)).send(body);

    expect((await send(productPayload({ files: [file] }), buyer)).status).toBe(403);
    expect((await request(app).post('/api/v1/seller/products').send(productPayload({ files: [file] }))).status).toBe(401);

    const noFiles = await send(productPayload());
    expect(noFiles.status).toBe(400);
    expect(noFiles.body.errors.some((e) => e.path === 'files')).toBe(true);
    expect((await send(productPayload({ files: [] }))).status).toBe(400);

    for (const missing of ['title', 'description', 'category', 'price']) {
      const body = productPayload({ files: [file] });
      delete body[missing];
      const res = await send(body);
      expect(res.status, missing).toBe(400);
    }
    expect((await send(productPayload({ files: [file], price: 0.25 }))).status).toBe(400);
    expect((await send(productPayload({ files: [file], category: 'no-such-category' }))).status).toBe(400);
    expect((await send(productPayload({ files: [file], thumbnailUrl: 'javascript:alert(1)' }))).status).toBe(400);
    expect((await send(productPayload({ files: [file], galleryUrls: ['data:image/png;base64,AAAA'] }))).status).toBe(400);

    // Media URLs must be the seller's own, confirmed uploads
    const foreignThumb = `${MEDIA_PUBLIC_URL}/media/sellers/${seller2.user.id}/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-x.png`;
    expect((await send(productPayload({ files: [file], thumbnailUrl: foreignThumb }))).status).toBe(403);
    const notUploaded = `${MEDIA_PUBLIC_URL}/media/sellers/${seller1.user.id}/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-ghost.png`;
    expect((await send(productPayload({ files: [file], thumbnailUrl: notUploaded }))).status).toBe(400);
    expect((await send(productPayload({ files: [file] }), seller2)).status).toBe(403); // seller1's private file

    // Sellers can never self-approve
    expect((await send(productPayload({ files: [file], status: 'approved' }))).status).toBe(400);

    // Drafts may be saved without files, but cannot be submitted until one is attached
    const draft = await send(productPayload({ title: 'Nebula Draft', status: 'draft' }));
    expect(draft.status).toBe(201);
    const submit = await request(app).post(`/api/v1/seller/products/${draft.body.data.id}/submit`).set(bearer(seller1.token));
    expect(submit.status).toBe(400);
  });

  it('saves the product as pending_review with private files and verified metadata', async () => {
    const res = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(
        productPayload({
          files: [{ ...file, sizeBytes: 1, mimeType: 'application/octet-stream' }], // client lies; server re-checks
          thumbnailUrl: thumbnail.url,
          galleryUrls: [preview.url],
          previewUrl: 'https://demo.example.com/nebula',
          status: 'pending_review',
        }),
      );
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending_review');
    productId = res.body.data.id;

    const doc = await Product.findById(productId).lean();
    expect(String(doc.sellerId)).toBe(seller1.user.id);
    expect(doc.status).toBe('pending_review');
    expect(doc.thumbnailUrl).toBe(thumbnail.url);
    expect(doc.galleryUrls).toEqual([preview.url]);
    expect(doc.files).toEqual([
      { fileName: 'nebula-icons.zip', storageKey: file.storageKey, sizeBytes: 5000, mimeType: 'application/zip' },
    ]);
    expect(doc.files[0].storageKey.startsWith(`private/sellers/${seller1.user.id}/`)).toBe(true);

    // Not public until approved
    expect((await request(app).get(`/api/v1/products/${res.body.data.slug}`)).status).toBe(404);
  });

  it('enforces ownership and review on edits; admins cannot approve their own products', async () => {
    expect(
      (await request(app).patch(`/api/v1/seller/products/${productId}`).set(bearer(seller2.token)).send({ price: 30 })).status,
    ).toBe(403);
    expect((await request(app).post(`/api/v1/admin/products/${productId}/approve`).set(bearer(seller1.token)).send({})).status).toBe(403);

    const approved = await request(app).post(`/api/v1/admin/products/${productId}/approve`).set(bearer(admin.token)).send({});
    expect(approved.status).toBe(200);

    const pub = await request(app).get(`/api/v1/products/${approved.body.data.slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.data.thumbnailUrl).toBe(thumbnail.url);
    expect(pub.body.data.files).toEqual([{ fileName: 'nebula-icons.zip', sizeBytes: 5000, mimeType: 'application/zip' }]);
    expect(JSON.stringify(pub.body)).not.toContain(file.storageKey);

    // Removing every file from a submitted product is refused
    expect(
      (await request(app).patch(`/api/v1/seller/products/${productId}`).set(bearer(seller1.token)).send({ files: [] })).status,
    ).toBe(400);

    // Editing a live product sends it back to review (no unmoderated changes)
    const edited = await request(app)
      .patch(`/api/v1/seller/products/${productId}`)
      .set(bearer(seller1.token))
      .send({ description: 'Now with 400 icons, Figma variants and a React package for dashboards.' });
    expect(edited.status).toBe(200);
    expect(edited.body.data.status).toBe('pending_review');
    expect((await request(app).get(`/api/v1/products/${approved.body.data.slug}`)).status).toBe(404);

    // An admin who sells cannot approve their own listing
    const adminFile = await uploadAsset(admin, { fileName: 'admin-pack.zip', mimeType: 'application/zip', sizeBytes: 100 }, 100);
    const own = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(admin.token))
      .send(productPayload({ title: 'Admin Own Pack', files: [adminFile] }));
    expect(own.status).toBe(201);
    const selfApprove = await request(app).post(`/api/v1/admin/products/${own.body.data.id}/approve`).set(bearer(admin.token)).send({});
    expect(selfApprove.status).toBe(403);
    expect((await Product.findById(new mongoose.Types.ObjectId(own.body.data.id)).lean()).status).toBe('pending_review');
  });
});
