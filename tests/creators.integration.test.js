import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { Product } from '../src/models/Product.js';

let mongod;
let app;
const ids = {};

const seller = (name, shopName, shopSlug, extra = {}) => ({
  name,
  email: `${shopSlug}@example.com`,
  role: 'seller',
  status: 'active',
  sellerProfile: {
    shopName,
    shopSlug,
    bio: `${shopName} bio`,
    logoUrl: `https://cdn.example.com/${shopSlug}.png`,
    payoutEmail: `${shopSlug}@private.example.com`,
    website: 'https://private.example.com',
  },
  ...extra,
});

function product(sellerId, slug, status) {
  return {
    sellerId,
    title: slug,
    slug,
    description: 'Test product description for creators endpoint.',
    category: 'ui-kits',
    price: 10,
    status,
  };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  app = createApp();

  const [a, b, c, suspended, buyer] = await User.create([
    seller('Alpha Seller', 'Alpha Shop', 'alpha-shop'),
    seller('Beta Seller', 'Beta Shop', 'beta-shop'),
    seller('Gamma Seller', 'Gamma Shop', 'gamma-shop'),
    seller('Suspended Seller', 'Suspended Shop', 'suspended-shop', { status: 'suspended' }),
    { name: 'Buyer', email: 'buyer@example.com', role: 'buyer', status: 'active' },
  ]);
  ids.a = a._id;
  ids.b = b._id;
  ids.c = c._id;
  ids.suspended = suspended._id;
  ids.buyer = buyer._id;

  await Product.create([
    product(a._id, 'alpha-approved-1', 'approved'),
    product(a._id, 'alpha-approved-2', 'approved'),
    product(a._id, 'alpha-draft', 'draft'),
    product(a._id, 'alpha-pending', 'pending_review'),
    product(b._id, 'beta-approved-1', 'approved'),
    product(b._id, 'beta-approved-2', 'approved'),
    product(b._id, 'beta-approved-3', 'approved'),
    product(c._id, 'gamma-rejected', 'rejected'),
    product(suspended._id, 'suspended-approved-1', 'approved'),
    product(suspended._id, 'suspended-approved-2', 'approved'),
    product(buyer._id, 'buyer-approved-1', 'approved'),
  ]);
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (mongod) await mongod.stop();
});

describe('Public featured creators API (/api/v1/creators)', () => {
  it('is public, returns only active approved sellers sorted by approved product count, with safe fields only', async () => {
    const res = await request(app).get('/api/v1/creators');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 6, total: 3, totalPages: 1 });

    const creators = res.body.data;
    expect(creators.map((c) => c.shopSlug)).toEqual(['beta-shop', 'alpha-shop', 'gamma-shop']);
    expect(creators.map((c) => c.productCount)).toEqual([3, 2, 0]);

    for (const creator of creators) {
      expect(Object.keys(creator).sort()).toEqual(['bio', 'id', 'logoUrl', 'productCount', 'shopName', 'shopSlug']);
      expect(creator).not.toHaveProperty('email');
      expect(creator).not.toHaveProperty('password');
      expect(creator).not.toHaveProperty('payoutEmail');
      expect(typeof creator.id).toBe('string');
    }

    const beta = creators[0];
    expect(beta).toEqual({
      id: String(ids.b),
      shopName: 'Beta Shop',
      shopSlug: 'beta-shop',
      logoUrl: 'https://cdn.example.com/beta-shop.png',
      bio: 'Beta Shop bio',
      productCount: 3,
    });
  });

  it('supports the limit query parameter', async () => {
    const res = await request(app).get('/api/v1/creators?limit=2');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.map((c) => c.shopSlug)).toEqual(['beta-shop', 'alpha-shop']);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });
  });
});
