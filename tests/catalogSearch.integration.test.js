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
import { Product } from '../src/models/Product.js';

/**
 * Challenge 1 & 2: public catalog search, filters, sorting and pagination,
 * all combined in one MongoDB query. Products live in their own category so
 * seeded data cannot affect the counts.
 */

let replSet;
let app;
const CAT = 'challenge-test';
const P = {};

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const list = async (qs) => {
  const res = await request(app).get(`/api/v1/products?category=${CAT}&${qs}`);
  expect(res.status, qs).toBe(200);
  return res.body;
};
const titles = (body) => body.data.map((p) => p.title);

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  await ensureIndexes();
  await seed();
  app = createApp();

  const login = async (email) => (await request(app).post('/api/v1/auth/login').send({ email, password: DEMO_PASSWORD })).body.data;
  const admin = await login('admin@pixelmart.dev');
  const seller = await login('seller@pixelmart.dev');
  expect((await request(app).post('/api/v1/admin/categories').set(bearer(admin.accessToken)).send({ name: 'Challenge Test', slug: CAT })).status).toBe(201);

  const make = async (key, { title, description, tags, price, salePrice, files, rating, sales, daysAgo, approve = true }) => {
    const res = await request(app)
      .post('/api/v1/seller/products')
      .set(bearer(seller.accessToken))
      .send({
        title,
        description,
        category: CAT,
        tags,
        price,
        files: files.map((f, i) => ({ fileName: f, storageKey: `private/sellers/${seller.user.id}/${key}-${i}-${f}`, sizeBytes: 1000 })),
      });
    expect(res.status, title).toBe(201);
    if (approve) expect((await request(app).post(`/api/v1/admin/products/${res.body.data.id}/approve`).set(bearer(admin.accessToken)).send({})).status).toBe(200);
    // Raw collection write: Mongoose treats createdAt as immutable.
    await Product.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(res.body.data.id) },
      { $set: { 'rating.avg': rating, 'rating.count': rating ? 3 : 0, 'stats.salesCount': sales, createdAt: new Date(Date.now() - daysAgo * 86400000), ...(salePrice ? { salePrice } : {}) } },
    );
    P[key] = res.body.data.id;
  };

  await make('neon', { title: 'Neon Icon Pack', description: 'Glowing neon pictograms for dark interfaces.', tags: ['icons', 'neon'], price: 10, files: ['neon.zip'], rating: 4.5, sales: 50, daysAgo: 4 });
  await make('retro', { title: 'Retro Icon Set', description: 'Pixel style pictograms with a vintage feel.', tags: ['icons', 'retro'], price: 25, files: ['retro.fig'], rating: 3, sales: 5, daysAgo: 1 });
  await make('dash', { title: 'Dashboard UI Kit', description: 'Admin screens with a full icon library included.', tags: ['ui', 'dashboard'], price: 40, files: ['kit.fig', 'kit.zip'], rating: 4.8, sales: 20, daysAgo: 2 });
  await make('landing', { title: 'Landing Page Template', description: 'Responsive marketing page built with Tailwind.', tags: ['web', 'tailwind'], price: 60, files: ['landing.zip'], rating: 0, sales: 0, daysAgo: 3 });
  await make('archive', { title: 'Mockup Bundle', description: 'Device mockups, packed as a gzip tarball archive.', tags: ['mockup'], price: 90, salePrice: 30, files: ['mockups.tgz', 'guide.ai'], rating: 4, sales: 1, daysAgo: 5 });
  await make('hidden', { title: 'Hidden Icon Pack', description: 'Waiting for admin review, must never be public.', tags: ['icons'], price: 5, files: ['hidden.zip'], rating: 5, sales: 99, daysAgo: 0, approve: false });
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (replSet) await replSet.stop();
});

