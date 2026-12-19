import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { MongoClient, ObjectId } from 'mongodb';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * Better Auth instance (identity/session layer — BACKEND_ARCHITECTURE.md §3).
 * Follows the official v1.7 docs: mongodb adapter, Express v5 handler mounted
 * before body parsing, server-side api calls via `auth.api.*`.
 *
 * Collection names are pinned to DATABASE_SCHEMA.md (users/sessions/accounts/
 * verification) — Better Auth would otherwise default to singular table names.
 */

let mongoClient = null;
let authDbName = null;
let authInstance = null;

/** Resolve the database name: explicit arg → MONGODB_DB_NAME → URI path → 'pixelmart'. */
function resolveDbName(uri, explicit) {
  if (explicit) return explicit;
  if (env.MONGODB_DB_NAME) return env.MONGODB_DB_NAME;
  try {
    const pathname = new URL(uri).pathname.replace(/^\//, '');
    if (pathname) return pathname;
  } catch {
    // non-standard URI — fall through
  }
  return 'pixelmart';
}

function normalizeOrigin(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/**
 * Browser-facing origin for Better Auth (OAuth redirect_uri + state cookie host).
 *
 * Cookies are set on the host the browser visits (`/api/auth/*` is served by the
 * Next.js frontend and proxied to this API). If BETTER_AUTH_URL accidentally
 * points at the API deployment itself (e.g. Vercel production URL), Google's
 * callback lands on the API host while the state cookie lives on the frontend
 * host → state_mismatch. In that case fall back to the first non-API client
 * origin from CLIENT_ORIGIN.
 */
function resolveAuthBaseURL() {
  const configured = normalizeOrigin(env.BETTER_AUTH_URL);
  try {
    const configuredHost = new URL(configured).hostname;
    const apiHosts = new Set(
      [process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL]
        .filter(Boolean)
        .map((host) => String(host).replace(/^https?:\/\//i, '').replace(/\/+$/, '').split('/')[0]),
    );
    if (apiHosts.has(configuredHost)) {
      const candidates = env.CORS_ORIGINS.filter((origin) => {
        if (!origin || origin === '*') return false;
        try {
          return new URL(origin).hostname !== configuredHost;
        } catch {
          return false;
        }
      });
      // Prefer a deployed frontend over localhost fallbacks.
      const frontend =
        candidates.find(
          (origin) => !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(origin),
        ) || candidates[0];
      if (frontend) return normalizeOrigin(frontend);
    }
  } catch {
    // Invalid URL — let Better Auth surface the configuration error.
  }
  return configured;
}

/**
 * Initialize the Better Auth instance against MongoDB. Idempotent.
 * @param {{ uri?: string, dbName?: string }} [options]
 */
export async function initAuth({ uri = env.MONGO_URI, dbName } = {}) {
  if (authInstance) return authInstance;

  const resolvedDb = resolveDbName(uri, dbName);
  authDbName = resolvedDb;
  mongoClient = new MongoClient(uri);
  await mongoClient.connect();

  // The adapter uses multi-document transactions when given a client — but a
  // standalone mongod rejects them, so probe the topology first (official docs:
  // "Pass client so the adapter uses transactions" for replica sets only).
  let isReplicaSet = false;
  try {
    const hello = await mongoClient.db(resolvedDb).admin().command({ hello: 1 });
    isReplicaSet = Boolean(hello.setName);
  } catch {
    // probe failed — run without transactions (works everywhere)
  }

  const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

  const authBaseURL = resolveAuthBaseURL();
  const trustedOrigins = [
    ...new Set([
      ...env.CORS_ORIGINS.filter((origin) => origin !== '*').map(normalizeOrigin),
      'https://pixelmartclient.vercel.app',
      'https://pixelmartserver-three.vercel.app',
      'http://localhost:3000',
    ]),
  ];

  authInstance = betterAuth({
    appName: 'PixelMart',
    secret: env.BETTER_AUTH_SECRET,
    // Must be the browser-facing origin (the frontend that proxies /api/auth/*).
    // Otherwise the OAuth state cookie is stored on one host while Google's
    // callback lands on another, causing state_mismatch.
    baseURL: authBaseURL,
    // Browser clients from these origins pass Better Auth's CSRF origin check.
    trustedOrigins,
    database: mongodbAdapter(mongoClient.db(resolvedDb), isReplicaSet ? { client: mongoClient } : {}),
    emailAndPassword: { enabled: true, minPasswordLength: 6 },
    // The assignment's password rule, enforced on Better Auth's own endpoints too.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const field = { '/sign-up/email': 'password', '/change-password': 'newPassword' }[ctx.path];
        if (!field) return;
        const password = String(ctx.body?.[field] ?? '');
        if (!/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
          throw new APIError('BAD_REQUEST', { message: 'Password needs at least one uppercase and one lowercase letter' });
        }
      }),
    },
    ...(googleConfigured
      ? {
          socialProviders: {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          },
        }
      : {}),
    user: {
      modelName: 'users',
      additionalFields: {
        // `input: false` = never writable from a request payload (role-escalation
        // guard); the default initializes every new account as a buyer.
        role: {
          type: ['buyer', 'seller', 'admin'],
          required: false,
          defaultValue: 'buyer',
          input: false,
          returned: true,
        },
        status: {
          type: ['active', 'suspended'],
          required: false,
          defaultValue: 'active',
          input: false,
          returned: true,
        },
        sellerProfile: { type: 'json', required: false, input: false, returned: true },
        // `stats` is deliberately NOT a Better Auth field: the adapter defaults
        // supportsJSON=false and would store json as a string. Application code
        // (seeds, dashboards) owns users.stats as a native object instead.
      },
    },
    session: { modelName: 'sessions' },
    account: { modelName: 'accounts' },
    // A suspended account never gets a session, through our /api/v1/auth routes or
    // Better Auth's own /api/auth endpoints (email sign-in, Google). Runs after the
    // password check, so a wrong password is still a plain 401.
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const users = mongoClient.db(resolvedDb).collection('users');
            const id = String(session.userId);
            const user = await users.findOne(
              { _id: /^[a-f\d]{24}$/i.test(id) ? new ObjectId(id) : id },
              { projection: { status: 1 } },
            );
            if (user?.status === 'suspended') throw new APIError('FORBIDDEN', { message: 'Account suspended' });
          },
        },
      },
    },
    verification: { modelName: 'verification' },
  });

  logger.info(
    { db: resolvedDb, replicaSet: isReplicaSet, authOrigin: new URL(authBaseURL).origin },
    'Better Auth initialized',
  );
  return authInstance;
}

