# How Express verifies Better Auth

Better Auth owns identity: sign-up, password checks, Google sign-in and sessions. The Express API never trusts the browser. On every protected request it verifies a credential on the server, then reads the user's **current** role and status from MongoDB. Code: `src/auth/guards.js`, `src/auth/betterAuth.js`, `src/auth/jwt.js`.

## Credentials Express accepts

| Credential | Where it comes from | How Express verifies it |
|---|---|---|
| `Authorization: Bearer <access JWT>` | `POST /api/v1/auth/login`, `/register` and `/refresh`, issued only after Better Auth verified the password or session | `jsonwebtoken.verify` with `JWT_ACCESS_SECRET`, HS256, issuer `pixelmart`, audience `pixelmart-api`, expiry `JWT_ACCESS_TTL` |
| `Authorization: Bearer <session token>` | The raw session token Better Auth returns from `signInEmail` / the `set-auth-token` flow | Looked up in Better Auth's `sessions` collection; it must exist and not be expired |
| Better Auth session cookie | Set by Better Auth (forwarded by our login route) | `auth.api.getSession()`: Better Auth checks the cookie signature (`BETTER_AUTH_SECRET`) and the session in the database |

Anything else, such as `Basic` auth, a forged cookie, or roles in headers, query or body, is ignored. An explicit but bad Bearer credential is a 401. Express does not quietly fall back to a cookie.

After verifying the credential, `loadAccount()` reads `users.role` and `users.status`:

- Account deleted → **401** "Account no longer exists".
- `status: 'suspended'` → **403** "Account suspended".
- A role other than `buyer`, `seller` or `admin` → **403**.
- Otherwise `req.auth = { userId, role, status, via }`.

The role inside the JWT is **not** used for authorization. A correctly signed token that claims `admin` for a buyer still gets 403 on admin routes. Role changes and blocks therefore take effect on the next request, with no wait for the token to expire. The only exception: if MongoDB is unreachable, the signed claims are used (still limited to the three roles). In that state most routes fail anyway.

## Middleware

| Middleware | Passes | Fails with |
|---|---|---|
| `verifyToken` (= `requireAuth`) | any verified, active user | 401 no or invalid credential, 403 suspended |
| `verifyAdmin` | role `admin` | + 403 "This action requires role: admin" |
| `verifySeller` | role `seller`, or `admin` (moderation) | + 403 |
| `verifyBuyer` | role `buyer` | + 403 |
| `requireOwnership(getOwnerId)` | owner of the resource, or admin | 404 resource missing, 403 not the owner |

Where they are used:

- **`verifyAdmin`:** every `/admin/*` route, `/dashboard/admin`, and the seller-application queue, approve and reject.
- **`verifySeller`:** `/seller/products`, `/seller/orders`, `/seller/uploads`, `/seller/reviews`, `/seller/profile` and `/dashboard/seller`.
- **`verifyBuyer`:** `POST /seller-applications`.
- **`verifyToken`:** orders, payments, downloads, reviews, `/auth/me` and recommendations for you.

Any signed-in, active account may buy, because sellers can buy other sellers' products. Buying, reviewing or downloading your own product is refused in the services.

## Ownership

Ownership always uses `req.auth.userId`; ids in the body are ignored.

- **Buyers:**
  - order detail and payment detail: `requireOwnership`;
  - download tokens: the order's `buyerId` must match;
  - review edit: owner only; review delete: owner or admin;
  - lists (`/orders`, `/downloads`, `/reviews/mine`, `/dashboard/buyer`) are filtered by the caller.
- **Sellers:**
  - product detail, update, archive and submit: `requireOwnership`;
  - order-item fulfilment, review replies and `/seller/reviews?productId=` check that the product's `sellerId` matches;
  - sales, dashboard and profile are filtered by the caller.

## Privilege escalation

- **Registration** (`/api/v1/auth/register`, and Better Auth's own `/api/auth/sign-up/email`): `role` and `status` are Better Auth fields with `input: false`, and our schema drops unknown keys. Every account starts as `buyer`/`active`.
- **Profile** (`PATCH /api/v1/auth/me`): accepts only `name`, `image` (http/https only), `phone` and `bio`. Role, status, email and store fields are ignored.
- **Role changes:** only `PATCH /api/v1/admin/users/:id`, admins only, never on themselves, and never leaving the platform without an active admin. Becoming a seller goes through an application that an admin approves.

## Blocked accounts

A block (`status: 'suspended'`) applies:

- on the next request with any credential (JWT, session token or cookie), because status is read live;
- to new sign-ins: a Better Auth `databaseHooks.session.create.before` hook refuses to create a session, both through our `/api/v1/auth/login` and Better Auth's own `/api/auth/*` sign-in routes (email and Google). It runs after the password check, so a wrong password still gets the usual 401.

Unblocking restores access, again on the next request.

## Status codes

| Case | Status |
|---|---|
| No credential / empty Bearer / malformed or tampered token / wrong secret, issuer or audience | 401 `Invalid access token` (or `Missing access token`) |
| Expired access JWT | 401 `Access token expired` (call `POST /api/v1/auth/refresh` with the session cookie) |
| Expired or signed-out session token | 401 `Session expired` / `Invalid access token` |
| Deleted account | 401 `Account no longer exists` |
| Suspended account | 403 `Account suspended` |
| Wrong role | 403 `This action requires role: …` |
| Not the owner | 403 `You do not own this resource` |

## Configuration (names only)

- `BETTER_AUTH_SECRET`: signs Better Auth cookies.
- `BETTER_AUTH_URL`: the browser-facing auth origin.
- `JWT_ACCESS_SECRET` and `JWT_ACCESS_TTL`: the access JWT.
- `JWT_DOWNLOAD_SECRET` and `JWT_DOWNLOAD_TTL`: download tokens, with a separate audience. A download token is never accepted as an access token.

Secrets live only in the environment and are never logged.

Tests: `tests/authMiddleware.integration.test.js` (unauthenticated, invalid and expired, wrong role, suspended, unauthorized owner, escalation, role changes), plus `tests/auth.integration.test.js` and `tests/guards.test.js`.
