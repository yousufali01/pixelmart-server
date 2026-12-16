# PixelMart — Backend Architecture

> Status: Phase 1 (Foundation) IMPLEMENTED — `npm test` green (36 tests). Next: Phase 2 (Auth & RBAC).
> Stack: Express.js · JavaScript ES Modules · MongoDB (Mongoose) · Better Auth · JWT + RBAC · Stripe
> Reference: https://pixel-mart-one.vercel.app/

---

## ⚠️ Open Items (flagged)

1. **Official assignment schema still not found.** `pixelmart-client/` now contains planning docs (`ROUTE_STRUCTURE.md`, `FRONTEND_ARCHITECTURE.md`, …) that define the frontend contract, but **no document lists the six business collections** and no assignment brief exists in `D:\Projects`. Two candidate sets — including whether `categories` is one of the six — are documented in `DATABASE_SCHEMA.md` §Flag. **Neither is official; do not treat them as such.**
2. **Better Auth + JWT split** is assumed to mean: Better Auth owns identity/session; a short-lived JWT carries `role` for API authorization. Verify against assignment wording.
3. **Scope gaps (client UI vs. stated feature list):** server-side coupons (`CouponRow`), seller payout history, admin platform settings (revenue share/feature flags). Unassigned until Phase 0 — see `DEVELOPMENT_ROADMAP.md`.

---

## 1. High-Level Architecture

```
Client (React/Vite)
   │  HTTPS
   ▼
Express API (single process, modular routers)
   ├── /api/auth/*     → Better Auth handler (sign-up, sign-in, session, OAuth)
   ├── /api/v1/*       → versioned business API
   │      ├── public routes        (browse products, reviews, featured/trending)
   │      ├── authenticated routes  (JWT verify → role guard → handler)
   │      └── webhook routes        (Stripe: raw body, signature verify)
   ▼
Service layer (business rules, transactions, revenue split)
   ▼
Data layer (Mongoose models → MongoDB)
   +
Integrations: Stripe (Checkout + Webhooks), AI recommendation provider (pluggable)
```

### Request pipeline

```
request
 → helmet + cors + json(raw for webhook) + rate-limit
 → request logger (morgan/pino)
 → route
     → validation (Zod schema per route)
     → auth: verifyJWT (Bearer) → attach req.user {id, role}
     → authorize: requireRole('seller'|'admin'|'buyer')
     → controller (thin: parse/respond)
     → service (rules, transactions)
     → model
 → error handler (centralized, safe messages)
```

---

## 2. Project Structure (planned)

```
pixelmart-server/
├── src/
│   ├── app.js                 # express app assembly (no listen)
│   ├── server.js              # entry: env load, DB connect, listen
│   ├── config/
│   │   ├── env.js             # validated env (fail-fast)
│   │   ├── db.js              # mongoose connection
│   │   └── stripe.js          # stripe client
│   ├── auth/
│   │   ├── betterAuth.js      # better-auth instance (MongoDB adapter)
│   │   ├── jwt.js             # sign/verify access tokens
│   │   └── guards.js          # requireAuth, requireRole('admin',...)
│   ├── models/                # Mongoose schemas (6 business + auth infra)
│   ├── routes/                # one file per resource, mounted in app.js
│   ├── controllers/           # request/response only
│   ├── services/              # business logic (order, payment, review, download, recommend)
│   ├── validators/            # Zod schemas
│   ├── middlewares/           # error, notFound, rateLimit, rawBody for webhook
│   ├── utils/                 # ApiError, asyncHandler, response, pagination, logger
│   ├── db/indexes.js          # index specs + ensureIndexes (npm run db:indexes)
│   └── seeds/                 # demo data (dev only; npm run seed[:reset])
├── tests/
├── docs/                      # the 4 planning docs live at repo root
├── .env.example
├── package.json               # "type": "module"
└── BACKEND_ARCHITECTURE.md / DATABASE_SCHEMA.md / API_SPECIFICATION.md / DEVELOPMENT_ROADMAP.md
```

**Conventions:** ESM only (`import`/`export`, `.js` extensions in relative imports); one router → controller → service per resource; all async handlers wrapped; no business logic in routes.

---

## 3. Authentication & Authorization

### 3.1 Better Auth (identity + session)
- `better-auth` with **MongoDB adapter**; mounts at `/api/auth/*` (`sign-up/email`, `sign-in/email`, `sign-out`, `get-session`).
- Stores `users`, `sessions`, `accounts`, `verification` (auth infra — counted separately from the six *business* collections).
- Email/password; Google OAuth optional (env-gated).
- **Registration role choice** (client `/register` step 2: Buyer or Seller): choosing *Seller* creates a pending seller record — exact mapping (`role='seller'` + `sellerProfile.status='pending'` vs. `role='buyer'` + `sellerApplications` entry) **flagged for Phase 0**; publishing rights only after admin approval either way.

### 3.2 JWT (API authorization)
- On successful sign-in, controller issues **access JWT** (HS256, secret from env, TTL ~15–30 min): `{ sub: userId, role, iat, exp }`.
- Optional refresh token: opaque, rotated, stored hashed in Better Auth session or `users.refreshTokenHash`.
- Middleware `verifyJWT` reads `Authorization: Bearer`, verifies signature/expiry, loads role (JWT claim, no DB hit per request; role changes force re-login or short TTL).

