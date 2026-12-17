import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { hashPassword } from 'better-auth/crypto';
import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { CATEGORIES, DEMO_USERS, DEMO_PASSWORD, SEED_PRODUCTS } from './data.js';
import { logger } from '../utils/logger.js';

/**
 * Idempotent database seed for PixelMart (`pixelmart` database).
 *   npm run seed         — insert missing records only; never deletes or overwrites existing users/orders/payments.
 *   npm run seed:reset   — resets seeded dev collections (refused in production).
 */
export async function seed({ reset = false } = {}) {
  if (reset && env.NODE_ENV === 'production') {
    throw new Error('Refusing to reset seeded collections in production');
  }
  const db = mongoose.connection.db;
  if (!db) throw new Error('seed: database not connected — call connectDB() first');

  const summary = {
    categories: { inserted: 0, skipped: 0, total: 0 },
    users: { inserted: 0, skipped: 0, total: 0 },
    accounts: { inserted: 0, skipped: 0, total: 0 },
    products: { inserted: 0, skipped: 0, total: 0 },
    orders: { inserted: 0, skipped: 0, total: 0 },
    payments: { inserted: 0, skipped: 0, total: 0 },
    reviews: { inserted: 0, skipped: 0, total: 0 },
    sellerApplications: { inserted: 0, skipped: 0, total: 0 },
    adminSetup: false,
    reset,
  };

  if (reset) {
    await Promise.all([
      db.collection('categories').deleteMany({}),
      db.collection('products').deleteMany({}),
      db.collection('orders').deleteMany({}),
      db.collection('payments').deleteMany({}),
      db.collection('reviews').deleteMany({}),
      db.collection('sellerApplications').deleteMany({}),
    ]);
  }

  // 1. Categories (10)
  for (const category of CATEGORIES) {
    const { matchedCount } = await db.collection('categories').updateOne(
      { slug: category.slug },
      {
        $setOnInsert: {
          name: category.name,
          slug: category.slug,
          description: category.description,
          productCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.categories.inserted += 1;
    else summary.categories.skipped += 1;
  }

  // 2. Users + Credential Accounts (preserve existing users & passwords)
  for (const user of DEMO_USERS) {
    const { matchedCount } = await db.collection('users').updateOne(
      { email: user.email },
      {
        $setOnInsert: {
          name: user.name,
          email: user.email,
          role: user.role,
          status: user.status,
          emailVerified: user.emailVerified,
          ...(user.sellerProfile ? { sellerProfile: user.sellerProfile } : {}),
          stats: user.stats,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.users.inserted += 1;
    else summary.users.skipped += 1;

    const userDoc = await db.collection('users').findOne({ email: user.email });
    if (!userDoc) continue;
    const existingAcc = await db.collection('accounts').findOne({
      userId: userDoc._id,
      providerId: 'credential',
    });
    if (existingAcc) {
      summary.accounts.skipped += 1;
    } else {
      await db.collection('accounts').updateOne(
        { userId: userDoc._id, providerId: 'credential' },
        {
          $setOnInsert: {
            accountId: String(userDoc._id),
            password: await hashPassword(DEMO_PASSWORD),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );
      summary.accounts.inserted += 1;
    }
  }

  // Optional env-configured Admin setup
  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    const adminEmail = env.ADMIN_EMAIL.trim().toLowerCase();
    await db.collection('users').updateOne(
      { email: adminEmail },
      {
        $set: { role: 'admin', status: 'active', emailVerified: true, updatedAt: new Date() },
        $setOnInsert: {
          name: env.ADMIN_NAME || 'PixelMart Admin',
          stats: { totalSpent: 0, totalOrders: 0, totalSold: 0 },
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
    const adminDoc = await db.collection('users').findOne({ email: adminEmail });
    if (adminDoc) {
      const existingCred = await db.collection('accounts').findOne({
        userId: adminDoc._id,
        providerId: 'credential',
      });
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

  // 3. Products (48)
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
          files: [
            {
              fileName: `${prod.slug}-v${prod.version}.zip`,
              storageKey: `seed/${prod.slug}-v${prod.version}.zip`,
              sizeBytes: 4_850_000,
              mimeType: 'application/zip',
            },
          ],
          previewUrl: null,
          version: prod.version,
          changelog: 'Initial release',
          status: prod.status,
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
    if (matchedCount === 0) summary.products.inserted += 1;
    else summary.products.skipped += 1;
  }

  // Update category productCount from approved products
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

  // 4. Orders (12) + Test/Pending Payments (12) — never mark payments as genuinely paid
  const buyers = await db
    .collection('users')
    .find({ email: { $in: ['buyer@pixelmart.dev', 'buyer2@pixelmart.dev', 'buyer3@pixelmart.dev', 'buyer4@pixelmart.dev'] } })
    .toArray();
  const approvedProducts = await db
    .collection('products')
    .find({ status: 'approved' })
    .limit(16)
    .toArray();

  const orderStatuses = [
    'pending', 'pending', 'pending', 'pending',
    'pending', 'pending', 'cancelled', 'failed',
    'pending', 'pending', 'cancelled', 'pending',
  ];

  const seededOrderDocs = [];
  if (buyers.length > 0 && approvedProducts.length >= 12) {
    for (let i = 0; i < 12; i += 1) {
      const orderNumber = `PM-SEED-${1001 + i}`;
      const buyer = buyers[i % buyers.length];
      const prod = approvedProducts[i % approvedProducts.length];
      const unitPrice = Number(prod.salePrice ?? prod.price);
      const quantity = 1;
      const lineTotal = Number((unitPrice * quantity).toFixed(2));
      const platformFee = Number((lineTotal * 0.1).toFixed(2));
      const sellerShare = Number((lineTotal - platformFee).toFixed(2));
      const itemId = new mongoose.Types.ObjectId();
      const orderStatus = orderStatuses[i];

      const { matchedCount } = await db.collection('orders').updateOne(
        { orderNumber },
        {
          $setOnInsert: {
            orderNumber,
            buyerId: buyer._id,
            items: [
              {
                _id: itemId,
                productId: prod._id,
                sellerId: prod.sellerId,
                title: prod.title,
                slug: prod.slug,
                thumbnailUrl: prod.thumbnailUrl || '',
                unitPrice,
                quantity,
                lineTotal,
                platformFee,
                sellerShare,
                fileKeys: prod.files || [],
                status: 'pending',
              },
            ],
            subtotal: lineTotal,
            platformFee,
            sellerNet: sellerShare,
            total: lineTotal,
            currency: 'USD',
            status: orderStatus,
            paymentId: null,
            downloads: [
              {
                itemId,
                productId: prod._id,
                tokenVersion: 1,
                maxDownloads: 20,
                usedCount: 0,
                lastDownloadedAt: null,
                revoked: false,
              },
            ],
            billingDetails: {
              name: buyer.name,
              email: buyer.email,
              country: 'US',
            },
            paidAt: null,
            createdAt: new Date(Date.now() - (12 - i) * 86_400_000),
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );

      if (matchedCount === 0) summary.orders.inserted += 1;
      else summary.orders.skipped += 1;

      const orderDoc = await db.collection('orders').findOne({ orderNumber });
      if (orderDoc) {
        seededOrderDocs.push({ orderDoc, buyer, prod });

        // Consistent test/pending/unpaid payment record (never 'succeeded')
        const checkoutSessionId = `cs_test_seed_${1001 + i}`;
        const payStatus = orderStatus === 'failed' ? 'failed' : 'requires_payment';
        const payRes = await db.collection('payments').updateOne(
          { stripeCheckoutSessionId: checkoutSessionId },
          {
            $setOnInsert: {
              orderId: orderDoc._id,
              buyerId: buyer._id,
              provider: 'stripe',
              stripeCheckoutSessionId: checkoutSessionId,
              stripePaymentIntentId: null,
              amount: orderDoc.total,
              currency: 'USD',
              status: payStatus,
              commission: orderDoc.platformFee,
              stripeEventIds: [`evt_test_seed_${1001 + i}`],
              refund: null,
              rawEvents: [
                {
                  eventId: `evt_test_seed_${1001 + i}`,
                  type: 'checkout.session.created',
                  receivedAt: new Date(),
                },
              ],
              createdAt: orderDoc.createdAt,
              updatedAt: new Date(),
            },
          },
          { upsert: true },
        );
        if (payRes.matchedCount === 0) summary.payments.inserted += 1;
        else summary.payments.skipped += 1;

        const paymentDoc = await db.collection('payments').findOne({ stripeCheckoutSessionId: checkoutSessionId });
        if (paymentDoc && !orderDoc.paymentId) {
          await db.collection('orders').updateOne({ _id: orderDoc._id }, { $set: { paymentId: paymentDoc._id } });
        }
      }
    }
  }

  // 5. Reviews (18) linked to valid users, products, and orders
  const reviewTexts = [
    ['Clean architecture & tokens', 'Saved our team weeks of setup. Everything is well-typed and easy to customize.'],
    ['Great Figma organization', 'Auto-layout and variables work seamlessly across light and dark themes.'],
    ['Production ready out of the box', 'Deployed cleanly on Vercel with zero build issues.'],
    ['Awesome documentation', 'Clear folder structure and helpful comments throughout the codebase.'],
    ['Sharp 3D renders', 'High-resolution transparent PNGs look crisp on retina displays.'],
    ['Solid value for the price', 'Well-crafted components and responsive layouts on mobile and desktop.'],
  ];

  for (let i = 0; i < 18 && seededOrderDocs.length > 0; i += 1) {
    const pair = seededOrderDocs[i % seededOrderDocs.length];
    const prod = approvedProducts[(i + 2) % approvedProducts.length];
    const [title, comment] = reviewTexts[i % reviewTexts.length];
    const rating = i % 5 === 0 ? 4 : 5;
    const status = i === 17 ? 'hidden' : 'published';

    const { matchedCount } = await db.collection('reviews').updateOne(
      { productId: prod._id, buyerId: pair.buyer._id, orderId: pair.orderDoc._id },
      {
        $setOnInsert: {
          productId: prod._id,
          buyerId: pair.buyer._id,
          orderId: pair.orderDoc._id,
          rating,
          title,
          comment,
          reply: null,
          status,
          createdAt: new Date(Date.now() - (18 - i) * 43_200_000),
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.reviews.inserted += 1;
    else summary.reviews.skipped += 1;
  }

  // 6. Seller Applications (4)
  const adminUser = await db.collection('users').findOne({ role: 'admin' });
  const appSpecs = [
    {
      email: 'buyer2@pixelmart.dev',
      shopName: 'Gridline Studio',
      shopSlug: 'gridline-studio',
      bio: 'Crafting modular Tailwind & React dashboard kits for SaaS founders.',
      category: 'ui-kits',
      portfolioUrls: ['https://gridline.example'],
      status: 'pending',
    },
    {
      email: 'buyer3@pixelmart.dev',
      shopName: 'MotionForge',
      shopSlug: 'motionforge',
      bio: 'Interactive Lottie animations and Framer Motion component packs.',
      category: 'motion-assets',
      portfolioUrls: ['https://motionforge.example'],
      status: 'pending',
    },
    {
      email: 'seller3@pixelmart.dev',
      shopName: 'Lumen Craft',
      shopSlug: 'lumencraft',
      bio: '3D icons, motion packs, and variable typography for product teams.',
      category: '3d-icons',
      portfolioUrls: ['https://lumencraft.example'],
      status: 'approved',
    },
    {
      email: 'buyer4@pixelmart.dev',
      shopName: 'DraftBox Labs',
      shopSlug: 'draftbox-labs',
      bio: 'Experimental starter templates (needs more portfolio samples).',
      category: 'code-templates',
      portfolioUrls: ['https://draftbox.example'],
      status: 'rejected',
    },
  ];

  for (const app of appSpecs) {
    const applicant = await db.collection('users').findOne({ email: app.email });
    if (!applicant) continue;
    const { matchedCount } = await db.collection('sellerApplications').updateOne(
      { shopSlug: app.shopSlug },
      {
        $setOnInsert: {
          applicantId: applicant._id,
          shopName: app.shopName,
          shopSlug: app.shopSlug,
          bio: app.bio,
          category: app.category,
          portfolioUrls: app.portfolioUrls,
          idDocumentUrl: null,
          status: app.status,
          adminNote: app.status === 'rejected' ? 'Please attach two live demo links.' : '',
          reviewedBy: app.status === 'pending' ? null : (adminUser?._id ?? null),
          reviewedAt: app.status === 'pending' ? null : new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (matchedCount === 0) summary.sellerApplications.inserted += 1;
    else summary.sellerApplications.skipped += 1;
  }

  // Final collection totals
  summary.categories.total = await db.collection('categories').countDocuments();
  summary.users.total = await db.collection('users').countDocuments();
  summary.accounts.total = await db.collection('accounts').countDocuments();
  summary.products.total = await db.collection('products').countDocuments();
  summary.orders.total = await db.collection('orders').countDocuments();
  summary.payments.total = await db.collection('payments').countDocuments();
  summary.reviews.total = await db.collection('reviews').countDocuments();
  summary.sellerApplications.total = await db.collection('sellerApplications').countDocuments();

  logger.info(summary, 'Seed complete');
  return summary;
}

const isCLI = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  const reset = process.argv.includes('--reset');
  try {
    await connectDB();
    const result = await seed({ reset });
    console.log(JSON.stringify(result, null, 2));
    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error(`Seed failed: ${err.message}`);
    process.exit(1);
  }
}
