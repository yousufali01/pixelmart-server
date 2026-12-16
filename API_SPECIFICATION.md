# PixelMart — API Specification (v1)

> Status: PLANNING ONLY · Base URL: `/api/v1` · Better Auth at `/api/auth/*`, JWT Bearer for business routes
> Client contract: params & flows aligned with `pixelmart-client/ROUTE_STRUCTURE.md` + `FRONTEND_ARCHITECTURE.md`.
> 🚩 Endpoint set is a **proposal** — official assignment requirements unverified (see `DATABASE_SCHEMA.md` flag).

---

## Conventions

- **Response envelope:** `{ "success": true, "data": ..., "meta"?: {...} }` / `{ "success": false, "message": "...", "errors"?: [...] }`
- **Auth header:** `Authorization: Bearer <access_jwt>` (payload: `sub`, `role`)
- **List params (client contract):** `?q=&category=&min=&max=&minRating=&sort=newest|price-asc|price-desc|popular&page=&limit=` (limit ≤ 50) → `meta: { page, limit, total, totalPages }`
- **Errors:** 400 validation · 401 unauthenticated · 403 role/ownership · 404 · 409 · 429 · 500
- **Roles:** `public`, `buyer`, `seller`, `admin`

---

## 1. Authentication (Better Auth + wrapper)

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/api/auth/sign-up/email` | public | Registration with **role choice** (Buyer/Seller, client `/register` step 2); default role `buyer` |
| POST | `/api/auth/sign-in/email` | public | Login → wrapper returns `{ accessToken, user }` |
| POST | `/api/auth/sign-out` | auth | Invalidate session |
| GET | `/api/auth/get-session` | auth | Current Better Auth session |
| GET | `/v1/auth/me` | auth | Profile + role from JWT |
| POST | `/v1/auth/refresh` | refresh | New access JWT |

> Role-choice mapping (choose Seller at signup): either `role='seller'` + `sellerProfile.status='pending'`, or `role='buyer'` + auto-created `sellerApplications` record — **flagged, resolve in Phase 0**; final `role='seller'` publishing rights only after admin approval in both variants.

---

## 2. Products (public catalog)

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/products` | public | Approved products; filters `q, category, min, max, minRating, sort, page` |
| GET | `/v1/products/featured` | public | Homepage featured grid |
| GET | `/v1/products/trending` | public | Top by `stats.salesCount` |
| GET | `/v1/products/:slug` | public | Detail + seller profile + rating (client `generateMetadata`) |
| GET | `/v1/products/:id/reviews` | public | Published reviews, paginated |
| GET | `/v1/products/:id/preview` | public | Short-lived signed preview URL |

### Seller catalog & store

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/seller/products` | seller | Own products, all statuses |
| POST | `/v1/seller/products` | seller | Create (multipart: media + files) → `pending_review` |
| PATCH | `/v1/seller/products/:id` | seller | Update own (whitelisted fields) |
| DELETE | `/v1/seller/products/:id` | seller | Archive own product |
| POST | `/v1/seller/products/:id/submit` | seller | `draft → pending_review` |
| GET | `/v1/seller/store` | seller | Store profile (banner, bio, links, stats) |
| PATCH | `/v1/seller/store` | seller | Update store profile |

### Admin moderation

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/admin/products` | admin | All statuses, filter `status` |
| POST | `/v1/admin/products/:id/approve` | admin | → `approved` |
| POST | `/v1/admin/products/:id/reject` | admin | `{ reason }` (shown to seller) |
| PATCH | `/v1/admin/products/:id/feature` | admin | Toggle `isFeatured` |

---

## 3. Categories

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/categories` | public | List for filter chips (`name, slug, productCount`) |
| POST | `/v1/admin/categories` | admin | Create |
| PATCH | `/v1/admin/categories/:id` | admin | Update name/slug/description |
| DELETE | `/v1/admin/categories/:id` | admin | Reject if products reference it |

> Placement (`categories` as one of the six vs. supporting collection) is **flagged** in `DATABASE_SCHEMA.md`.

---

## 4. Seller Applications

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/v1/seller-applications` | auth | Form: storeName, bio, category, portfolio links → `pending` |
| GET | `/v1/seller-applications/me` | auth | Own status (client pending/approved states) |
| GET | `/v1/seller-applications` | admin | Queue, filter, paginate |
| POST | `/v1/seller-applications/:id/approve` | admin | → `role='seller'` + `sellerProfile` (transaction) |
| POST | `/v1/seller-applications/:id/reject` | admin | `{ note }` |