/** Initialized instance — throws when auth was never set up (fail loud, not silent). */
export function getAuth() {
  if (!authInstance) throw new Error('Better Auth not initialized — call initAuth() first');
  return authInstance;
}

/** Better Auth's own database (users/sessions/accounts), or null before initAuth. */
export function getAuthDb() {
  return mongoClient && authDbName ? mongoClient.db(authDbName) : null;
}

/** Initialized instance or null — used by guards/app assembly in degraded boot. */
export function tryGetAuth() {
  return authInstance;
}

/** Close the dedicated Better Auth MongoClient (shutdown path). */
export async function closeAuth() {
  if (mongoClient) {
    await mongoClient.close();
    mongoClient = null;
    authInstance = null;
  }
}

/** Express v5 handler for /api/auth/{*any}, or a 503 fallback when auth is down. */
export function createAuthHandler() {
  const auth = tryGetAuth();
  if (auth) return toNodeHandler(auth);
  return function authUnavailable(req, res) {
    res.status(503).json({ success: false, message: 'Authentication service unavailable (database not connected)' });
  };
}

/**
 * Call a Better Auth server API (`auth.api.*`) with `asResponse: true` and
 * normalize the outcome:
 *  - success           → { data, setCookies }  (set-cookie headers to forward)
 *  - handler error     → thrown ApiError with better-auth's status/message
 *  - validation error  → thrown ApiError (better-call throws these even with asResponse)
 * @template T
 * @param {Promise<T>} call
 * @returns {Promise<{ data: any, setCookies: string[] }>}
 */
export async function callAuthEndpoint(call) {
  let result;
  try {
    result = await call;
  } catch (err) {
    throw toApiError(err);
  }

  if (result instanceof Response) {
    const setCookies = typeof result.headers.getSetCookie === 'function' ? result.headers.getSetCookie() : [];
    if (!result.ok) {
      const body = await result.json().catch(() => null);
      throw mapAuthError(result.status, body?.message, body?.code);
    }
    const data = await result.json().catch(() => null);
    return { data, setCookies };
  }
  return { data: result, setCookies: [] };
}

/** Map a better-auth APIError onto our ApiError envelope. */
function toApiError(err) {
  if (!isAPIError(err)) return err;
  const status = Number.isInteger(err.statusCode)
    ? err.statusCode
    : Number.isInteger(err.status)
      ? err.status
      : 400;
  return mapAuthError(status, err.body?.message ?? err.message, err.body?.code);
}

/** Domain-level mapping: duplicate signup (422) surfaces as our standard 409. */
function mapAuthError(status, message, code) {
  const text = message || 'Authentication request failed';
  if ((status === 422 || code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL') && /already exists/i.test(text)) {
    return ApiError.conflict('An account with this email already exists');
  }
  return new ApiError(status, text);
}

/** Copy Set-Cookie headers from a Better Auth response onto the Express response. */
export function forwardSetCookies(res, setCookies = []) {
  for (const cookie of setCookies) res.append('Set-Cookie', cookie);
}

export { fromNodeHeaders };
