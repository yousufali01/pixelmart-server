import { describe, it, expect, beforeAll, afterAll } from 'vitest';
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
import { getPagination } from '../src/utils/pagination.js';
import { Product } from '../src/models/Product.js';

let replSet;
let app;

let buyer;
let seller1;
let seller2;
let admin;

// Catalog prices sort/filter on what checkout charges: salePrice when set, else price.
const effectivePrice = (p) => p.salePrice ?? p.price;

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function loginAs(email, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return { token: res.body.data.accessToken, user: res.body.data.user };
}

const storageKeyFor = (owner, name = 'aurora-ui-kit.fig') => `private/sellers/${owner.user.id}/${name}`;

/** Product payload whose file lives in `owner`'s storage namespace (enforced by the API). */
function sampleProductPayload(overrides = {}, owner = seller1) {
  return {
    title: 'Aurora SaaS UI Kit',
    description: 'Comprehensive Figma and React SaaS component library with dark mode tokens.',
    category: 'ui-kits-figma',
    tags: ['Figma', 'SaaS', 'UI-Kit', 'figma'],
    price: 49,
    salePrice: 39,
    thumbnailUrl: 'https://cdn.example.com/thumb.png',
    galleryUrls: ['https://cdn.example.com/g1.png', 'https://cdn.example.com/g2.png'],
    previewUrl: 'https://cdn.example.com/preview.pdf',
    files: [
      {
        fileName: 'aurora-ui-kit.fig',
        storageKey: storageKeyFor(owner),
        sizeBytes: 12_400_000,
        mimeType: 'application/octet-stream',
      },
    ],
    version: '1.2.0',
    changelog: 'Added dashboard tables.',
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
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('pagination offset support', () => {
  it('supports limit/offset pagination alongside page/limit', () => {
    expect(getPagination({ offset: '20', limit: '10' })).toEqual({ page: 3, limit: 10, skip: 20 });
    expect(getPagination({ offset: '-5', limit: '10' })).toEqual({ page: 1, limit: 10, skip: 0 });
  });
});

describe('Categories API (/v1/categories & /v1/admin/categories)', () => {
  let createdCategory;

  it('GET /api/v1/categories returns seeded categories sorted by name', async () => {
    const res = await request(app).get('/api/v1/categories');
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBe(8);
    const names = res.body.data.map((c) => c.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it('enforces admin RBAC for category mutations', async () => {
    expect((await request(app).post('/api/v1/admin/categories').send({ name: 'Audio Packs' })).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/admin/categories').set(bearer(buyer.token)).send({ name: 'Audio Packs' })).status,
    ).toBe(403);
    expect(
      (await request(app).post('/api/v1/admin/categories').set(bearer(seller1.token)).send({ name: 'Audio Packs' }))
        .status,
    ).toBe(403);
  });

  it('admin creates, updates, and rejects duplicate category slugs', async () => {
    const createRes = await request(app)
      .post('/api/v1/admin/categories')
      .set(bearer(admin.token))
      .send({ name: 'Motion Kits', description: 'After Effects and Lottie packs.' });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.slug).toBe('motion-kits');
    createdCategory = createRes.body.data;

    const dupRes = await request(app)
      .post('/api/v1/admin/categories')
      .set(bearer(admin.token))
      .send({ name: 'Motion Kits' });
    expect(dupRes.status).toBe(409);

    const badRes = await request(app)
      .post('/api/v1/admin/categories')
      .set(bearer(admin.token))
      .send({ name: 'A' });
    expect(badRes.status).toBe(400);

    const patchRes = await request(app)
      .patch(`/api/v1/admin/categories/${createdCategory._id}`)
      .set(bearer(admin.token))
      .send({ name: 'Motion Graphics', slug: 'motion-graphics' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.slug).toBe('motion-graphics');
  });

  it('rejects deleting a category referenced by a product (409), deletes unused (200)', async () => {
    const prodRes = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ title: 'Motion Pack One', category: 'motion-graphics', status: 'draft' }));
    expect(prodRes.status).toBe(201);

    const blockedDelete = await request(app)
      .delete(`/api/v1/admin/categories/${createdCategory._id}`)
      .set(bearer(admin.token));
    expect(blockedDelete.status).toBe(409);

    const tempCat = await request(app)
      .post('/api/v1/admin/categories')
      .set(bearer(admin.token))
      .send({ name: 'Unused Temp Category' });
    expect(tempCat.status).toBe(201);

    const deleted = await request(app)
      .delete(`/api/v1/admin/categories/${tempCat.body.data._id}`)
      .set(bearer(admin.token));
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);

    expect(
      (await request(app).delete('/api/v1/admin/categories/not-an-id').set(bearer(admin.token))).status,
    ).toBe(404);
  });
});

describe('Seller product CRUD, ownership & Admin moderation', () => {
  let draftProduct;
  let approvedProduct;

  it('enforces seller/admin role on /v1/seller/products', async () => {
    expect((await request(app).get('/api/v1/seller/products')).status).toBe(401);
    expect((await request(app).get('/api/v1/seller/products').set(bearer(buyer.token))).status).toBe(403);
    expect(
      (await request(app).post('/api/v1/seller/products').set(bearer(buyer.token)).send(sampleProductPayload()))
        .status,
    ).toBe(403);
  });

  it('validates product inputs (unknown category, salePrice >= price, self-approve blocked)', async () => {
    const unknownCat = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ category: 'does-not-exist' }));
    expect(unknownCat.status).toBe(400);

    const badSale = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ price: 20, salePrice: 25 }));
    expect(badSale.status).toBe(400);

    const selfApprove = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ status: 'approved' }));
    expect(selfApprove.status).toBe(400);
  });

  it('seller creates draft, submits for review, and retains private storageKey on seller endpoints', async () => {
    const createRes = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ status: 'draft' }));
    expect(createRes.status).toBe(201);
    draftProduct = createRes.body.data;
    expect(draftProduct.status).toBe('draft');
    expect(draftProduct.tags).toEqual(['figma', 'saas', 'ui-kit']);
    expect(draftProduct.files[0].storageKey).toBe(storageKeyFor(seller1));
    expect(draftProduct.fileSummary).toEqual({ count: 1, totalSizeBytes: 12_400_000 });

    const submitRes = await request(app)
      .post(`/api/v1/seller/products/${draftProduct.id}/submit`)
      .set(bearer(seller1.token));
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.data.status).toBe('pending_review');
  });

  it('ownership: seller2 gets 403 on seller1 product; missing/invalid gets 404', async () => {
    expect(
      (await request(app).get(`/api/v1/seller/products/${draftProduct.id}`).set(bearer(seller2.token))).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/v1/seller/products/${draftProduct.id}`)
          .set(bearer(seller2.token))
          .send({ title: 'Hijacked Title' })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).delete(`/api/v1/seller/products/${draftProduct.id}`).set(bearer(seller2.token))).status,
    ).toBe(403);
    expect((await request(app).get('/api/v1/seller/products/not-an-id').set(bearer(seller1.token))).status).toBe(404);
  });

  it('non-approved products are hidden from public catalog, detail, and preview', async () => {
    const listRes = await request(app).get('/api/v1/products');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.some((p) => p.id === draftProduct.id)).toBe(false);

    expect((await request(app).get(`/api/v1/products/${draftProduct.slug}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/products/${draftProduct.id}/preview`)).status).toBe(404);
  });

  it('admin rejects with required reason, seller updates and resubmits, admin approves & features', async () => {
    // Reject without reason -> 400
    expect(
      (
        await request(app)
          .post(`/api/v1/admin/products/${draftProduct.id}/reject`)
          .set(bearer(admin.token))
          .send({})
      ).status,
    ).toBe(400);

    // Reject with reason -> 200
    const rejectRes = await request(app)
      .post(`/api/v1/admin/products/${draftProduct.id}/reject`)
      .set(bearer(admin.token))
      .send({ reason: 'Please add live preview screenshots.' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.status).toBe('rejected');
    expect(rejectRes.body.data.moderation.reason).toBe('Please add live preview screenshots.');

    // Seller updates & resubmits
    const patchRes = await request(app)
      .patch(`/api/v1/seller/products/${draftProduct.id}`)
      .set(bearer(seller1.token))
      .send({ version: '1.2.1' });
    expect(patchRes.status).toBe(200);

    const resubmit = await request(app)
      .post(`/api/v1/seller/products/${draftProduct.id}/submit`)
      .set(bearer(seller1.token));
    expect(resubmit.status).toBe(200);
    expect(resubmit.body.data.status).toBe('pending_review');

    // Buyer/seller cannot approve -> 403
    expect(
      (await request(app).post(`/api/v1/admin/products/${draftProduct.id}/approve`).set(bearer(seller1.token)))
        .status,
    ).toBe(403);

    // Admin cannot feature before approval -> 409
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/products/${draftProduct.id}/feature`)
          .set(bearer(admin.token))
          .send({ isFeatured: true })
      ).status,
    ).toBe(409);

    // Admin approves -> 200, increments category productCount
    const approveRes = await request(app)
      .post(`/api/v1/admin/products/${draftProduct.id}/approve`)
      .set(bearer(admin.token))
      .send({ note: 'Looks solid' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.status).toBe('approved');
    approvedProduct = approveRes.body.data;

    // Re-approving -> 409
    expect(
      (await request(app).post(`/api/v1/admin/products/${draftProduct.id}/approve`).set(bearer(admin.token))).status,
    ).toBe(409);

    // Feature toggle -> 200
    const featRes = await request(app)
      .patch(`/api/v1/admin/products/${draftProduct.id}/feature`)
      .set(bearer(admin.token))
      .send({ isFeatured: true });
    expect(featRes.status).toBe(200);
    expect(featRes.body.data.isFeatured).toBe(true);

    const catsRes = await request(app).get('/api/v1/categories');
    const uiKitCat = catsRes.body.data.find((c) => c.slug === 'ui-kits-figma');
    expect(uiKitCat.productCount).toBeGreaterThanOrEqual(1);
  });

  it('public detail & preview omit private storageKey and issue signed previewToken', async () => {
    const detail = await request(app).get(`/api/v1/products/${approvedProduct.slug}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.id).toBe(approvedProduct.id);
    expect(detail.body.data.files[0].fileName).toBe('aurora-ui-kit.fig');
    expect(detail.body.data.files[0].storageKey).toBeUndefined();
    expect(detail.body.data.moderation).toBeUndefined();
    expect(detail.body.data.seller.shopSlug).toBe('pixelforge');

    const preview = await request(app).get(`/api/v1/products/${approvedProduct.id}/preview`);
    expect(preview.status).toBe(200);
    expect(preview.body.data.previewUrl).toBe('https://cdn.example.com/preview.pdf');
    expect(preview.body.data.previewToken).toBeTruthy();
    const decoded = jwt.verify(preview.body.data.previewToken, env.JWT_DOWNLOAD_SECRET, {
      issuer: 'pixelmart',
      audience: 'pixelmart-preview',
    });
    expect(decoded.sub).toBe(approvedProduct.id);
  });

  it('admin archive and seller archive hide product from public and disallow edits', async () => {
    const extra = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller2.token))
      .send(sampleProductPayload({ title: 'NextJS Starter Boilerplate', category: 'code-templates', price: 79 }, seller2));
    expect(extra.status).toBe(201);
    const extraId = extra.body.data.id;

    await request(app).post(`/api/v1/admin/products/${extraId}/approve`).set(bearer(admin.token)).send({});
    const archived = await request(app)
      .post(`/api/v1/admin/products/${extraId}/archive`)
      .set(bearer(admin.token))
      .send({ reason: 'Deprecated template' });
    expect(archived.status).toBe(200);
    expect(archived.body.data.status).toBe('archived');
    expect(archived.body.data.isFeatured).toBe(false);

    expect((await request(app).get(`/api/v1/products/${extra.body.data.slug}`)).status).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/seller/products/${extraId}`)
          .set(bearer(seller2.token))
          .send({ price: 50 })
      ).status,
    ).toBe(409);

    // Seller archives another product via DELETE
    const own = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ title: 'Icon Pack Draft', category: '3d-icons', price: 15, salePrice: null }));
    const delRes = await request(app)
      .delete(`/api/v1/seller/products/${own.body.data.id}`)
      .set(bearer(seller1.token));
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.status).toBe('archived');
  });
});

