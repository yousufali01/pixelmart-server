import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { connectDB, disconnectDB, dbStatus } from '../src/config/db.js';
import { ensureIndexes, INDEX_SPECS } from '../src/db/indexes.js';
import { seed } from '../src/seeds/seed.js';

/**
 * Integration tests against a real MongoDB (mongodb-memory-server).
 * If the binary cannot start/download, tests are skipped with a warning —
 * the rest of the suite still runs fully offline.
 */

let mongod = null;
let available = false;

beforeAll(async () => {
  try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri('pixelmart_test'), { timeoutMS: 15_000 });
    available = true;
  } catch (err) {
    console.warn(`[db.integration] MongoDB unavailable — integration tests skipped: ${err.message}`);
  }
}, 180_000);

afterAll(async () => {
  if (available) {
    await disconnectDB();
    if (mongod) await mongod.stop();
  }
});

describe('database foundation (integration)', () => {
  it('connects and reports db status as up', async (ctx) => {
    if (!available) return ctx.skip();
    expect(dbStatus()).toBe('up');
  });

  it('ensures every index in INDEX_SPECS, idempotently', async (ctx) => {
    if (!available) return ctx.skip();
    const expectedCount = Object.values(INDEX_SPECS).reduce((n, specs) => n + specs.length, 0);

    const first = await ensureIndexes();
    const second = await ensureIndexes(); // must not throw
    // Every spec is either created or already present; the second run creates nothing.
    expect(first.created.length + first.present.length).toBe(expectedCount);
    expect(first.conflicts).toEqual([]);
    expect(second.created).toEqual([]);
    expect(second.present).toHaveLength(expectedCount);

    const userIndexes = await mongoose.connection.db.collection('users').listIndexes().toArray();
    expect(userIndexes.some((i) => i.key.email === 1 && i.unique === true)).toBe(true);

    const productIndexes = await mongoose.connection.db.collection('products').listIndexes().toArray();
    expect(productIndexes.some((i) => i.name === 'products_text_search')).toBe(true);
  });

  it('enforces the unique email index', async (ctx) => {
    if (!available) return ctx.skip();
    const users = mongoose.connection.db.collection('users');
    await users.insertOne({ email: 'dup@x.dev', name: 'First' });
    await expect(users.insertOne({ email: 'dup@x.dev', name: 'Second' })).rejects.toMatchObject({ code: 11000 });
    await users.deleteMany({ email: 'dup@x.dev' });
  });

  it('seeds categories + demo users and is idempotent on re-run', async (ctx) => {
    if (!available) return ctx.skip();
    const db = mongoose.connection.db;

    const firstRun = await seed();
    expect(firstRun.categories).toBe(8);
    expect(firstRun.users).toBe(4);

    const secondRun = await seed();
    expect(secondRun.categories).toBe(0);
    expect(secondRun.users).toBe(0);

    expect(await db.collection('categories').countDocuments()).toBe(8);
    expect(await db.collection('users').countDocuments()).toBe(4);

    const admin = await db.collection('users').findOne({ email: 'admin@pixelmart.dev' });
    expect(admin.role).toBe('admin');
    const seller = await db.collection('users').findOne({ email: 'seller@pixelmart.dev' });
    expect(seller.role).toBe('seller');
    expect(seller.sellerProfile.shopSlug).toBe('pixelforge');
  });

  it('reset drops and re-creates seeded data', async (ctx) => {
    if (!available) return ctx.skip();
    const db = mongoose.connection.db;

    // Collections currently hold 8/4 docs — a successful drop means everything is
    // re-inserted, so the summary must report all docs as fresh (0 would mean the drop failed).
    const summary = await seed({ reset: true });
    expect(summary.categories).toBe(8);
    expect(summary.users).toBe(4);
    expect(await db.collection('categories').countDocuments()).toBe(8);
    expect(await db.collection('users').countDocuments()).toBe(4);

    const admin = await db.collection('users').findOne({ email: 'admin@pixelmart.dev' });
    expect(admin.createdAt.getTime()).toBeGreaterThan(Date.now() - 60_000); // freshly created
  });
});