### 3.3 RBAC matrix

| Capability | buyer | seller | admin |
|---|---|---|---|
| Browse/search products, read reviews | ✅ | ✅ | ✅ |
| Buy (checkout), download purchased files, review purchased product | ✅ | ✅ | ✅ |
| Apply to become seller | ✅ | — | — |
| CRUD own products, view own orders/earnings | ❌ | ✅ | ✅ |
| Moderate reviews, approve products/sellers, platform stats | ❌ | ❌ | ✅ |

- Roles live on the `users` document (`role: 'buyer'|'seller'|'admin'`), set to `seller` only when an application is **approved by an admin**.
- Guards: `requireAuth()`, `requireRole('seller')`, `requireRole('admin')` — composable, used per route.

---

## 4. Payments (Stripe)

- **Stripe Checkout Session** (hosted) created server-side from a server-priced order draft (never trust client prices).
- Flow: `POST /orders` (validate + price) → `POST /payments/checkout` → redirect → success/cancel URLs.
- **Webhook** `POST /payments/webhook`: raw body (`express.raw`) + `stripe.webhooks.constructEvent` signature check; handles `checkout.session.completed`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`.
- **Idempotency:** store processed event IDs; duplicate delivery must be harmless. Order status transitions are guarded (`pending → paid → fulfilled`).
- **Revenue split:** creator keeps **90%**, platform 10% commission — computed server-side at payment capture, persisted on the order/payment (see schema).
- Refunds (admin) → webhook reverses earnings; no payout ledger in v1 unless assignment requires it (flagged).

---

## 5. Downloads (protected digital delivery)

- Buyer must own a **paid** order containing the item.
- `POST /downloads/:orderId/:itemId` → server mints **short-lived signed token** (JWT, TTL 5–15 min, claims: `orderId, itemId, userId, jti`) → returns a URL.
- `GET /download/:token` verifies signature, expiry, ownership, order `paid/fulfilled`, then streams/redirects to storage (S3/Supabase URL or local `uploads/`).
- Token single-use optional (replay window logged); never expose raw storage URLs in API responses.

---

## 6. Dashboards (read models, no extra collections)

All computed via aggregation pipelines over the six business collections (flagged: if assignment forbids extra collections, dashboards **must** be query-only — this plan does that):

- **Buyer:** orders count, total spent, recent orders, download entitlements.
- **Seller:** revenue (net 90%), units sold, product views (if tracked), pending payouts placeholder, top products.
- **Admin:** GMV, platform commission (10%), seller applications pending, products pending review, user counts, top sellers.

---

## 7. AI Recommendations (pluggable)

- `GET /api/v1/recommendations/ai?query=...` — "AI Asset Finder" (text → matching products).
- `GET /api/v1/recommendations/related/:productId` — related/trending fallback.
- **Provider interface** `recommendService`:
  1. `keyword` strategy (MongoDB text index) — zero-dependency default;
  2. `embedding` strategy (optional: vector field + `$vectorSearch` or external embeddings API) — env-gated;
  3. `llm` strategy (optional: OpenAI-compatible key) — env-gated.
- Recommendation *events* (query logs) go to an optional non-business collection; if the assignment caps total collections, disable logging.

---

## 8. Cross-Cutting Concerns

| Concern | Approach |
|---|---|
| Validation | Zod schemas in `validators/`, run before controller |
| Errors | `ApiError` + central handler; uniform `{ success, message, data? }`; never leak stack traces |
| Rate limiting | `express-rate-limit` global + stricter on auth/webhook/download |
| Security | helmet, CORS allowlist (client origin), no `eval`, env-only secrets, Mongoose strict mode, field whitelisting on updates |
| Uploads (seller files/images) | multer → size/type limits; store outside `public/`; seller path isolation |
| Pagination | `?page&limit` + `meta {page,limit,total,totalPages}`; cap `limit ≤ 50` |
| Categories & catalog filters | Public `GET /categories` (seeded, admin-editable CRUD); list filters per client contract: `q, category, min, max, minRating, sort, page` |
| Transactions | MongoDB transactions for order creation + stock/status updates (requires replica set/Atlas) |
| Logging | mangan/pino request logs; webhook + payment events logged with IDs |
| Config | `.env.example` committed; `env.js` validates and crashes on missing prod vars |
| Testing | Vitest/Jest + supertest: auth guard, RBAC denial, webhook idempotency, price tampering |

---

## 9. Environment Variables (planned)

```
PORT, NODE_ENV, LOG_LEVEL
MONGO_URI
BETTER_AUTH_SECRET, BETTER_AUTH_URL
JWT_ACCESS_SECRET, JWT_ACCESS_TTL, JWT_DOWNLOAD_SECRET, JWT_DOWNLOAD_TTL
CLIENT_ORIGIN (comma-separated allowlist → derived CORS_ORIGINS)
RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX
STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_SUCCESS_URL, STRIPE_CANCEL_URL (Phase 4)
AI_PROVIDER=keyword|embedding|llm, AI_API_KEY (optional)
```

---

## 10. Explicit Non-Goals (v1, pending assignment)

- Seller payout bank transfers / payout requests (schema note only).
- Real-time websockets; carts persisted server-side (client cart → order draft is acceptable unless assignment requires a `carts` collection — flagged in schema doc).
