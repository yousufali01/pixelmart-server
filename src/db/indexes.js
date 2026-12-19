import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { connectDB, disconnectDB } from '../config/db.js';
import { logger } from '../utils/logger.js';

/**
 * Index definitions, one entry per real query pattern (see docs/DATABASE_INDEXES.md
 * for the query each one serves). Compound indexes follow the ESR rule:
 * Equality fields first, then the Sort field, then Range fields.
 *
 * A prefix of a compound index is itself usable, so no separate single-field
 * index is kept when a compound index starts with that field (e.g. orders
 * `{ status }` is covered by `{ status, paidAt }`).
 *
 * `users` doubles as the Better Auth user collection; Better Auth creates its
 * own unique email index, which counts as ours (same definition).
 */
export const INDEX_SPECS = {
  users: [
    { keys: { email: 1 }, options: { unique: true, name: 'uniq_user_email' } }, // login, register
    // Admin user list (role/status filters, newest first), last-active-admin count
    { keys: { role: 1, status: 1, createdAt: -1 }, options: { name: 'idx_user_role_status_created' } },
    { keys: { createdAt: -1 }, options: { name: 'idx_user_created' } }, // admin list default sort, monthly new users
    {
      keys: { 'sellerProfile.shopSlug': 1 },
      options: {
        unique: true,
        name: 'uniq_seller_slug',
        partialFilterExpression: { 'sellerProfile.shopSlug': { $exists: true } },
      },
    },
  ],
  // Tiny, rarely written collection: lookups are by slug; the name-sorted list is an in-memory sort of ~10 docs.
  categories: [{ keys: { slug: 1 }, options: { unique: true, name: 'uniq_category_slug' } }],
  products: [
    { keys: { slug: 1 }, options: { unique: true, name: 'uniq_product_slug' } }, // product page
    // Public catalog: approved + category, newest first; category page counts
    { keys: { status: 1, category: 1, createdAt: -1 }, options: { name: 'idx_product_status_category_created' } },
    { keys: { status: 1, createdAt: -1 }, options: { name: 'idx_product_status_created' } }, // catalog newest, admin queue
    { keys: { status: 1, 'stats.salesCount': -1, createdAt: -1 }, options: { name: 'idx_product_status_sales' } }, // best-selling, trending
    { keys: { status: 1, 'rating.avg': -1 }, options: { name: 'idx_product_status_rating' } }, // minRating filter, rating sort
    { keys: { isFeatured: 1, status: 1 }, options: { name: 'idx_product_featured' } }, // featured strip
    { keys: { sellerId: 1, status: 1, createdAt: -1 }, options: { name: 'idx_product_seller_status_created' } }, // seller products + counts
    // The one text index a collection may have: seller/admin keyword search and recommendations ($text).
    // The public catalog uses partial-word regex search instead (see listPublicProducts).
    { keys: { title: 'text', description: 'text', tags: 'text' }, options: { name: 'products_text_search' } },
  ],
  sellerApplications: [
    { keys: { status: 1, createdAt: -1 }, options: { name: 'idx_app_queue' } }, // admin queue
    { keys: { applicantId: 1 }, options: { name: 'idx_app_applicant' } }, // "my application"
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
    { keys: { buyerId: 1, createdAt: -1 }, options: { name: 'idx_order_buyer' } }, // buyer orders + dashboard
    // Seller sales, seller dashboard (verified statuses), newest sale first
    { keys: { 'items.sellerId': 1, status: 1, paidAt: -1 }, options: { name: 'idx_order_seller_status_paid' } },
    { keys: { status: 1, paidAt: -1 }, options: { name: 'idx_order_status_paid_at' } }, // admin totals, monthly sales
    { keys: { status: 1, createdAt: -1 }, options: { name: 'idx_order_status_created' } }, // admin orders filtered by status
    { keys: { createdAt: -1 }, options: { name: 'idx_order_created' } }, // admin orders, date-range stats
    { keys: { 'items.productId': 1, status: 1 }, options: { name: 'idx_order_product_status' } }, // product sales recompute
  ],
  payments: [
    {
      keys: { stripeCheckoutSessionId: 1 },
      options: {
        unique: true,
        name: 'uniq_stripe_session',
        partialFilterExpression: { stripeCheckoutSessionId: { $type: 'string' } },
      },
    },
    { keys: { orderId: 1 }, options: { name: 'idx_payment_order' } }, // order → payments
    // At most one open Checkout Session per order (same keys as above, different definition).
    {
      keys: { orderId: 1 },
      options: {
        unique: true,
        name: 'uniq_open_payment_per_order',
        partialFilterExpression: { status: 'requires_payment' },
      },
    },
    { keys: { stripePaymentIntentId: 1 }, options: { name: 'idx_payment_intent' } }, // charge.refunded, payment_failed
    { keys: { stripeEventIds: 1 }, options: { name: 'idx_payment_event_ids' } }, // duplicate webhook check
    { keys: { status: 1, createdAt: -1 }, options: { name: 'idx_payment_status_created' } }, // admin payments by status
    { keys: { needsReview: 1, createdAt: -1 }, options: { name: 'idx_payment_needs_review' } }, // review queue
    { keys: { buyerId: 1, createdAt: -1 }, options: { name: 'idx_payment_buyer' } }, // admin search by buyer
    { keys: { createdAt: -1 }, options: { name: 'idx_payment_created' } }, // admin payments, date-range stats
  ],
  stripe_events: [{ keys: { createdAt: 1 }, options: { name: 'idx_stripe_event_created' } }],
  moderation_logs: [{ keys: { targetType: 1, targetId: 1, createdAt: -1 }, options: { name: 'idx_moderation_target' } }],
  reviews: [
    // one review per purchased item (DATABASE_SCHEMA.md §6)
    { keys: { productId: 1, buyerId: 1, orderId: 1 }, options: { unique: true, name: 'uniq_review_per_purchase' } },
    // Product reviews, seller reviews, rating average recompute
    { keys: { productId: 1, status: 1, createdAt: -1 }, options: { name: 'idx_review_product' } },
    { keys: { buyerId: 1 }, options: { name: 'idx_review_buyer' } }, // "my reviews", buyer dashboard
    { keys: { status: 1, createdAt: -1 }, options: { name: 'idx_review_status' } }, // admin moderation, recent reviews
  ],
};

