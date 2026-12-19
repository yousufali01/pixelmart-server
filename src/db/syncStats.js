import { pathToFileURL } from 'node:url';
import { connectDB, disconnectDB } from '../config/db.js';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { User } from '../models/User.js';
import { syncProductSalesStats, syncUserSalesStats } from '../services/salesStatsService.js';

/**
 * Rebuild the denormalised sales counters (products.stats.salesCount/revenue,
 * users.stats.totalOrders/totalSpent/totalSold) from verified orders, net of
 * refunds. Only those counter fields are written; orders, payments and every
 * other field are left untouched. `--dry-run` reports how many counters differ.
 *
 *   npm run db:sync-stats -- --dry-run
 *   npm run db:sync-stats
 */
export async function syncAllSalesStats({ dryRun = false, batchSize = 500 } = {}) {
  const report = { products: 0, productsChanged: 0, buyers: 0, sellers: 0 };

  const productIds = await Product.distinct('_id');
  report.products = productIds.length;
  if (dryRun) {
    const truth = await Order.aggregate([
      { $match: { status: { $in: ['paid', 'fulfilled', 'partially_refunded'] } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.productId', salesCount: { $sum: '$items.quantity' } } },
    ]);
    const byId = new Map(truth.map((t) => [String(t._id), t.salesCount]));
    const current = await Product.find({}, { 'stats.salesCount': 1 }).lean();
    report.productsChanged = current.filter((p) => (p.stats?.salesCount ?? 0) !== (byId.get(String(p._id)) ?? 0)).length;
    return report;
  }
  for (let i = 0; i < productIds.length; i += batchSize) {
    await syncProductSalesStats(productIds.slice(i, i + batchSize));
  }

  const buyerIds = await Order.distinct('buyerId');
  const sellerIds = await User.distinct('_id', { role: 'seller' });
  report.buyers = buyerIds.length;
  report.sellers = sellerIds.length;
  for (let i = 0; i < buyerIds.length; i += batchSize) await syncUserSalesStats({ buyerIds: buyerIds.slice(i, i + batchSize) });
  for (let i = 0; i < sellerIds.length; i += batchSize) await syncUserSalesStats({ sellerIds: sellerIds.slice(i, i + batchSize) });
  return report;
}

const isCLI = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCLI) {
  const dryRun = process.argv.includes('--dry-run');
  try {
    await connectDB();
    const report = await syncAllSalesStats({ dryRun });
    console.log(dryRun ? `Dry run: ${report.productsChanged} of ${report.products} product sales counters differ from verified orders.` : `Rebuilt counters for ${report.products} products, ${report.buyers} buyers, ${report.sellers} sellers.`);
    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error(`Stats sync failed: ${err.message}`);
    process.exit(1);
  }
}