describe('Public search, filters, sorting, featured/trending & pagination', () => {
  beforeAll(async () => {
    const items = [
      {
        seller: seller1,
        payload: sampleProductPayload({
          title: 'Minimal Icon Bundle',
          description: 'Clean vector icons for dashboards and web applications.',
          category: '3d-icons',
          tags: ['icons', 'vector'],
          price: 19,
          salePrice: null,
        }),
        salesCount: 120,
        ratingAvg: 4.9,
        featured: true,
      },
      {
        seller: seller2,
        payload: sampleProductPayload({
          title: 'SaaS Billing Starter',
          description: 'Full-stack Stripe billing and subscription dashboard starter.',
          category: 'code-templates',
          tags: ['stripe', 'saas', 'nextjs'],
          price: 99,
          salePrice: 79,
        }, seller2),
        salesCount: 45,
        ratingAvg: 4.2,
        featured: false,
      },
      {
        seller: seller2,
        payload: sampleProductPayload({
          title: 'Token Design System',
          description: 'Multi-brand Figma variables and accessible UI components.',
          category: 'design-systems',
          tags: ['design-system', 'tokens'],
          price: 59,
          salePrice: null,
        }, seller2),
        salesCount: 10,
        ratingAvg: 3.5,
        featured: false,
      },
    ];

    for (const item of items) {
      const created = await request(app)
        .post('/api/v1/seller/products')
        .set(bearer(item.seller.token))
        .send(item.payload);
      expect(created.status).toBe(201);
      const id = created.body.data.id;

      const appRes = await request(app).post(`/api/v1/admin/products/${id}/approve`).set(bearer(admin.token)).send({});
      expect(appRes.status).toBe(200);

      if (item.featured) {
        await request(app)
          .patch(`/api/v1/admin/products/${id}/feature`)
          .set(bearer(admin.token))
          .send({ isFeatured: true });
      }

      await Product.updateOne(
        { _id: new mongoose.Types.ObjectId(id) },
        { $set: { 'stats.salesCount': item.salesCount, 'rating.avg': item.ratingAvg, 'rating.count': 5 } },
      );
    }
  });

  it('filters by category, price range, minRating, and validates min <= max', async () => {
    const catRes = await request(app).get('/api/v1/products?category=code-templates');
    expect(catRes.status).toBe(200);
    expect(catRes.body.data.every((p) => p.category === 'code-templates')).toBe(true);

    const priceRes = await request(app).get('/api/v1/products?min=40&max=80');
    expect(priceRes.status).toBe(200);
    expect(priceRes.body.data.every((p) => effectivePrice(p) >= 40 && effectivePrice(p) <= 80)).toBe(true);

    const ratingRes = await request(app).get('/api/v1/products?minRating=4.5');
    expect(ratingRes.status).toBe(200);
    expect(ratingRes.body.data.every((p) => p.rating.avg >= 4.5)).toBe(true);

    const badRange = await request(app).get('/api/v1/products?min=100&max=20');
    expect(badRange.status).toBe(400);
  });

  it('supports server-side text search (?q=)', async () => {
    const res = await request(app).get('/api/v1/products?q=Stripe');
    expect(res.status).toBe(200);
    expect(res.body.data.some((p) => p.title === 'SaaS Billing Starter')).toBe(true);
    expect(res.body.data.every((p) => p.files.every((f) => f.storageKey === undefined))).toBe(true);
  });

  it('supports sorting (price-asc, price-desc, popular) and featured/trending endpoints', async () => {
    const asc = await request(app).get('/api/v1/products?sort=price-asc');
    expect(asc.status).toBe(200);
    const ascPrices = asc.body.data.map(effectivePrice);
    expect(ascPrices).toEqual([...ascPrices].sort((a, b) => a - b));

    const desc = await request(app).get('/api/v1/products?sort=price-desc');
    expect(desc.status).toBe(200);
    const descPrices = desc.body.data.map(effectivePrice);
    expect(descPrices).toEqual([...descPrices].sort((a, b) => b - a));

    const trending = await request(app).get('/api/v1/products/trending?limit=3');
    expect(trending.status).toBe(200);
    expect(trending.body.data[0].title).toBe('Minimal Icon Bundle');

    const featured = await request(app).get('/api/v1/products/featured?limit=5');
    expect(featured.status).toBe(200);
    expect(featured.body.data.every((p) => p.status === 'approved')).toBe(true);
    // Flagged products lead; the rest of the row is topped up, best-selling first, without duplicates.
    const flags = featured.body.data.map((p) => p.isFeatured);
    expect(flags).toEqual([...flags].sort((a, b) => b - a));
    expect(flags[0]).toBe(true);
    expect(featured.body.data.length).toBeGreaterThan(flags.filter(Boolean).length);
    expect(new Set(featured.body.data.map((p) => p.id)).size).toBe(featured.body.data.length);
  });

  it('supports both page/limit and offset/limit pagination', async () => {
    const page1 = await request(app).get('/api/v1/products?sort=price-asc&page=1&limit=2');
    const page2 = await request(app).get('/api/v1/products?sort=price-asc&page=2&limit=2');
    const offset2 = await request(app).get('/api/v1/products?sort=price-asc&offset=2&limit=2');

    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.meta.total).toBeGreaterThanOrEqual(4);
    expect(page2.body.data.map((p) => p.id)).toEqual(offset2.body.data.map((p) => p.id));
  });

  it('accepts client sort keys: price-low, price-high, best-selling, featured', async () => {
    const low = await request(app).get('/api/v1/products?sort=price-low&limit=50');
    expect(low.status).toBe(200);
    const lowPrices = low.body.data.map(effectivePrice);
    expect(lowPrices).toEqual([...lowPrices].sort((a, b) => a - b));

    const high = await request(app).get('/api/v1/products?sort=price-high&limit=50');
    expect(high.status).toBe(200);
    const highPrices = high.body.data.map(effectivePrice);
    expect(highPrices).toEqual([...highPrices].sort((a, b) => b - a));

    const best = await request(app).get('/api/v1/products?sort=best-selling&limit=50');
    expect(best.status).toBe(200);
    const sales = best.body.data.map((p) => p.stats.salesCount);
    expect(sales).toEqual([...sales].sort((a, b) => b - a));

    const featured = await request(app).get('/api/v1/products?sort=featured&limit=50');
    expect(featured.status).toBe(200);
    const flags = featured.body.data.map((p) => p.isFeatured);
    expect(flags).toEqual([...flags].sort((a, b) => Number(b) - Number(a)));
    expect(flags[0]).toBe(true);

    expect((await request(app).get('/api/v1/products?sort=bogus')).status).toBe(400);
  });

  it('supports minPrice/maxPrice, rating alias, keyword and fileType filters', async () => {
    const price = await request(app).get('/api/v1/products?minPrice=40&maxPrice=80&limit=50');
    expect(price.status).toBe(200);
    expect(price.body.data.length).toBeGreaterThan(0);
    expect(price.body.data.every((p) => effectivePrice(p) >= 40 && effectivePrice(p) <= 80)).toBe(true);
    expect((await request(app).get('/api/v1/products?minPrice=90&maxPrice=10')).status).toBe(400);

    const rating = await request(app).get('/api/v1/products?rating=4.5&limit=50');
    expect(rating.status).toBe(200);
    expect(rating.body.data.every((p) => p.rating.avg >= 4.5)).toBe(true);

    const keyword = await request(app).get('/api/v1/products?keyword=Stripe');
    expect(keyword.status).toBe(200);
    expect(keyword.body.data.some((p) => p.title === 'SaaS Billing Starter')).toBe(true);

    const fig = await request(app).get('/api/v1/products?fileType=fig&limit=50');
    expect(fig.status).toBe(200);
    expect(fig.body.data.length).toBeGreaterThan(0);
    expect(fig.body.data.every((p) => p.files.some((f) => /\.fig$/i.test(f.fileName)))).toBe(true);

    const none = await request(app).get('/api/v1/products?fileType=.nonexistentext');
    expect(none.status).toBe(200);
    expect(none.body.data).toHaveLength(0);
    expect(none.body.meta).toMatchObject({ page: 1, limit: 20, total: 0, totalPages: 1 });

    const all = await request(app).get('/api/v1/products?category=all&limit=1');
    expect(all.status).toBe(200);
    expect(all.body.meta.total).toBeGreaterThan(1);

    expect((await request(app).get('/api/v1/products?fileType=$where')).status).toBe(400);
  });

  it('returns only approved products with id, seller, thumbnail and rating on every list', async () => {
    const draft = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ title: 'Hidden Draft Zeta Kit', category: '3d-icons', status: 'draft', salePrice: null }));
    expect(draft.status).toBe(201);

    for (const path of ['/api/v1/products?limit=50', '/api/v1/products?q=Zeta', '/api/v1/products/featured', '/api/v1/products/trending?limit=50']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      expect(res.body.meta).toMatchObject(
        expect.objectContaining({ page: expect.any(Number), limit: expect.any(Number), total: expect.any(Number), totalPages: expect.any(Number) }),
      );
      expect(res.body.data.some((p) => p.id === draft.body.data.id)).toBe(false);
      for (const p of res.body.data) {
        expect(p.status).toBe('approved');
        expect(p.id).toMatch(/^[a-f\d]{24}$/);
        expect(typeof p.thumbnailUrl).toBe('string');
        expect(p.rating).toEqual({ avg: expect.any(Number), count: expect.any(Number) });
        expect(p.seller).toEqual(expect.objectContaining({ id: p.sellerId, shopName: expect.any(String) }));
        expect(p.seller).not.toHaveProperty('email');
        expect(p.seller).not.toHaveProperty('payoutEmail');
      }
    }
  });

  it('addresses product reviews by MongoDB ObjectId only', async () => {
    const list = await request(app).get('/api/v1/products?limit=1');
    const product = list.body.data[0];

    const byId = await request(app).get(`/api/v1/products/${product.id}/reviews`);
    expect(byId.status).toBe(200);
    expect(byId.body.meta).toMatchObject(expect.objectContaining({ page: 1, total: expect.any(Number) }));

    const bySlug = await request(app).get(`/api/v1/products/${product.slug}/reviews`);
    expect(bySlug.status).toBe(400);

    const twelveChars = await request(app).get('/api/v1/products/abcdefghijkl/reviews');
    expect(twelveChars.status).toBe(400);

    const postBySlug = await request(app)
      .post(`/api/v1/products/${product.slug}/reviews`)
      .set(bearer(buyer.token))
      .send({ rating: 5, comment: 'Great product, would buy again.' });
    expect(postBySlug.status).toBe(400);

    const missing = await request(app).get(`/api/v1/products/${new mongoose.Types.ObjectId()}/reviews`);
    expect(missing.status).toBe(404);
  });
});