/**
 * Indexes created by earlier versions and now covered by a compound index
 * above (or no longer used). Reported by every run; dropped only with
 * `--drop-obsolete`.
 */
export const OBSOLETE_INDEXES = {
  users: ['idx_user_role'],
  products: ['idx_product_status_category', 'idx_product_seller', 'idx_product_sales', 'idx_product_rating', 'idx_product_status_price'],
  orders: ['idx_order_seller', 'idx_order_status'],
  payments: ['idx_payment_status'],
};

/** Comparable definition of an index: keys (or text fields), unique, partial filter. */
function signature(keys, options = {}) {
  const isText = Object.values(keys).includes('text') || keys._fts === 'text';
  const keyPart = isText
    ? `text:${Object.keys(options.weights ?? Object.fromEntries(Object.entries(keys).filter(([, v]) => v === 'text')))
        .sort()
        .join(',')}`
    : JSON.stringify(keys);
  return JSON.stringify([keyPart, Boolean(options.unique), options.partialFilterExpression ?? null]);
}

/**
 * Create every index in INDEX_SPECS. Safe to run any number of times, on an
 * empty or a live database: it only ever adds missing indexes (MongoDB builds
 * them without blocking reads/writes) and never touches documents.
 *
 * - An index with the same definition under another name (e.g. Better Auth's
 *   email index) counts as present.
 * - A different index already using one of our names is reported as a
 *   conflict and left alone.
 * - Obsolete indexes are listed; with `dropObsolete` they are dropped.
 * - `dryRun` reports what would change without changing anything.
 *
 * @param {import('mongodb').Db} [db] native driver Db (defaults to the live mongoose connection)
 * @param {{ dryRun?: boolean, dropObsolete?: boolean }} [opts]
 */
