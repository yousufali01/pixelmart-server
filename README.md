# PixelMart Server

Multi-vendor digital product marketplace REST API built with **Express 5 (ESM)**, **MongoDB / Mongoose**, **Better Auth**, **JWT + RBAC**, **Stripe Checkout & Webhooks**, **Private R2/S3 Storage**, and **AI Asset Recommendations**.

---

## Purpose

PixelMart is a multi-vendor marketplace where independent creators publish and sell digital products (templates, UI kits, source code, graphics, e-books) and buyers discover, purchase and securely download them. This repository is its API.

- **Live site:** https://pixelmartclient.vercel.app
- **Live API:** https://pixelmartserver-three.vercel.app
- **Client repository:** https://github.com/yousufali01/pixelmart-client

## Key Features

- Three roles (buyer, seller, admin) with server-side role and ownership checks
- Email/password and Google sign-in through Better Auth with the MongoDB adapter
- Product search, filters, sorting and pagination in MongoDB
- Seller applications, product moderation and private file storage with signed downloads
- Stripe Checkout verified by signed webhooks; 10% platform commission
- Verified-purchase reviews and admin moderation
- Buyer, seller and admin dashboards built with aggregation pipelines
- AI product recommendations over approved products only

## npm Packages

| Package | Used for |
|---|---|
| `express`, `cors`, `helmet`, `express-rate-limit` | HTTP API and protection |
| `better-auth`, `mongodb`, `jsonwebtoken` | Authentication and tokens |
| `mongoose` | MongoDB models and queries |
| `zod` | Input validation |
| `stripe` | Payments and webhooks |
| `aws4fetch`, `multer` | Private R2/S3 storage and uploads |
| `pino`, `pino-http` | Logging |
| `dotenv` | Environment variables |
| `@vercel/config` | Deployment |
| `vitest`, `supertest`, `mongodb-memory-server`, `nodemon` | Development and tests |

## How Better Auth is verified by Express

Express accepts an access JWT issued after Better Auth checked the password, a Better Auth session token, or the Better Auth session cookie. It verifies the credential on the server, then reads the user's current role and status from MongoDB. A role sent by the client, or carried inside the token, is never trusted. Details: [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md).

---

## Tech Stack

- **Runtime:** Node.js >= 20 (`"type": "module"`)
- **Framework:** Express 5 (`src/app.js` / `src/server.js` / `api/index.js` for Vercel)
- **Database:** MongoDB + Mongoose (`src/db/indexes.js` for 28 managed indexes)
- **Auth & RBAC:** Better Auth (`/api/auth/*`) + HS256 Access JWT (`/api/v1/*`) + `buyer` / `seller` / `admin` guards
- **Payments:** Stripe Checkout Sessions + raw-body signature-verified webhooks + idempotency + refunds (90% seller / 10% platform)
- **Storage & Delivery:** Cloudflare R2 / S3-compatible private uploads (`aws4fetch`) with local private-disk fallback + short-lived signed download JWTs
- **Validation & Security:** Zod schemas, Helmet, CORS allowlist, per-route rate limiting, Pino structured logging
- **Testing:** Vitest + Supertest + `mongodb-memory-server` (replica set)

---

