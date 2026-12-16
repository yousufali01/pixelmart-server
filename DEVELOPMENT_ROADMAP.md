# PixelMart — Development Roadmap

> Status: PLANNING ONLY · Estimates assume one developer, full-time pace.
> ⚠️ **Gate 0 first:** obtain the official assignment brief and confirm the six business collections (`DATABASE_SCHEMA.md` flag) before coding collections.

---

## Phase 0 — Requirements Lock (0.5 day)

- [ ] Locate official assignment document; confirm the six business collection names/fields — **Set 1 vs Set 2** (is `categories` one of the six? see `DATABASE_SCHEMA.md` flag).
- [ ] Confirm Better Auth + JWT split interpretation (session cookie vs. Bearer for SPA) and register role-choice mapping (seller-at-signup flow).
- [ ] Confirm money unit (dollars float vs. integer cents), currency, refund scope.
- [ ] Decide flagged scope items: server-side coupons (`CouponRow`), payout history, admin platform settings.
- [ ] Confirm whether optional collections (`recommendationEvents`) are permitted / auth tables count.
- [ ] Reconcile client contract: list params `q,category,min,max,sort=newest|price-asc|price-desc|popular,page`, dashboards, store profile fields (from `pixelmart-client/` docs).
- **Deliverable:** updated `DATABASE_SCHEMA.md` marked "official" + scope sign-off.

---

## Phase 1 — Project Foundation (1 day)

- [x] Init `package.json` (`"type": "module"`), Express app/server split, `config/env.js` (validated, fail-fast), `.env.example`.
- [x] Mongoose connection + `/health`; helmet, CORS allowlist, rate limiting, request logging.
- [x] Central error handler (`ApiError`, `asyncHandler`, uniform envelope), 404 handler.
- [x] Folder skeleton per `BACKEND_ARCHITECTURE.md` §2; Zod + pagination utilities.
- [x] Database indexes (`npm run db:indexes`, 24 indexes) + idempotent dev seed (`npm run seed`).
- **Acceptance (verified):** server boots, `/health` returns 200 when DB is up / 503 degraded without it (by design), malformed env crashes with a clear aggregated message (exit 1). `npm test` → 36/36 passing (incl. live MongoDB integration via mongodb-memory-server).

## Phase 2 — Auth & RBAC (1–1.5 days)

- [ ] Better Auth instance + MongoDB adapter mounted at `/api/auth/*`.
- [ ] JWT issue on sign-in; `verifyJWT`, `requireAuth`, `requireRole` guards; `/v1/auth/me`, refresh.
- [ ] Register role-choice handling per client contract (Buyer/Seller) — mapping per Phase 0 decision.
- [ ] `users` model with role/status/sellerProfile; post-hooks default `buyer`.
- [ ] Tests: 401 without token, 403 wrong role, expired token rejected.
- **Acceptance:** register → login → role-guarded route flow works end-to-end.

## Phase 3 — Products, Categories & Seller Applications (2 days)

- [ ] `products` model + indexes; public list/detail/featured/trending with contract filters (`q,category,min,max,minRating,sort,page`) & text search.
- [ ] `categories`: public list + admin CRUD + seed data (placement per Phase 0 — Set 1 supporting vs. Set 2 business collection).
- [ ] Seller CRUD + file upload (multer limits) + `pending_review` workflow; store profile GET/PATCH (banner, bio, links).
- [ ] `sellerApplications` lifecycle (fields: storeName, bio, category, portfolio links); admin approve → transaction sets `role='seller'`.
- [ ] Admin moderation endpoints (approve/reject/feature).
- **Acceptance:** buyer→apply→admin approves→seller creates product→admin approves→appears in catalog.

## Phase 4 — Orders & Stripe Payments (2 days)

- [ ] Order creation (server-side pricing, snapshots, transaction, `pending`).
- [ ] Stripe Checkout session + success/cancel flow.
- [ ] Webhook (raw body, signature, idempotency): `paid` transition, 90/10 split persisted, counters, download entitlements.
- [ ] Refund path (admin) + webhook reversal.
- [ ] Tests: price tampering ignored; duplicate webhook harmless.
- **Acceptance:** test-mode purchase flips order to `paid` exactly once; earnings split correct.

## Phase 5 — Reviews & Downloads (1 day)

- [ ] Verified-buyer reviews (paid-order proof, unique per item) + rating denormalization.
- [ ] Download entitlement API + short-lived signed tokens + streaming endpoint; ownership/expiry/revocation checks.
- **Acceptance:** non-buyer 403 on download; expired token 403; review updates product rating.

## Phase 6 — Dashboards & AI Recommendations (1–1.5 days)

- [ ] Buyer/seller/admin aggregation endpoints (read-only, no new collections).
- [ ] Recommendation service interface: keyword strategy (text index) default; embedding/LLM strategies env-gated with graceful fallback.
- [ ] "AI Asset Finder" endpoint + related-products endpoint.
- **Acceptance:** dashboards return sane numbers from seeded data; AI endpoint degrades to keyword search without API keys.

## Phase 7 — Admin, Hardening & QA (1–1.5 days)

- [ ] Admin users management, platform stats, contact endpoint.
- [ ] Rate limits tuned, CORS production origins, secrets audit, input sanitization, upload isolation.
- [ ] Seed script (dev): admin, demo sellers/buyers, ~30 products, sample orders/reviews.
- [ ] Test suite: guards, RBAC matrix, webhook idempotency, download security; supertest integration pass.
- **Acceptance:** RBAC matrix from architecture doc verified by tests; no endpoint returns stack traces.

## Phase 8 — Documentation & Delivery (0.5 day)

- [ ] Reconcile the 4 docs with final implementation (mark deviations).
- [ ] README: setup, env vars, run, test, webhook forwarding (`stripe listen`).
- [ ] Postman/curl collection for key flows.
- **Deliverable:** deploy-ready repo (Render/Railway/Fly + Atlas + Stripe live keys).

---

## Milestone Summary

| Milestone | Phases | Rough total |
|---|---|---|
| M0 Requirements locked | 0 | 0.5 d |
| M1 Auth foundation live | 1–2 | 2.5–3 d |
| M2 Catalog + seller onboarding | 3 | 4–5 d |
| M3 Full purchase flow (Stripe) | 4 | 6–7 d |
| M4 Trust features (reviews, downloads) | 5 | 7–8 d |
| M5 Dashboards + AI | 6 | 8–9.5 d |
| M6 Hardened + tested | 7 | 9.5–11 d |
| M7 Documented & delivered | 8 | **~10–11.5 d** |

---

## Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Official six collections differ from proposal (esp. `categories` placement) | Phase 0 gate; Set 1/Set 2 contingency mappings in schema doc §7 keep redesign cheap |
| Client contract drift (params, register flow, dashboards) | Params/flows pinned from `pixelmart-client/` docs in API spec; reconcile again in Phase 8 |
| MongoDB transactions need replica set | Use Atlas free tier or local replica set from Phase 1 |
| Stripe webhook testing locally | `stripe listen --forward-to`; document in README |
| Better Auth/Express ESM friction | Pin versions early; smoke test in Phase 2 |
| AI provider cost/keys | Keyword strategy is default; AI features must work keyless |
| Scope creep (payouts, carts, notifications) | Explicit non-goals in architecture doc; revisit only if assignment demands |