describe('Private asset storage: namespaces, file policy, presign/confirm', () => {
  it("rejects attaching another seller's storage key on create and update (403)", async () => {
    const foreign = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ title: 'Stolen Asset Kit', category: '3d-icons', salePrice: null }, seller2));
    expect(foreign.status).toBe(403);

    const own = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(sampleProductPayload({ title: 'Own Asset Kit', category: '3d-icons', salePrice: null, status: 'draft' }));
    expect(own.status).toBe(201);

    const swap = await request(app)
      .patch(`/api/v1/seller/products/${own.body.data.id}`)
      .set(bearer(seller1.token))
      .send({ files: [{ fileName: 'kit.zip', storageKey: storageKeyFor(seller2, 'kit.zip'), sizeBytes: 10 }] });
    expect(swap.status).toBe(403);

    // An admin editing the seller's product may still only reference that seller's namespace.
    const adminSwap = await request(app)
      .patch(`/api/v1/seller/products/${own.body.data.id}`)
      .set(bearer(admin.token))
      .send({ files: [{ fileName: 'kit.zip', storageKey: storageKeyFor(admin, 'kit.zip'), sizeBytes: 10 }] });
    expect(adminSwap.status).toBe(403);

    const keep = await request(app)
      .patch(`/api/v1/seller/products/${own.body.data.id}`)
      .set(bearer(seller1.token))
      .send({ files: own.body.data.files });
    expect(keep.status).toBe(200);
  });

  it('rejects disallowed file types and mismatched MIME types (400)', async () => {
    const exe = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(
        sampleProductPayload({
          title: 'Bad Type Kit',
          category: '3d-icons',
          salePrice: null,
          files: [{ fileName: 'setup.exe', storageKey: storageKeyFor(seller1, 'setup.exe'), sizeBytes: 10 }],
        }),
      );
    expect(exe.status).toBe(400);

    const mime = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller1.token))
      .send(
        sampleProductPayload({
          title: 'Bad Mime Kit',
          category: '3d-icons',
          salePrice: null,
          files: [{ fileName: 'kit.zip', storageKey: storageKeyFor(seller1, 'kit.zip'), sizeBytes: 10, mimeType: 'text/html' }],
        }),
      );
    expect(mime.status).toBe(400);

    const upload = await request(app)
      .post('/api/v1/seller/uploads')
      .set(bearer(seller1.token))
      .attach('file', Buffer.from('MZ'), { filename: 'virus.exe', contentType: 'application/x-msdownload' });
    expect(upload.status).toBe(400);
  });

  it('presign/confirm are seller-only, namespace-checked, and 503 without R2/S3', async () => {
    const buyerPresign = await request(app)
      .post('/api/v1/seller/uploads/presign')
      .set(bearer(buyer.token))
      .send({ fileName: 'kit.zip', mimeType: 'application/zip', sizeBytes: 100 });
    expect(buyerPresign.status).toBe(403);

    const presign = await request(app)
      .post('/api/v1/seller/uploads/presign')
      .set(bearer(seller1.token))
      .send({ fileName: 'kit.zip', mimeType: 'application/zip', sizeBytes: 100 });
    expect(presign.status).toBe(503);
    expect(presign.body.message).toMatch(/not configured/);

    const foreignConfirm = await request(app)
      .post('/api/v1/seller/uploads/confirm')
      .set(bearer(seller1.token))
      .send({ storageKey: storageKeyFor(seller2, 'kit.zip') });
    expect(foreignConfirm.status).toBe(403);

    const missingConfirm = await request(app)
      .post('/api/v1/seller/uploads/confirm')
      .set(bearer(seller1.token))
      .send({ storageKey: storageKeyFor(seller1, 'never-uploaded.zip') });
    expect(missingConfirm.status).toBe(404);
  });
});