---

## 5. Orders

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/v1/orders` | buyer | From cart payload `[{productId, qty}]` — server re-priced → `pending` |
| GET | `/v1/orders` | buyer | History + receipts (client `/dashboard/buyer/orders`) |
| GET | `/v1/orders/:id` | owner/buyer/admin | Detail |
| GET | `/v1/seller/orders` | seller | Orders containing own items |
| PATCH | `/v1/seller/orders/:orderId/items/:itemId` | seller | `paid → fulfilled` |

---

## 6. Payments (Stripe)

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/v1/payments/checkout` | buyer | `{ orderId }` → Stripe Checkout Session → `{ url }` |
| POST | `/v1/payments/webhook` | Stripe | Raw body, signature-verified, idempotent |
| GET | `/v1/payments/:id` | buyer/admin | Payment record |
| POST | `/v1/admin/payments/:id/refund` | admin | Full/partial refund (client admin orders page) |

**Webhook effects:** order `pending → paid`; 10% platform commission / 90% seller share persisted; counters; download entitlements.
**Coupons:** client checkout has `CouponRow` — **flagged** (no collection assigned; hide or add non-business `coupons` after Phase 0 confirmation).

---

## 7. Downloads

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/downloads` | buyer | Entitlement library (client `/dashboard/buyer/downloads`) |
| POST | `/v1/downloads/:orderId/:itemId` | owner | Mint signed token → `{ downloadUrl, expiresAt }` (TTL 5–15 min) |
| GET | `/download/:token` | signed token | Verify → stream/redirect; 403 expired/foreign/revoked |

---

## 8. Reviews

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/v1/products/:id/reviews` | buyer | Requires paid order; one per item; updates product rating |
| GET | `/v1/reviews/mine` | buyer | Manage own reviews |
| PATCH | `/v1/reviews/:id` | author | Edit |
| DELETE | `/v1/reviews/:id` | author/admin | Remove |
| POST | `/v1/reviews/:id/reply` | seller (product owner) | Seller response (client seller reviews page) |
| POST | `/v1/admin/reviews/:id/hide` | admin | Moderation queue |

---

## 9. Dashboards (aggregations — read-only)

| Method | Path | Access | Returns |
|---|---|---|---|
| GET | `/v1/dashboard/buyer` | buyer | orders, totalSpent, recent orders, active downloads |
| GET | `/v1/dashboard/seller` | seller | revenue (90% breakdown), sales trend, top products, pending reviews, store status |
| GET | `/v1/dashboard/admin` | admin | GMV, 10% commission, user/seller counts, pending applications & product reviews |

---

## 10. AI Recommendations

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/recommendations/ai?query=...` | public | "AI Asset Finder" → ranked products |
| GET | `/v1/recommendations/related/:productId` | public | Similar products (category/tags/rating fallback) |
| GET | `/v1/recommendations/for-you` | buyer | History-based (v2) |

`{ strategy: 'keyword'|'embedding'|'llm', items: [...] }` — strategy per env, keyword default, degrades keyless.

---

## 11. Admin — Users & Platform

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/v1/admin/users` | admin | Search, filter role/status |
| PATCH | `/v1/admin/users/:id` | admin | Ban/unban, role change |
| GET | `/v1/admin/stats` | admin | Time-ranged KPIs |
| GET | `/v1/admin/settings` | admin | Read-only platform config — **flagged** (revenue share fixed at 10% per assignment; editable settings need a collection decision) |

---

## 12. System

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/health` | public | `{ status, db }` |
| POST | `/v1/contact` | public | Contact form (client `/contact`) |

---

## 13. Security Requirements

1. Mutating routes: JWT + role guard + Zod validation; ownership checks in services (never trust client IDs/prices).
2. Webhook: raw body + signature + event-ID idempotency.
3. Downloads: signed, expiring, per-user; preview URLs short-lived.
4. Rate limits: auth 5/min, checkout 10/min, general 100/min.
5. Order status transitions whitelisted; double-processing guarded.
