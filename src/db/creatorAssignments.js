import { pathToFileURL } from 'node:url';
import { connectDB, disconnectDB } from '../config/db.js';
import { Product } from '../models/Product.js';
import { User } from '../models/User.js';

/**
 * Give two seeded studios that had no listings their matching products, using the
 * normal `products.sellerId` relationship. Nothing is created or copied, and past
 * order lines keep the seller who made the sale.
 *
 *   npm run db:assign-creators              dry run
 *   npm run db:assign-creators -- --apply   write
 *   npm run db:assign-creators -- --revert  give the products back
 */
export const ASSIGNMENTS = [
  { slug: 'tailwind-theme-builder', from: 'pixelforge', to: 'gridline-studio' },
  { slug: 'pulse-analytics-dashboard', from: 'novatemplates', to: 'gridline-studio' },
  { slug: 'micromotion-lottie-pack', from: 'lumencraft', to: 'motionforge' },
  { slug: 'framer-physics-presets', from: 'novatemplates', to: 'motionforge' },
];

async function sellerId(shopSlug) {
  // sellerProfile is stored as an object or a JSON string, depending on who wrote it.
  const sellers = await User.find({ role: 'seller' }, { sellerProfile: 1 }).lean();
  const found = sellers.find((s) => {
    const profile = typeof s.sellerProfile === 'string' ? JSON.parse(s.sellerProfile) : s.sellerProfile;
    return profile?.shopSlug === shopSlug;
  });
  return found?._id ?? null;
}

export async function assignCreatorProducts({ apply = false, revert = false } = {}) {
  const report = { total: ASSIGNMENTS.length, changed: [], skipped: [] };
  for (const { slug, from, to } of ASSIGNMENTS) {
    const [current, next] = await Promise.all([sellerId(revert ? to : from), sellerId(revert ? from : to)]);
    const filter = { slug, sellerId: current };
    if (!current || !next || !(await Product.exists(filter))) {
      report.skipped.push(slug);
      continue;
    }
    if (apply || revert) await Product.updateOne(filter, { $set: { sellerId: next } });
    report.changed.push(slug);
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes('--apply');
  const revert = process.argv.includes('--revert');
  try {
    await connectDB();
    const r = await assignCreatorProducts({ apply, revert });
    console.log(`${apply || revert ? 'Moved' : 'Dry run: would move'} ${r.changed.length} of ${r.total}: ${r.changed.join(', ') || 'none'}. Skipped: ${r.skipped.join(', ') || 'none'}.`);
    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error(`Creator assignment failed: ${err.message}`);
    process.exit(1);
  }
}