## Quick Start

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
```bash
cp .env.example .env
```
Fill in `.env` (generate secrets with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
See `.env.example` for all supported variables:
- **Core:** `NODE_ENV`, `PORT`, `LOG_LEVEL`, `CLIENT_ORIGIN`
- **MongoDB:** `MONGO_URI`, `MONGODB_DB_NAME`
- **Auth:** `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `JWT_ACCESS_SECRET`, `JWT_ACCESS_TTL`, `JWT_DOWNLOAD_SECRET`, `JWT_DOWNLOAD_TTL`, `API_PUBLIC_URL` (optional; origin used for absolute download links)
- **Google OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (optional; `BETTER_AUTH_URL` must be the browser-facing frontend origin that proxies `/api/auth/*`)
- **Rate Limits:** `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_MAX`, `CHECKOUT_RATE_LIMIT_MAX`, `AI_RATE_LIMIT_MAX`
- **Private Storage:** `STORAGE_PROVIDER` (`local` or `s3`), `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `LOCAL_UPLOAD_DIR`, `STORAGE_MAX_UPLOAD_MB`, `STORAGE_PRESIGN_TTL_SECONDS`, `STORAGE_MAX_IMAGE_MB`, `S3_MEDIA_BUCKET`, `S3_MEDIA_PUBLIC_URL`
  - **Production:** set `STORAGE_PROVIDER=s3` with all `S3_*` values (Cloudflare R2: `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`, `S3_REGION=auto`). Without them, uploads and downloads return `503` on Vercel / `NODE_ENV=production`; local disk is never used there.
  - **Upload flow:** `POST /api/v1/seller/uploads/presign` → `PUT` the file to `uploadUrl` with the returned `headers` → `POST /api/v1/seller/uploads/confirm { storageKey }` → attach the returned file object in `files[]` on the product. Multipart `POST /api/v1/seller/uploads` is for local development and small files (Vercel limits request bodies to ~4.5 MB).
  - **Product images:** presign with `purpose: "thumbnail"` or `"preview"` (png, jpg, webp, avif, gif; real image MIME required; `STORAGE_MAX_IMAGE_MB`). They go to the public `S3_MEDIA_BUCKET` and `confirm` returns a `url` (under `S3_MEDIA_PUBLIC_URL`) for `thumbnailUrl` / `galleryUrls`. Digital files (`purpose: "file"`, the default) stay private.
  - **Submission rules:** products are created as `pending_review` (or `draft`) and need at least one digital file unless saved as a draft; only an admin who is not the seller can approve; editing an approved product sends it back to `pending_review`.
  - **R2 bucket CORS:** allow `PUT` with the `Content-Type` header from the client origin(s) on both buckets so browsers can upload directly.
- **Stripe:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL`, `STRIPE_CANCEL_URL`
- **AI Recommendations:** `AI_PROVIDER` (`keyword` | `gemini` | `llm` | `embedding`), `AI_API_KEY` (or `GEMINI_API_KEY`), `AI_API_BASE_URL`, `AI_MODEL`, `AI_EMBEDDING_MODEL`, `AI_TIMEOUT_MS`, `AI_CACHE_TTL_MS`, `AI_RATE_LIMIT_MAX`
  - For Gemini: `AI_PROVIDER=gemini` plus a Gemini API key from Google AI Studio in `AI_API_KEY`; base URL and model have defaults (`gemini-2.5-flash`).
  - `GET /api/v1/recommendations/ai?query=…&limit=…` (query 2–300 chars, limit 1–20). The model only sees approved products under short keys (`p1…`), its picks are mapped back and re-checked, and it may return none. Response `data`: `{ strategy, aiUsed, fallbackUsed, query, summary, items[] }`; each item is a public product plus `reason`.
  - Any provider failure (timeout, HTTP error, invalid output) returns keyword results with `fallbackUsed: true` and no provider details. Keys are read only on the server and never logged or returned.

### 3. Create indexes & seed demo data
```bash
npm run db:indexes  # safe to repeat; preview with npm run db:indexes:check
npm run seed        # or: npm run seed:reset
```
Production index setup, the index list and how statistics are aggregated: see [docs/DATABASE_INDEXES.md](docs/DATABASE_INDEXES.md).
How Express verifies Better Auth sessions/JWTs, roles, ownership and blocked accounts: see [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md).
Demo accounts (password `Demo@1234`):
- Admin: `admin@pixelmart.dev`
- Sellers: `seller@pixelmart.dev`, `seller2@pixelmart.dev`
- Buyer: `buyer@pixelmart.dev`

### 4. Run the server
```bash
npm run dev         # development with nodemon
npm start           # production
```

### 5. Local Stripe webhook forwarding
```bash
stripe listen --forward-to http://localhost:4000/api/v1/payments/webhook
```
Copy the printed `whsec_...` signing secret into `STRIPE_WEBHOOK_SECRET` in `.env`.

Use **test-mode** keys (`sk_test_...`) locally. In the Stripe Dashboard, the webhook endpoint must send these events:
`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
`checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`.

- Each event id is processed once (`stripe_events` collection); an order is paid only by a verified event whose amount and currency match it.
- One open Checkout Session per order: repeating checkout returns the open session; expired sessions are replaced.
- Money that cannot be applied (order already paid by another session, cancelled/refunded, or missing) is flagged `needsReview`; duplicates for an already-paid order are refunded automatically.
- Refunds (full or partial) are locked per payment and use Stripe idempotency keys. Dashboards report gross sales, refunds, and the 10% commission / 90% seller earnings net of refunds.
- After pulling this change run `npm run db:indexes` (new unique index: one open payment per order).

### 6. Run tests
```bash
npm test
```

---

## API Overview

- **System:** `GET /`, `GET /health`
- **Better Auth:** `/api/auth/*` (`sign-up/email`, `sign-in/email`, `sign-out`, `get-session`)
- **Auth Wrapper (`/api/v1/auth`):** `POST /register`, `POST /login`, `POST /logout`, `POST /refresh`, `GET /me`, `PATCH /me`
- **Seller Applications (`/api/v1/seller-applications`):** `POST /`, `GET /me`, `GET /`, `GET /:id`, `POST /:id/approve`, `POST /:id/reject`
- **Categories:** `GET /api/v1/categories`, Admin `POST|PATCH|DELETE /api/v1/admin/categories`
- **Public Products (`/api/v1/products`):** `GET /`, `GET /featured` (tops up to `limit`), `GET /trending`, `GET /:id/preview`, `GET /:id/reviews`, `POST /:id/reviews`, `GET /:slug`
- **Creators:** `GET /api/v1/creators`, `GET /api/v1/creators/:id` (public seller profile; their products: `GET /api/v1/products?seller=<id>`)
- **Seller Catalog & Uploads:** `/api/v1/seller/products/*`, `POST /api/v1/seller/uploads`, `POST /api/v1/seller/uploads/presign`
- **Orders & Seller Fulfillment:** `/api/v1/orders/*`, `/api/v1/seller/orders/*`
- **Payments & Webhooks:** `POST /api/v1/payments/checkout`, `POST /api/v1/payments/webhook`, `GET /api/v1/payments/:id`, `POST /api/v1/admin/payments/:id/refund`
- **Downloads:** `GET /api/v1/downloads`, `POST /api/v1/downloads/:orderId/:itemId`, `GET /download/:token`
- **Reviews:** `GET /api/v1/reviews/mine`, `PATCH|DELETE /api/v1/reviews/:id`, `POST /api/v1/reviews/:id/reply`, Admin `GET /api/v1/admin/reviews`, `POST /api/v1/admin/reviews/:id/hide`
- **Dashboards & Stats:** `GET /api/v1/dashboard/buyer`, `GET /api/v1/dashboard/seller`, `GET /api/v1/dashboard/admin`, `GET /api/v1/admin/stats`
- **Recommendations:** `GET /api/v1/recommendations/ai`, `GET /api/v1/recommendations/related/:productId`, `GET /api/v1/recommendations/for-you`

---

## Vercel Deployment

- Entrypoint: `api/index.js` + `vercel.json` (rewrites `/(.*)` → `/api`).
- Ensure all required environment variables from `.env.example` are configured in Vercel Project Settings, and allow Vercel's IP access (`0.0.0.0/0`) in MongoDB Atlas Network Access.
- **Google OAuth:** `BETTER_AUTH_URL` on the server must be the browser-facing frontend origin (for example `https://pixelmartclient.vercel.app`), because the Next.js client proxies `/api/auth/*` to this server on that origin. The Google Cloud Console Authorized redirect URI must be `${BETTER_AUTH_URL}/api/auth/callback/google` (production: `https://pixelmartclient.vercel.app/api/auth/callback/google`; local: `http://localhost:3000/api/auth/callback/google`).