export async function ensureIndexes(db = mongoose.connection.db, { dryRun = false, dropObsolete = false } = {}) {
  if (!db) throw new Error('ensureIndexes: database not connected — call connectDB() first');
  const report = { created: [], present: [], conflicts: [], obsolete: [], dropped: [], unknown: [] };

  for (const [collectionName, specs] of Object.entries(INDEX_SPECS)) {
    const collection = db.collection(collectionName);
    let existing = [];
    try {
      existing = await collection.indexes();
    } catch (err) {
      // A collection that does not exist yet has no indexes (listIndexes → code 26)
      if (err?.code !== 26 && !/does not exist/i.test(err?.message || '')) throw err;
    }
    const bySig = new Map(existing.map((ix) => [signature(ix.key, ix), ix.name]));
    const byName = new Map(existing.map((ix) => [ix.name, ix]));

    for (const { keys, options } of specs) {
      const ref = `${collectionName}.${options.name}`;
      const sig = signature(keys, options);
      if (bySig.has(sig)) {
        report.present.push(bySig.get(sig) === options.name ? ref : `${ref} (as ${bySig.get(sig)})`);
        continue;
      }
      if (byName.has(options.name)) {
        report.conflicts.push(`${ref}: an index with this name exists with a different definition`);
        continue;
      }
      if (dryRun) {
        report.created.push(`${ref} (dry run)`);
        continue;
      }
      try {
        await collection.createIndex(keys, options);
        report.created.push(ref);
      } catch (err) {
        // 85/86: an equivalent index appeared concurrently (e.g. Better Auth) or a second text index
        if (err?.code === 85 || err?.code === 86) report.conflicts.push(`${ref}: ${err.message}`);
        // 11000: existing documents violate a unique index; nothing was changed, the data needs a look first
        else if (err?.code === 11000) report.conflicts.push(`${ref}: existing documents contain duplicates for this unique index`);
        else throw err;
      }
    }

    const wantedNames = new Set(specs.map((s) => s.options.name));
    const wantedSigs = new Set(specs.map((s) => signature(s.keys, s.options)));
    const obsoleteNames = new Set(OBSOLETE_INDEXES[collectionName] ?? []);
    for (const ix of existing) {
      if (ix.name === '_id_' || wantedNames.has(ix.name) || wantedSigs.has(signature(ix.key, ix))) continue;
      const ref = `${collectionName}.${ix.name}`;
      if (!obsoleteNames.has(ix.name)) {
        report.unknown.push(ref); // e.g. created by hand or by a library; never dropped automatically
        continue;
      }
      report.obsolete.push(ref);
      if (dropObsolete && !dryRun) {
        await collection.dropIndex(ix.name);
        report.dropped.push(ref);
      }
    }
  }
  logger.info(
    { created: report.created.length, present: report.present.length, conflicts: report.conflicts.length, obsolete: report.obsolete.length, dropped: report.dropped.length },
    dryRun ? 'Database index dry run' : 'Database indexes ensured',
  );
  return report;
}

// CLI: npm run db:indexes [-- --dry-run] [-- --drop-obsolete]
const isCLI = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  const dryRun = process.argv.includes('--dry-run');
  const dropObsolete = process.argv.includes('--drop-obsolete');
  try {
    await connectDB();
    const report = await ensureIndexes(undefined, { dryRun, dropObsolete });
    // Index names only: the connection string is never printed.
    const section = (title, list) => list.length && console.log(`${title} (${list.length}):\n  ${list.join('\n  ')}`);
    section(dryRun ? 'Would create' : 'Created', report.created);
    console.log(`Already present: ${report.present.length}`);
    section('Dropped (obsolete)', report.dropped);
    section(dropObsolete ? 'Obsolete' : 'Obsolete (run with --drop-obsolete to remove)', report.dropped.length ? [] : report.obsolete);
    section('Not managed by this script (left alone)', report.unknown);
    section('CONFLICTS (fix manually)', report.conflicts);
    await disconnectDB();
    process.exit(report.conflicts.length ? 2 : 0);
  } catch (err) {
    console.error(`Index setup failed: ${err.message}`);
    process.exit(1);
  }
}
