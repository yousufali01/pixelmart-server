# PixelMart — Database Schema (MongoDB / Mongoose)

> Status: PLANNING ONLY · ⚠️ OFFICIAL SCHEMA NOT AVAILABLE — SEE FLAG BELOW

---

## 🚩 FLAG: Six Business Collection Requirement

**The official assignment schema was not found.** No assignment brief exists in `D:\Projects`, and the client planning docs (`pixelmart-client/ROUTE_STRUCTURE.md`, `FRONTEND_ARCHITECTURE.md`) define only the UI contract — **they do not list the six collections**. The official names/fields are **unknown**. The sets below are proposals, not the official schema.

**Why `categories` matters:** the client has an admin page `/dashboard/admin/categories` (CRUD tags/categories), so a plain enum is insufficient — `categories` needs a collection. Whether it counts among the six is the key unknown.

### Set 1 — primary proposal (multi-vendor emphasis)

| # | Collection | Rationale |
|---|---|---|
| 1 | `users` | one identity, role-driven; aligns with Better Auth `user` |
| 2 | `products` | standard marketplace term |
| 3 | `sellerApplications` | own lifecycle/history (pending→approved/rejected); used by both register-as-seller and `/become-seller` |
| 4 | `orders` | items embedded (digital goods, no shipping) |
| 5 | `payments` | Stripe events, idempotency, refunds |
| 6 | `reviews` | moderation, per-buyer uniqueness |

`categories` = **supporting (non-business)** collection, seeded + admin-editable.

### Set 2 — equally plausible (classic commerce six)

`users · categories · products · orders · payments · reviews` — with the seller application **embedded** as `users.sellerApplication { status, ... }`.

**Phase 0 must resolve:** Set 1 vs Set 2; whether `downloads`/`carts` appear in the official six; whether auth tables count toward the total. Contingency mappings in §7.

### Non-business collections (auth/system)

- Better Auth infra: `sessions`, `accounts`, `verification` (and `users` — see §1).
- Set 1 only: `categories`.
- Optional/env-gated: `recommendationEvents` (disable if all collections count).
- **Flagged, no placement yet:** `coupons`, `platformSettings`, payout records — see roadmap Phase 0.

---

## 1. `users` (shared with Better Auth `user`)

Extended Better Auth user + marketplace fields. One document per person.

```js
{
  _id, name, email (unique), image, emailVerified (bool),
  role: 'buyer' | 'seller' | 'admin',          // RBAC source
  status: 'active' | 'suspended',
  sellerProfile: {                              // present when role='seller'
    shopName, shopSlug (unique), bio, logoUrl,
    bannerUrl, links: [String],                // store page (client /dashboard/seller/store)
    website, payoutEmail, approvedAt
  },
  stats: { totalSpent, totalOrders, totalSold }, // denormalized counters (optional)
  createdAt, updatedAt
}
```
**Indexes:** `email` unique; `role`; `sellerProfile.shopSlug` unique (sparse).
**Note:** Better Auth manages `sessions`/`accounts`/`verification` referencing this `_id`. Role escalation only via admin or approved application.

---

## 2. `products`

```js
{
  _id,
  sellerId: ObjectId → users,                  // owner
  title, slug (unique),
  description,                                 // rich text / markdown
  category: 'ui-kit' | 'template' | '3d' | 'icon' | 'code' | 'design-system',
  tags: [String],                              // text index
  price: Number (cents-safe, e.g. 49.99), currency: 'USD',
  salePrice: Number | null,
  thumbnailUrl, galleryUrls: [String],
  files: [{ fileName, storageKey, sizeBytes }],// digital assets (seller upload)
  previewUrl: String | null,                   // public sample file
  version: String, changelog: String,
  status: 'draft' | 'pending_review' | 'approved' | 'rejected',
  moderation: { reviewedBy: ObjectId, reviewedAt, reason },
  stats: { salesCount, viewCount, revenue },
  rating: { avg: Number, count: Number },      // denormalized from reviews
  isFeatured: bool, isTrending: bool,
  createdAt, updatedAt
}
```
**Indexes:** `slug` unique; `status + category`; `sellerId`; `tags` (text, with title/description); `stats.salesCount` (trending); `isFeatured + status`; `rating.avg`.

---

## 3. `sellerApplications`

```js
{
  _id,
  applicantId: ObjectId → users,               // must be role='buyer' at submit time
  shopName, shopSlug, bio, category, portfolioUrls: [String],  // = client application form fields
  idDocumentUrl: String | null,                 // if assignment requires KYC
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn',
  adminNote: String,
  reviewedBy: ObjectId, reviewedAt: Date,
  createdAt, updatedAt
}
```
**Indexes:** `status + createdAt` (admin queue); `applicantId`; unique partial `shopSlug` among pending+approved.
**Flow:** approve → set `users.role='seller'`, fill `users.sellerProfile`, atomically (transaction).

---

## 4. `orders`

