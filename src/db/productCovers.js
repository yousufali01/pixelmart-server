import { pathToFileURL } from 'node:url';
import { connectDB, disconnectDB } from '../config/db.js';
import { Product } from '../models/Product.js';
import covers from './productCovers.json' with { type: 'json' };

/**
 * Point products whose stock photo did not match them at their own cover art
 * (pixelmart-client/public/product-covers). Writes `thumbnailUrl` only.
 *
 *   npm run db:product-covers              dry run
 *   npm run db:product-covers -- --apply   write (after the client is deployed)
 *   npm run db:product-covers -- --revert  restore the previous URLs
 *
 * A product is changed only when its image is still the one that was audited, so
 * an image a seller has since replaced is kept. `--apply` also refuses to save a
 * URL that does not answer with an image.
 */
const BASE = (process.env.PRODUCT_COVER_BASE_URL || 'https://pixelmartclient.vercel.app').replace(/\/+$/, '');

async function isImage(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    return res.ok && (res.headers.get('content-type') || '').startsWith('image/');
  } catch {
    return false;
  }
}

export async function applyProductCovers({ apply = false, revert = false, check = isImage } = {}) {
  const report = { total: covers.length, changed: 0, skipped: 0, unreachable: 0 };
  for (const { id, file, previousUrl } of covers) {
    const coverUrl = `${BASE}/product-covers/${file}`;
    const from = revert ? coverUrl : previousUrl;
    const to = revert ? previousUrl : coverUrl;
    const doc = await Product.findById(id, { thumbnailUrl: 1 }).lean();
    if (!doc || (doc.thumbnailUrl || '') !== from) {
      report.skipped += 1;
      continue;
    }
    if (apply && !revert && !(await check(coverUrl))) {
      report.unreachable += 1;
      continue;
    }
    if (apply || revert) await Product.updateOne({ _id: id, thumbnailUrl: from }, { $set: { thumbnailUrl: to } });
    report.changed += 1;
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes('--apply');
  const revert = process.argv.includes('--revert');
  try {
    await connectDB();
    const r = await applyProductCovers({ apply, revert });
    console.log(`${apply || revert ? 'Updated' : 'Dry run: would update'} ${r.changed} of ${r.total}; skipped ${r.skipped} (image already changed); ${r.unreachable} cover URL(s) not reachable yet.`);
    await disconnectDB();
    process.exit(r.unreachable ? 2 : 0);
  } catch (err) {
    console.error(`Cover update failed: ${err.message}`);
    process.exit(1);
  }
}
