# Database indexes and statistics

How PixelMart's MongoDB indexes are chosen, created and maintained, and how dashboard statistics are calculated.

## Index setup in production

The index script only adds missing indexes. It never edits, deletes or reads documents, so it is safe to run on a live database, and running it twice does nothing the second time. MongoDB builds indexes without blocking reads or writes.

1. Point the script at the production database through environment variables only. Use the deployment's secret store or a local `.env` that is never committed:
   - `MONGO_URI`: the connection string. The script never prints it.
   - `MONGODB_DB_NAME`: optional; it overrides the database name in the URI.
2. Preview what would change:
   ```bash
   npm run db:indexes:check        # same as: npm run db:indexes -- --dry-run
   ```
3. Create the missing indexes:
   ```bash
   npm run db:indexes
   ```
4. Read the report:
   - **Created / Already present:** done.
   - **Obsolete:** older indexes now covered by a compound index. Remove them when convenient:
     ```bash
     npm run db:indexes -- --drop-obsolete
     ```
     Dropping an index changes no data. Check `npm run db:indexes:check` again first.
   - **Not managed by this script:** indexes created by hand or by a library (Better Auth creates its own on `users`, `sessions` and `accounts`). These are never dropped.
   - **CONFLICTS** (exit code 2): an index with one of our names but a different definition, or existing documents that break a unique index. Nothing was changed for that index. Fix the data or the index by hand, then rerun.
5. Run it after every deploy that changes `src/db/indexes.js`. Vercel does not run it, and the app does not create indexes at startup (`autoIndex` is off on every model).

Atlas users can watch the build under *Collections → Indexes* or in the Performance Advisor.

## Repairing sales counters (optional)

`products.stats.salesCount` and `revenue` (used by best-selling and trending) and `users.stats` are fast counters. The verified payment webhook increments them. Refunds now recalculate them from orders. Counters written before this change may still include refunded sales. To check and repair them:

```bash
npm run db:sync-stats -- --dry-run   # how many product counters differ; writes nothing
npm run db:sync-stats                # rebuild the counters from verified orders
```

It writes only those counter fields and leaves orders, payments and everything else untouched.

## Index list and the query each one serves

Compound indexes follow the ESR rule: **E**quality fields first, then the **S**ort field, then **R**ange fields. A compound index also serves any query on its leading fields, so no single-field index is kept when a compound index starts with that field. A test checks that no plain index is a prefix of another.

| Collection | Index | Serves |
|---|---|---|
| users | `email` unique (Better Auth may own it as `users_email_uidx`) | login, register |
| | `role, status, createdAt` | admin user list (role/status filters, newest first), last-active-admin check |
| | `createdAt` | admin list default sort, monthly new users |
| | `sellerProfile.shopSlug` unique, partial | public store URL |
| categories | `slug` unique | category lookup. The list sorted by name is ~10 documents, so another index would only cost writes. |
| products | `slug` unique | product page |
| | `status, category, createdAt` | catalog by category, category counts |
| | `status, createdAt` | catalog newest, admin moderation queue |
| | `status, stats.salesCount, createdAt` | best-selling sort, trending |
| | `status, rating.avg` | minimum-rating filter, rating sort |
| | `isFeatured, status` | featured products |
| | `sellerId, status, createdAt` | seller's products and status counts |
| | text `title, description, tags` | `$text` search for seller/admin lists and recommendations |
| sellerApplications | `status, createdAt` | admin queue |
| | `applicantId` | "my application" |
| | `shopSlug` unique, partial (pending/approved) | no two live stores with one slug |
| orders | `orderNumber` unique | order lookup |
| | `buyerId, createdAt` | buyer orders and dashboard |
| | `items.sellerId, status, paidAt` | seller sales and seller dashboard |
| | `status, paidAt` | admin totals, monthly sales |
| | `status, createdAt` | admin orders filtered by status |
| | `createdAt` | admin orders, date-range statistics |
| | `items.productId, status` | rebuilding a product's sales after a refund |
| payments | `stripeCheckoutSessionId` unique, partial | webhook → payment |
| | `orderId` | order → payment attempts |
| | `orderId` unique, partial (`requires_payment`) | at most one open checkout per order |
| | `stripePaymentIntentId` | refund and payment-failed webhooks |
| | `stripeEventIds` | duplicate webhook check |
| | `status, createdAt` | admin payments by status |
| | `needsReview, createdAt` | payments needing review |
| | `buyerId, createdAt` | admin search by buyer |
| | `createdAt` | admin payments, date-range statistics |
| reviews | `productId, buyerId, orderId` unique | one review per purchased item |
| | `productId, status, createdAt` | product reviews, seller reviews, rating average |
| | `buyerId` | "my reviews", buyer dashboard |
| | `status, createdAt` | admin moderation, recent reviews |
| stripe_events | `createdAt` | event ledger housekeeping |
| moderation_logs | `targetType, targetId, createdAt` | audit history of a review |