describe('Pagination metadata and approved-only results', () => {
  it('returns totalResults, currentPage, totalPages and pageSize; never unapproved products', async () => {
    const page1 = await list('limit=3&page=1&sort=newest');
    expect(page1.meta).toMatchObject({ totalResults: 5, currentPage: 1, totalPages: 2, pageSize: 3, hasNextPage: true, hasPrevPage: false });
    expect(titles(page1)).toEqual(['Retro Icon Set', 'Dashboard UI Kit', 'Landing Page Template']);
    const page2 = await list('limit=3&page=2&sort=newest');
    expect(page2.meta).toMatchObject({ totalResults: 5, currentPage: 2, totalPages: 2, hasNextPage: false, hasPrevPage: true });
    expect(titles(page2)).toEqual(['Neon Icon Pack', 'Mockup Bundle']);
    expect((await list('limit=3&page=9')).data).toEqual([]);

    // Unapproved product stays hidden whatever the query, including a status param
    for (const qs of ['q=hidden', 'status=pending_review', 'sort=best-selling', 'minRating=5']) {
      const res = await request(app).get(`/api/v1/products?${qs}`);
      expect(res.body.data.some((p) => p.title === 'Hidden Icon Pack'), qs).toBe(false);
      expect(res.body.data.every((p) => p.status === undefined || p.status === 'approved')).toBe(true);
    }
    expect((await request(app).get('/api/v1/products?limit=51')).status).toBe(400);
  });
});

describe('Search (Challenge 1)', () => {
  it('matches partial words in name, description and tags, case-insensitively', async () => {
    expect(titles(await list('q=ICO')).sort()).toEqual(['Dashboard UI Kit', 'Neon Icon Pack', 'Retro Icon Set']); // title + description
    expect(titles(await list('q=tailwind'))).toEqual(['Landing Page Template']); // tag + description
    expect(titles(await list('q=retro'))).toEqual(['Retro Icon Set']);
    expect(titles(await list('q=pictogram')).sort()).toEqual(['Neon Icon Pack', 'Retro Icon Set']); // description only
    expect(titles(await list('q=icon%20neon'))).toEqual(['Neon Icon Pack']); // every word must match
    expect((await list('q=nothing-like-this')).meta).toMatchObject({ totalResults: 0, totalPages: 1 });
    expect((await list('q=.*')).data).toEqual([]); // regex characters are literal
  });

  it('ranks a search by relevance unless a sort is chosen', async () => {
    const relevance = await list('q=icon');
    expect(relevance.meta.sort).toBe('relevance');
    // Title matches first (by sales), description-only match last
    expect(titles(relevance)).toEqual(['Neon Icon Pack', 'Retro Icon Set', 'Dashboard UI Kit']);
    const cheap = await list('q=icon&sort=price-asc');
    expect(cheap.meta.sort).toBe('price-asc');
    expect(titles(cheap)).toEqual(['Neon Icon Pack', 'Retro Icon Set', 'Dashboard UI Kit']);
    expect(titles(await list('q=icon&sort=price-desc'))).toEqual(['Dashboard UI Kit', 'Retro Icon Set', 'Neon Icon Pack']);
  });
});

