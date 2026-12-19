![PixelMart backend architecture](docs/assets/architecture.svg)

# PixelMart Server

![Node](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-driver%207-47A248?logo=mongodb&logoColor=white)
![Mongoose](https://img.shields.io/badge/Mongoose-9-880000?logo=mongoose&logoColor=white)
![Better Auth](https://img.shields.io/badge/Better%20Auth-1.7-7057FF)
![JWT](https://img.shields.io/badge/JWT-jsonwebtoken%209-000000?logo=jsonwebtokens&logoColor=white)
![Stripe](https://img.shields.io/badge/Stripe-23-635BFF?logo=stripe&logoColor=white)
![Zod](https://img.shields.io/badge/Zod-4-3E67B1?logo=zod&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-5-6E9F18?logo=vitest&logoColor=white)

PixelMart is a multi-vendor marketplace where creators sell digital products (templates, UI kits, source code, graphics, e-books) and buyers purchase and download them securely. This repository is its REST API: a layered Express 5 application (routes → validators → controllers → services → models) backed by MongoDB, with Better Auth for identity, Stripe for payments and private object storage for product files.

| | |
|---|---|
| Live frontend | https://pixelmartclient.vercel.app |
| Live API | https://pixelmartserver-three.vercel.app |
| Server repository | https://github.com/yousufali01/pixelmart-server |
| Client repository | https://github.com/yousufali01/pixelmart-client |

**Contents:** [Features](#features) · [Architecture](#architecture) · [Getting started](#getting-started) · [Environment](#environment-variables) · [API](#api-reference) · [Auth](#authentication) · [Database](#mongodb) · [Payments](#stripe-payments) · [Security](#errors-and-security) · [Deployment](#deployment)

## Features

- **REST API** on Express 5 (ES modules) with a uniform JSON envelope
- **Authentication:** email/password and Google OAuth through Better Auth; access JWTs for the API
- **Authorization:** `buyer`, `seller` and `admin` roles plus resource ownership checks
- **Catalog:** categories, seller product submission, admin moderation, search, filters, sorting and pagination
- **Orders:** server-priced orders with a 10% platform commission per line
- **Payments:** Stripe Checkout, signature-verified idempotent webhooks, refunds
- **Inventory:** optional per-product `stock` (`null` means unlimited), checked at order and checkout and decremented in the payment transaction
- **Downloads:** private files served through short-lived signed links
- **Reviews:** verified purchasers only, with admin moderation
- **Dashboards:** buyer, seller and admin statistics built with aggregation pipelines
- **Recommendations:** AI-assisted search over approved products, with a keyword fallback

> **Cart:** there is no server-side cart. The client keeps the cart and sends its items to `POST /api/v1/orders`, where prices and stock are read from the database.

## Architecture

```mermaid
flowchart LR
  C[Next.js client] --> M[Helmet · CORS · logging · rate limit]
  M --> A["/api/auth/* (Better Auth)"]
  M --> R["/api/v1 routes"]
  R --> G[Guards + Zod validation]
  G --> K[Controllers] --> S[Services] --> D[(MongoDB)]
  A --> D
  S --> P[Stripe]
  P -- webhook --> R
  S --> F[(R2 / S3)]
  S --> I[AI provider]
```

```text
api/index.js        Vercel serverless entry
src/
  server.js         Local/long-running entry and graceful shutdown
  app.js            Express app, global middleware, serverless handler
  config/           Environment validation, database, Stripe
  auth/             Better Auth setup, JWT, role and ownership guards
  routes/           Health and /api/v1 routers
  validators/       Zod request schemas
  controllers/      HTTP layer
  services/         Business logic
  models/           Mongoose schemas
  middlewares/      Errors, 404, rate limits, logging, uploads
  db/               Index, statistics and image maintenance scripts
  seeds/            Demo data
  utils/            Errors, responses, pagination, logger, transactions
tests/              Vitest + Supertest integration tests
docs/               Authentication and index notes, README assets
```

## Getting started

Requirements: Node.js 20+, a MongoDB database (a replica set or Atlas, so transactions work) and, for payments, a Stripe **test** account.

```bash
git clone https://github.com/yousufali01/pixelmart-server.git
cd pixelmart-server
npm install
cp .env.example .env      # then fill in the values
npm run db:indexes        # create MongoDB indexes
npm run seed              # optional demo data (use a development database)
npm run dev               # http://localhost:4000 by default
```

Forward Stripe events to your machine with the Stripe CLI, and put the signing secret it prints in `STRIPE_WEBHOOK_SECRET`:

```bash
stripe listen --forward-to localhost:4000/api/v1/payments/webhook
```

| Script | Purpose |
|---|---|
| `npm run dev` / `npm start` | Run with reload / run |
| `npm test` | Test suite (in-memory MongoDB) |
| `npm run db:indexes` / `db:indexes:check` | Apply indexes / dry run |
| `npm run db:sync-stats` | Rebuild sales counters from paid orders |
| `npm run db:product-covers` | Dry run of the product image update (`-- --apply` to write) |
| `npm run seed` / `seed:reset` | Load demo data / **wipe and reload** |

## Environment variables

Names only; see [`.env.example`](.env.example). Never commit real values.

| Group | Variables |
|---|---|
| Required | `MONGO_URI`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `JWT_ACCESS_SECRET`, `JWT_ACCESS_TTL`, `JWT_DOWNLOAD_SECRET`, `CLIENT_ORIGIN` |
| Server | `NODE_ENV`, `PORT`, `LOG_LEVEL`, `MONGODB_DB_NAME`, `API_PUBLIC_URL`, `JWT_DOWNLOAD_TTL` |
| Rate limits | `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_MAX`, `CHECKOUT_RATE_LIMIT_MAX`, `AI_RATE_LIMIT_MAX` |
| Storage | `STORAGE_PROVIDER`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `S3_MEDIA_BUCKET`, `S3_MEDIA_PUBLIC_URL`, `LOCAL_UPLOAD_DIR`, `STORAGE_MAX_UPLOAD_MB`, `STORAGE_MAX_IMAGE_MB`, `STORAGE_PRESIGN_TTL_SECONDS` |
| Stripe | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL`, `STRIPE_CANCEL_URL` |
| Google OAuth | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| AI (optional) | `AI_PROVIDER`, `AI_API_KEY`, `GEMINI_API_KEY`, `AI_API_BASE_URL`, `AI_MODEL`, `AI_EMBEDDING_MODEL`, `AI_TIMEOUT_MS`, `AI_CACHE_TTL_MS` |
| Admin seed | `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` |

## API reference

Base path `/api/v1`. Send `Authorization: Bearer <accessToken>` on protected routes. **Auth** column: Public, User (any signed-in active account), Buyer, Seller (sellers and admins), Admin, Owner.

### System and authentication

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/` , `/health` (no `/api/v1` prefix) | Public | Service info, health |
| ALL | `/api/auth/*` (no `/api/v1` prefix) | Public | Better Auth (email, Google, session, sign-out) |
| POST | `/auth/register`, `/auth/login` | Public | Create account / sign in, returns JWT |
| POST | `/auth/refresh`, `/auth/logout` | Session | Renew token / end session |
| GET, PATCH | `/auth/me` | User | Profile (`name`, `image`, `phone`, `bio`) |

### Catalog and creators

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/categories` | Public | Categories with product counts |
| GET | `/products` | Public | `q, category, minPrice, maxPrice, minRating, fileType, seller, sort, page, limit` |
| GET | `/products/featured`, `/products/trending` | Public | Home page lists |
| GET | `/products/:slug`, `/products/:id/preview` | Public | Detail, preview |
| GET | `/creators`, `/creators/:id` | Public | Sellers and public profile |

`sort`: `newest`, `price-asc` / `price-low`, `price-desc` / `price-high`, `popular`, `best-selling`, `rating`, `featured`.

### Seller applications and seller tools

| Method | Path | Auth |
|---|---|---|
| POST | `/seller-applications` | Buyer |
| GET | `/seller-applications/me` | User |
| GET | `/seller-applications`, `/seller-applications/:id` | Admin (or applicant for `:id`) |
| POST | `/seller-applications/:id/approve`, `/:id/reject` | Admin |
| GET, POST | `/seller/products` | Seller |
| GET, PATCH, DELETE | `/seller/products/:id` | Owner |
| POST | `/seller/products/:id/submit` | Owner |
| POST | `/seller/uploads`, `/seller/uploads/presign`, `/seller/uploads/confirm` | Seller |
| GET | `/seller/orders`, `/seller/reviews`, `/seller/profile` | Seller |
| PATCH | `/seller/orders/:orderId/items/:itemId`, `/seller/profile` | Seller |

### Orders, payments and downloads

| Method | Path | Auth |
|---|---|---|
| POST, GET | `/orders` | User |
| GET | `/orders/:id` | Owner |
| POST | `/payments/checkout` | User |
| GET | `/payments/session/:sessionId` | User |
| GET | `/payments/:id` | Owner |
| POST | `/payments/webhook` | Stripe signature |
| GET | `/downloads` | User |
| POST | `/downloads/:orderId/:itemId` | Buyer of that order |
| GET | `/download/:token` (no `/api/v1` prefix) | Signed token |

### Reviews, dashboards and recommendations

| Method | Path | Auth |
|---|---|---|
| GET | `/reviews/recent`, `/products/:id/reviews` | Public |
| POST | `/products/:id/reviews` | Verified purchaser |
| GET | `/reviews/mine` | User |
| PATCH, DELETE | `/reviews/:id` | Author (delete: author or admin) |
| POST | `/reviews/:id/reply` | Seller of the product, Admin |
| GET | `/dashboard/buyer`, `/dashboard/seller`, `/dashboard/admin` | User / Seller / Admin |
| GET | `/recommendations/ai?query=`, `/recommendations/related/:productId` | Public |
| GET | `/recommendations/for-you` | User |

### Administration (all Admin, prefix `/admin`)

| Method | Path |
|---|---|
| GET | `/users`, `/users/:id`, `/products`, `/products/:id`, `/orders`, `/orders/:id`, `/payments`, `/payments/:id`, `/commission`, `/reviews`, `/stats` |
| POST | `/categories`, `/products/:id/approve`, `/products/:id/reject`, `/products/:id/archive`, `/payments/:id/refund`, `/reviews/:id/hide` |
| PATCH | `/users/:id`, `/categories/:id`, `/products/:id/feature` |
| DELETE | `/categories/:id`, `/products/:id`, `/reviews/:id` |

### Examples

Captured from a local run against seed data with a stubbed Stripe client; long values are shortened.

**Sign in**

```http
POST /api/v1/auth/login
Content-Type: application/json

{ "email": "you@example.com", "password": "<your password>" }
```

```json
{ "success": true, "data": { "accessToken": "<token>", "user": { "id": "6b26…6317", "name": "Demo Buyer", "role": "buyer", "status": "active" } } }
```

**Search products**

```http
GET /api/v1/products?q=icon&sort=price-asc&page=1&limit=1
```

```json
{
  "success": true,
  "data": [{ "title": "Fluent Line Icons 2000", "slug": "fluent-line-icons-2000", "category": "3d-icons", "price": 28, "salePrice": null, "inStock": true }],
  "meta": { "currentPage": 1, "pageSize": 1, "totalResults": 3, "totalPages": 3, "hasNextPage": true }
}
```

**Create an order, then start checkout**

```http
POST /api/v1/orders
Authorization: Bearer <token>

{ "items": [{ "productId": "<productId>", "quantity": 1 }] }
```

```json
{ "success": true, "data": { "orderNumber": "PM-20261219-AFFC68", "status": "pending", "subtotal": 28, "platformFee": 2.8, "sellerNet": 25.2, "total": 28 } }
```

```http
POST /api/v1/payments/checkout
Authorization: Bearer <token>

{ "orderId": "<orderId>" }
```

```json
{ "success": true, "data": { "paymentId": "6b26…36cd", "sessionId": "cs_test_example", "url": "https://checkout.stripe.com/c/pay/cs_test_example", "reused": false } }
```

**Errors**

```json
{ "success": false, "message": "Validation failed", "errors": [{ "path": "name", "message": "Name must be at least 2 characters" }] }
```

```json
{ "success": false, "message": "This action requires role: admin" }
```

## Authentication

1. Better Auth verifies the password or Google sign-in and creates a session in MongoDB.
2. `/auth/register`, `/auth/login` and `/auth/refresh` return a short-lived HS256 access JWT.
3. Guards accept that JWT, a Better Auth session token or the session cookie, then read the user's **current** role and status from the database. Roles sent by the client are ignored.
4. Missing or invalid credentials give 401; suspended accounts and wrong roles give 403.

New accounts are always buyers. A seller role is granted when an admin approves an application. Passwords need at least 6 characters with an uppercase and a lowercase letter.

**Google OAuth:** set both Google variables. `BETTER_AUTH_URL` is the browser-facing frontend origin (the client proxies `/api/auth/*`), and the authorised redirect URI is `${BETTER_AUTH_URL}/api/auth/callback/google`. Details: [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md).

## MongoDB

`MONGO_URI` is validated at startup; `MONGODB_DB_NAME`, when set, overrides the database in the URI for both Mongoose and Better Auth. Collections include `users`, `products`, `categories`, `orders`, `payments`, `reviews`, `sellerApplications`, `stripe_events` and `moderation_logs`, plus Better Auth's session and account collections.

Automatic index creation is off. Run `npm run db:indexes` after setting up or upgrading a database; see [docs/DATABASE_INDEXES.md](docs/DATABASE_INDEXES.md).

## Stripe payments

```mermaid
sequenceDiagram
  participant B as Buyer
  participant API
  participant S as Stripe
  B->>API: POST /orders
  B->>API: POST /payments/checkout
  API->>S: Create Checkout Session (server-side prices)
  API-->>B: Checkout URL
  B->>S: Pay
  S->>API: Signed webhook
  API->>API: Verify, de-duplicate, mark paid, reduce stock
  B->>API: POST /downloads/:orderId/:itemId
```

The webhook reads the raw request body to verify Stripe's signature and records event IDs so replays are ignored. Handled events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `payment_intent.payment_failed` and `charge.refunded`. Admins cannot mark an order as paid by hand. If stock runs out between checkout and payment, the order is flagged and refunded automatically.

## Errors and security

One error handler returns `{ success: false, message, errors? }`: 400 validation, 401 unauthenticated, 403 forbidden, 404 not found, 409 conflict, 413 too large, 429 rate limited, 500 generic. Stack traces are logged, never returned.

- Helmet headers and a CORS allowlist (`CLIENT_ORIGIN`)
- Rate limits on the API, login/registration, checkout and AI routes
- Zod validation and role-escalation protection (`role` and `status` cannot be set by clients)
- Ownership checks on orders, payments, products and reviews
- Private product files with expiring download tokens
- Configuration validated at startup; secrets come only from the environment

## Deployment

The project runs on Vercel: [`vercel.json`](vercel.json) rewrites every request to [`api/index.js`](api/index.js).

1. Add the environment variables in the Vercel project settings.
2. Use `STORAGE_PROVIDER=s3` with R2 or S3. Serverless disks are not persistent.
3. Allow the deployment to reach MongoDB Atlas, keeping network access as narrow as your plan permits.
4. Run `npm run db:indexes` against the production database.
5. Add a Stripe webhook pointing to `<API origin>/api/v1/payments/webhook`.
6. Check `GET /health` returns 200.