**Obsolete** (listed by the script, dropped only with `--drop-obsolete`): `users.idx_user_role`, `products.idx_product_status_category`, `idx_product_seller`, `idx_product_sales`, `idx_product_rating`, `idx_product_status_price`, `orders.idx_order_seller`, `idx_order_status`, `payments.idx_payment_status`. Each one is covered by a compound index above. `idx_product_status_price` is no longer used because catalog prices are filtered on the effective price (the sale price when set).

**Fixed in this version:** the old script skipped any index whose keys already existed, ignoring its options. On a database that already had `payments.idx_payment_order`, the partial unique index `uniq_open_payment_per_order` (same keys) was therefore never created. The script now compares full definitions (keys, unique, partial filter).

## Text search requirements

- MongoDB allows one text index per collection. `products_text_search` covers `title`, `description` and `tags`, and a test checks it is the only one.
- `$text` matches whole words (stemmed). It is used for seller/admin keyword search and recommendations.
- The public catalog needs partial words ("ico" → "Icon Pack"), which `$text` cannot do. It uses escaped, case-insensitive regex on the same three fields, combined with the `status`/`category` indexes to narrow the scan.

## Statistics: aggregation pipelines only

Every dashboard number comes from a MongoDB aggregation or count. JavaScript only formats the handful of grouped rows a pipeline returns; it never loads collections to add them up.

- **Verified records:** an order counts as a sale only when its status is `paid`, `fulfilled` or `partially_refunded`, which only a verified Stripe event can set. Pending, failed, cancelled and fully refunded orders count for nothing.
- **Refunds:** money is multiplied by the kept share, `1 − refundedAmount / total`. A partially refunded order keeps its units but only the money that was not refunded, and the 10% commission and 90% seller share shrink with it.

| Statistic | Where | Pipeline |
|---|---|---|
| Admin statistics, total sales | `GET /dashboard/admin` | `$facet` over users, products, orders and payments; `orders.gmv`, `grossSales`, `refundedSales`, `platformCommission`, `sellerNet` |
| Monthly sales and revenue | `monthly` (admin), `monthlyHistory` (seller) | `$group` by `$dateToString` month of `paidAt`, zero-filled |
| Seller earnings | `GET /dashboard/seller` | `$unwind` order items, `$match` the seller, `$group` gross / 10% fee / 90% net |
| Buyer purchase statistics | `GET /dashboard/buyer` | `$group` the buyer's orders by status: spent net of refunds, refunded, items |
| Average ratings | product `rating`, admin `reviews` | `$group` published reviews: `$avg` per product, distribution and average platform-wide |
| Product performance | `productPerformance` (admin), `topProducts` (seller) | `$unwind` items, `$group` per product (orders, units, revenue, commission), `$lookup` rating |
| Category distribution | `categoryDistribution` (admin) | `$group` products by category, plus sold items `$lookup`ed to their category |

`tests/dbOptimization.integration.test.js` checks that the hot queries use the intended indexes (no `COLLSCAN`). It also checks that the pipelines match a direct recalculation, that refunds move every figure, and that the index script and the repair script behave as described.
