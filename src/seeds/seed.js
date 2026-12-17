import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { hashPassword } from 'better-auth/crypto';
import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { CATEGORIES, DEMO_USERS, DEMO_PASSWORD, SEED_PRODUCTS } from './data.js';
import { logger } from '../utils/logger.js';

/**
 * Idempotent dev seed (upsert by slug/email).
 *   npm run seed         — insert whatever is missing
 *   npm run seed:reset   — drop categories+users first, then insert (refused in production)
 *
 * Raw driver inserts on purpose: Mongoose models are not required here, and the
 * six-collection schema is still flagged as provisional (DATABASE_SCHEMA.md).
 * Credential accounts use Better Auth's own hashPassword so demo users can
 * actually sign in; existing passwords are never overwritten ($setOnInsert).
 */
export async function seed({ reset = false } = {}) {
  if (reset && env.NODE_ENV === 'production') {
    throw new Error('Refusing to reset seeded collections in production');
  }
  const db = mongoose.connection.db;
  if (!db) throw new Error('seed: database not connected — call connectDB() first');

  const summary = { categories: 0, users: 0, credentials: 0, products: 0, adminSetup: false, reset };

  if (reset) {
    await Promise.all([
      db.collection('categories').deleteMany({}),
      db.collection('users').deleteMany({}),
      db.collection('accounts').deleteMany({}),
    ]);
  }

  for (const category of CATEGORIES) {
    const { matchedCount } = await db.collection('categories').updateOne(
      { slug: category.slug },
      {
        $set: { name: category.name, description: category.description, updatedAt: new Date() },
        $setOnInsert: { slug: category.slug, productCount: 0, createdAt: new Date() },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.categories += 1;
  }

  for (const user of DEMO_USERS) {
    const { matchedCount } = await db.collection('users').updateOne(
      { email: user.email },
      {
        $set: {
          name: user.name,
          role: user.role,
          status: user.status,
          emailVerified: user.emailVerified,
          ...(user.sellerProfile ? { sellerProfile: user.sellerProfile } : {}),
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date(), stats: user.stats },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.users += 1;
  }

  // Better Auth credential accounts — lets demo users sign in (Phase 2).
  for (const user of DEMO_USERS) {
    const userDoc = await db.collection('users').findOne({ email: user.email });
    if (!userDoc) continue;
    const existing = await db.collection('accounts').findOne({ userId: userDoc._id, providerId: 'credential' });
    if (existing) continue; // never overwrite a password the user may have changed
    await db.collection('accounts').updateOne(
      { userId: userDoc._id, providerId: 'credential' },
      {
        $setOnInsert: {
          // Better Auth's credential provider matches accountId === user.id
          // (sign-in.mjs: account.accountId === userRecord.user.id)
          accountId: String(userDoc._id),
          password: await hashPassword(DEMO_PASSWORD),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
    summary.credentials += 1;
  }

  // Env-configured Admin account (never overwrites existing password)
  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    const adminEmail = env.ADMIN_EMAIL.trim().toLowerCase();
    await db.collection('users').updateOne(
      { email: adminEmail },
      {
        $set: {
          name: env.ADMIN_NAME || 'PixelMart Admin',
          role: 'admin',
          status: 'active',
          emailVerified: true,
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date(), stats: { totalSpent: 0, totalOrders: 0, totalSold: 0 } },
      },
      { upsert: true },
    );
    const adminDoc = await db.collection('users').findOne({ email: adminEmail });
    if (adminDoc) {
      const existingCred = await db.collection('accounts').findOne({ userId: adminDoc._id, providerId: 'credential' });
      if (!existingCred) {
        await db.collection('accounts').updateOne(
          { userId: adminDoc._id, providerId: 'credential' },
          {
            $setOnInsert: {
              accountId: String(adminDoc._id),
              password: await hashPassword(env.ADMIN_PASSWORD),
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
          { upsert: true },
        );
      }
      summary.adminSetup = true;
    }
  }

  // Idempotent products seed (never overwrites existing products)
  for (const prod of SEED_PRODUCTS) {
    const sellerDoc = await db.collection('users').findOne({ email: prod.sellerEmail });
    if (!sellerDoc) continue;
    const { matchedCount } = await db.collection('products').updateOne(
      { slug: prod.slug },
      {
        $setOnInsert: {
          sellerId: sellerDoc._id,
          title: prod.title,
          slug: prod.slug,
          description: prod.description,
          category: prod.category,
          tags: prod.tags,
          price: prod.price,
          currency: 'USD',
          salePrice: prod.salePrice,
          thumbnailUrl: '',
          galleryUrls: [],
          files: [],
          previewUrl: null,
          version: prod.version,
          changelog: 'Initial release',
          status: 'approved',
          moderation: null,
          stats: prod.stats,
          rating: prod.rating,
          isFeatured: prod.isFeatured,
          isTrending: prod.isTrending,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.products += 1;
  }

  // Recompute category productCount from approved products
  const counts = await db
    .collection('products')
    .aggregate([
      { $match: { status: 'approved' } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ])
    .toArray();
  const countMap = new Map(counts.map((c) => [c._id, c.count]));
  for (const category of CATEGORIES) {
    await db
      .collection('categories')
      .updateOne({ slug: category.slug }, { $set: { productCount: countMap.get(category.slug) ?? 0 } });
  }

  logger.info(summary, 'Seed complete');
  return summary;
}

// CLI: npm run seed [--reset]
const isCLI = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  const reset = process.argv.includes('--reset');
  try {
    await connectDB();
    await seed({ reset });
    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error(`Seed failed: ${err.message}`);
    process.exit(1);
  }
}
