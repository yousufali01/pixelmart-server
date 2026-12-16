import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDB, disconnectDB } from '../config/db.js';
import { logger } from '../utils/logger.js';

/**
 * Index definitions derived from DATABASE_SCHEMA.md (per-collection §Indexes).
 * createIndex is idempotent — safe to run repeatedly (npm run db:indexes).
 * Note: `users` doubles as the Better Auth user collection (§1 of schema doc).
 */
export const INDEX_SPECS = {
  users: [
    { keys: { email: 1 }, options: { unique: true, name: 'uniq_user_email' } },
    { keys: { role: 1 }, options: { name: 'idx_user_role' } },
    {
      keys: { 'sellerProfile.shopSlug': 1 },
      options: {
        unique: true,
        name: 'uniq_seller_slug',
        partialFilterExpression: { 'sellerProfile.shopSlug': { $exists: true } },
      },
    },
  ],
  categories: [
    { keys: { slug: 1 }, options: { unique: true, name: 'uniq_category_slug' } },
  ],
  products: [
    { keys: { slug: 1 }, options: { unique: true, name: 'uniq_product_slug' } },
    { keys: { status: 1, category: 1 }, options: { name: 'idx_product_status_category' } },
    { keys: { sellerId: 1 }, options: { name: 'idx_product_seller' } },
    // Single text index per collection — keyword search / AI recommendation fallback (§7)
    { keys: { title: 'text', description: 'text', tags: 'text' }, options: { name: 'products_text_search' } },
    { keys: { 'stats.salesCount': -1 }, options: { name: 'idx_product_sales' } }, // trending
    { keys: { isFeatured: 1, status: 1 }, options: { name: 'idx_product_featured' } },
    { keys: { 'rating.avg': -1 }, options: { name: 'idx_product_rating' } },
  ],
  sellerApplications: [
    { keys: { status: 1, createdAt: -1 }, options: { name: 'idx_app_queue' } }, // admin queue
    { keys: { applicantId: 1 }, options: { name: 'idx_app_applicant' } },
    {
      keys: { shopSlug: 1 },
      options: {
        unique: true,
        name: 'uniq_app_slug',
        partialFilterExpression: { status: { $in: ['pending', 'approved'] } },
      },
    },
  ],
  orders: [
    { keys: { orderNumber: 1 }, options: { unique: true, name: 'uniq_order_number' } },
    { keys: { buyerId: 1, createdAt: -1 }, options: { name: 'idx_order_buyer' } },
    { keys: { 'items.sellerId': 1 }, options: { name: 'idx_order_seller' } }, // seller dashboards
    { keys: { status: 1 }, options: { name: 'idx_order_status' } },
  ],
  payments: [
    { keys: { stripeCheckoutSessionId: 1 }, options: { unique: true, name: 'uniq_stripe_session' } },
    { keys: { orderId: 1 }, options: { name: 'idx_payment_order' } },
    { keys: { status: 1 }, options: { name: 'idx_payment_status' } },
  ],
  reviews: [
    // one review per purchased item (DATABASE_SCHEMA.md §6)
    { keys: { productId: 1, buyerId: 1, orderId: 1 }, options: { unique: true, name: 'uniq_review_per_purchase' } },
    { keys: { productId: 1, status: 1, createdAt: -1 }, options: { name: 'idx_review_product' } },
    { keys: { buyerId: 1 }, options: { name: 'idx_review_buyer' } },
  ],
};

/**
 * Create every index in INDEX_SPECS (idempotent).
 * @param {import('mongodb').Db} [db] native driver Db (defaults to the live mongoose connection)
 */
export async function ensureIndexes(db = mongoose.connection.db) {
  if (!db) throw new Error('ensureIndexes: database not connected — call connectDB() first');
  const results = [];
  for (const [collectionName, specs] of Object.entries(INDEX_SPECS)) {
    for (const { keys, options } of specs) {
      const indexName = await db.collection(collectionName).createIndex(keys, options);
      results.push({ collection: collectionName, index: indexName });
    }
  }
  logger.info({ count: results.length }, 'Database indexes ensured');
  return results;
}

// CLI: npm run db:indexes
const isCLI = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  try {
    await connectDB();
    await ensureIndexes();
    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error(`Index creation failed: ${err.message}`);
    process.exit(1);
  }
}