describe('Filters (Challenge 1)', () => {
  it('filters by price range, minimum rating and file type', async () => {
    // Effective price: Mockup Bundle is listed at 90 but sells for 30
    expect(titles(await list('minPrice=20&maxPrice=50&sort=price-asc'))).toEqual(['Retro Icon Set', 'Mockup Bundle', 'Dashboard UI Kit']);
    expect(titles(await list('minPrice=40&sort=price-asc'))).toEqual(['Dashboard UI Kit', 'Landing Page Template']);
    expect(titles(await list('maxPrice=10'))).toEqual(['Neon Icon Pack']);
    expect(titles(await list('minRating=4.5&sort=price-asc'))).toEqual(['Neon Icon Pack', 'Dashboard UI Kit']);
    expect(titles(await list('fileType=fig&sort=price-asc'))).toEqual(['Retro Icon Set', 'Dashboard UI Kit']);
    expect(titles(await list('fileType=.ZIP&sort=price-asc'))).toEqual(['Neon Icon Pack', 'Dashboard UI Kit', 'Landing Page Template']);
    expect(titles(await list('fileType=fig,zip')).length).toBe(4);
    // Extension match only: .tgz is not zip, and an .ai file is not a pdf
    expect(titles(await list('fileType=ai'))).toEqual(['Mockup Bundle']);
    expect(titles(await list('fileType=tgz'))).toEqual(['Mockup Bundle']);
    expect((await list('fileType=pdf')).data).toEqual([]);
    expect((await request(app).get('/api/v1/products?category=no-such-category')).body.meta.totalResults).toBe(0);
    expect((await request(app).get('/api/v1/products?category=all&limit=1')).body.meta.totalResults).toBeGreaterThan(4);
  });

  it('rejects invalid filter values with 400', async () => {
    for (const qs of ['minPrice=50&maxPrice=10', 'minPrice=-1', 'minRating=6', 'sort=random', 'fileType=<script>', 'page=0']) {
      expect((await request(app).get(`/api/v1/products?${qs}`)).status, qs).toBe(400);
    }
  });
});

describe('Sorting (Challenge 2)', () => {
  it('sorts by price both ways, newest and best-selling', async () => {
    expect(titles(await list('sort=price-asc'))).toEqual(['Neon Icon Pack', 'Retro Icon Set', 'Mockup Bundle', 'Dashboard UI Kit', 'Landing Page Template']);
    expect(titles(await list('sort=price-desc'))).toEqual(['Landing Page Template', 'Dashboard UI Kit', 'Mockup Bundle', 'Retro Icon Set', 'Neon Icon Pack']);
    expect(titles(await list('sort=newest'))).toEqual(['Retro Icon Set', 'Dashboard UI Kit', 'Landing Page Template', 'Neon Icon Pack', 'Mockup Bundle']);
    expect(titles(await list('sort=best-selling'))).toEqual(['Neon Icon Pack', 'Dashboard UI Kit', 'Retro Icon Set', 'Mockup Bundle', 'Landing Page Template']);
    // Client aliases
    expect(titles(await list('sort=price-low'))).toEqual(titles(await list('sort=price-asc')));
    expect(titles(await list('sort=price-high'))).toEqual(titles(await list('sort=price-desc')));
    expect(titles(await list('sort=popular'))).toEqual(titles(await list('sort=best-selling')));
  });
});

describe('Everything together', () => {
  it('combines search, filters, sorting and pagination in one query', async () => {
    // "icon" + fig files + price ≤ 40 + rating ≥ 3, cheapest first, one per page
    const qs = 'q=icon&fileType=fig&maxPrice=40&minRating=3&sort=price-asc&limit=1';
    const p1 = await list(`${qs}&page=1`);
    expect(p1.meta).toMatchObject({ totalResults: 2, totalPages: 2, currentPage: 1, pageSize: 1, sort: 'price-asc' });
    expect(titles(p1)).toEqual(['Retro Icon Set']);
    const p2 = await list(`${qs}&page=2`);
    expect(titles(p2)).toEqual(['Dashboard UI Kit']);

    // Same search and filters, best-selling order
    expect(titles(await list('q=icon&fileType=fig&maxPrice=40&minRating=3&sort=best-selling'))).toEqual(['Dashboard UI Kit', 'Retro Icon Set']);
    // Tighter rating drops one result; the count follows
    const tight = await list('q=icon&fileType=fig&minRating=4&sort=newest');
    expect(tight.meta.totalResults).toBe(1);
    expect(titles(tight)).toEqual(['Dashboard UI Kit']);
    // Search + zip + price range, newest first
    expect(titles(await list('q=pack&fileType=zip&minPrice=5&maxPrice=15&sort=newest'))).toEqual(['Neon Icon Pack']);
    // Legacy parameter names still work together
    expect(titles(await list('keyword=icon&min=20&max=50&rating=4&sort=price-desc'))).toEqual(['Dashboard UI Kit']);
  });
});