```js
{
  _id, orderNumber: String (unique, human-readable),
  buyerId: ObjectId → users,
  items: [{
    productId: ObjectId, sellerId: ObjectId,  // snapshot refs
    title, thumbnailUrl,                      // snapshot (product may change)
    unitPrice, quantity: 1,                   // digital goods
    sellerShare: Number,                      // 90% of line total
    platformFee: Number,                      // 10% of line total
    fileKeys: [String],                       // entitlement snapshot
    status: 'paid' | 'fulfilled' | 'refunded'
  }],
  subtotal, platformFee, total, currency,
  status: 'pending' | 'paid' | 'failed' | 'cancelled' | 'refunded' | 'partially_refunded',
  paymentId: ObjectId → payments,
  downloads: [{                               // entitlement ledger (if no `downloads` collection)
    itemId, tokenVersion: Number,             // bump = revoke all issued links
    maxDownloads: Number, usedCount: Number,
    lastDownloadedAt
  }],
  billingDetails: { name, email, country },
  createdAt, updatedAt
}
```
**Indexes:** `buyerId + createdAt`; `items.sellerId` (seller dashboards); `status`; `orderNumber` unique.
**Transactions:** order created `pending`; webhook flips to `paid` and increments `products.stats` + `users.stats` once (idempotent guard on `status`).

---

## 5. `payments`

```js
{
  _id,
  orderId: ObjectId → orders,
  buyerId: ObjectId → users,
  provider: 'stripe',
  stripeCheckoutSessionId (unique), stripePaymentIntentId,
  amount, currency, status: 'requires_payment' | 'succeeded' | 'failed' | 'refunded',
  commission: Number,                         // 10% platform share
  stripeEventIds: [String],                   // processed webhook ids (idempotency)
  refund: { amount, reason, refundedAt },
  rawEvents: [{ type, receivedAt }],          // audit trail (bounded, last N)
  createdAt, updatedAt
}
```
**Indexes:** `orderId`; `stripeCheckoutSessionId` unique; `status`.
**Note:** one payment doc per checkout attempt; retries create new docs linked to same order only if prior attempt failed.

---

## 6. `reviews`

```js
{
  _id,
  productId: ObjectId → products,
  buyerId: ObjectId → users,
  orderId: ObjectId → orders,                 // proof of purchase (verified buyer)
  rating: 1..5 (int), title, comment,
  reply: { text, by: ObjectId, at: Date } | null,   // optional seller reply
  status: 'published' | 'hidden',             // admin moderation
  createdAt, updatedAt
}
```
**Indexes:** unique compound `{productId, buyerId, orderId}` (one review per purchase); `productId + status + createdAt`; `buyerId`.
**Side effects:** on publish/update → recompute `products.rating.{avg,count}`.

---

## Auth infra collections (Better Auth — not business)

- `sessions`: Better Auth sessions (cookie-based), TTL index on `expiresAt`.
- `accounts`: provider links (credentials, google), holds password hash for email/password.
- `verification`: email/OAuth verification tokens, TTL.
- `users`: created above; Better Auth core fields preserved, marketplace fields added.

---

## Optional non-business collection

- `recommendationEvents`: `{ query, strategy, resultsIds: [], userId?, createdAt }` — TTL 30 days. **Skip if the assignment counts every collection.**

---

## 7. Contingency Mappings (if official six differ)

| If official includes… | Adjustment |
|---|---|
| `downloads` as a business collection | move `orders.items.fileKeys` + `orders.downloads` into a `downloads` collection: `{orderId, itemId, buyerId, tokenVersion, usedCount, expiresAt}` → still 6: users, products, orders, payments, reviews, downloads (drop `sellerApplications`, embed application as `users.sellerApplication {status,...}`) |
| `carts` | server-side cart: `{userId, items:[{productId, qty}], updatedAt}`; drop `payments` → embed `payment` subdoc in `orders` |
| `shops` separate from `users` | `users` (identity) + `shops` (profile); move `sellerApplications` into `users.sellerApplication` subdoc |
| `categories` as a business collection | **Switch to Set 2** (see flag): add `categories` collection, embed application as `users.sellerApplication` subdoc — same fields, no other redesign |

---

## 8. Client Contract (source: `pixelmart-client/` planning docs)

Requirements the schema must satisfy:

- **Explore params:** `?q=&category=&min=&max=&sort=newest|price-asc|price-desc|popular&page=` + rating filter → drives product indexes/filters (§2).
- **Register:** role choice Buyer/Seller → redirect to `/dashboard/{buyer|seller|admin}`; login demo-account helper → seed admin/seller/buyer accounts (roadmap Phase 7).
- **Store profile:** banner, bio, links (client `/dashboard/seller/store`) → `sellerProfile` (§1); application form adds `category` (§3).
- **Buyer:** orders + receipts, re-download library, review write/manage → `orders.downloads` (§4), `reviews` (§6).
- **Seller:** 90% earnings breakdown + sales trend → aggregates over `orders`/`payments` (payout records **flagged**, none assigned).
- **Admin:** product moderation notes, application approve/reject, user ban/unban, refunds, categories CRUD, review moderation, platform settings (**flagged** — revenue share fixed at 10% per assignment).
- **Checkout UI:** `OrderSummary`, Stripe Elements, `CouponRow` — coupons **flagged**, no collection assigned.

## 9. Data-Integrity Rules

1. Prices are **server-calculated**; client price fields ignored.
2. Money stored as numbers with fixed currency `USD` (or integer cents — decide at implementation; document choice).
3. All status transitions are whitelisted per role (service layer).
4. Snapshot fields on orders (title, price, fileKeys) — later product edits never alter past orders.
5. Denormalized counters (`rating`, `salesCount`, `stats`) updated in the same transaction where possible.
6. Unbounded arrays avoided: `rawEvents` capped, `tags`/`galleryUrls` length-limited by validators.
