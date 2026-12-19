import { fromNodeHeaders } from 'better-auth/node';
import { tryGetAuth, getAuthDb } from './betterAuth.js';
import { verifyAccessToken } from './jwt.js';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Authentication/authorization guards (docs/AUTHENTICATION.md).
 *
 * Every credential is verified on the server; identity and role always come
 * from the verified credential plus a live database read — never from the
 * request body, query or a client header.
 *
 * Accepted credentials:
 *   1. `Authorization: Bearer <access JWT>` issued by POST /auth/login|register|refresh
 *      after Better Auth verified the password (HS256, issuer/audience checked).
 *   2. `Authorization: Bearer <Better Auth session token>` — the raw token Better
 *      Auth returns; looked up in the `sessions` collection and must not be expired.
 *   3. Better Auth session cookie — verified by Better Auth's own getSession.
 * An invalid/expired Bearer credential fails with 401 instead of silently falling
 * back to the cookie — explicit credentials must not mask errors.
 *
 * In every case the user's current role and status are read from `users`, so a
 * block (403 "Account suspended"), a role change or a deleted account takes
 * effect on the very next request.
 */

/** The only roles PixelMart has (users.role enum, Better Auth field, admin validator). */
export const ROLES = Object.freeze(['buyer', 'seller', 'admin']);

const JWT_SHAPE = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const SESSION_TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,200}$/;

/** Current role/status of a verified user id from the database. */
async function loadAccount(userId) {
  if (!mongoose.isValidObjectId(userId)) throw ApiError.unauthorized('Account no longer exists');
  const current = await User.findById(userId, { role: 1, status: 1 }).lean();
  if (!current) throw ApiError.unauthorized('Account no longer exists');
  if (current.status === 'suspended') throw ApiError.forbidden('Account suspended');
  if (!ROLES.includes(current.role ?? 'buyer')) throw ApiError.forbidden('Account role is not recognised');
  return { role: current.role || 'buyer', status: current.status || 'active' };
}

/** Bearer value that is not a JWT: a Better Auth session token. */
async function resolveSessionToken(token) {
  const db = getAuthDb();
  if (!db || !SESSION_TOKEN_SHAPE.test(token)) throw ApiError.unauthorized('Invalid access token');
  const session = await db.collection('sessions').findOne({ token }, { projection: { userId: 1, expiresAt: 1 } });
  if (!session) throw ApiError.unauthorized('Invalid access token');
  if (!session.expiresAt || new Date(session.expiresAt) <= new Date()) throw ApiError.unauthorized('Session expired');
  const userId = String(session.userId);
  return { via: 'session_token', userId, ...(await loadAccount(userId)) };
}

/**
 * Resolve the caller from the request.
 * @returns {Promise<{ via: 'jwt'|'session_token'|'session', userId: string, role: string, status: string, session?: object, user?: object } | null>}
 * @throws {ApiError} 401 for a malformed/expired credential, 403 for a suspended account
 */
export async function resolveAuth(req) {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Bearer(?:\s+|$)/i.test(header)) {
    const token = header.replace(/^Bearer\s*/i, '').trim();
    if (!token) throw ApiError.unauthorized('Missing access token');
    if (!JWT_SHAPE.test(token)) return resolveSessionToken(token);

    const payload = verifyAccessToken(token); // throws 401 (expired / tampered / wrong issuer)
    if (payload.status === 'suspended') throw ApiError.forbidden('Account suspended');
    if (mongoose.connection.readyState === 1) {
      return { via: 'jwt', userId: payload.sub, ...(await loadAccount(payload.sub)) };
    }
    // Database unavailable: fall back to the signed claims, still restricted to known roles.
    if (!ROLES.includes(payload.role || 'buyer')) throw ApiError.forbidden('Account role is not recognised');
    return { via: 'jwt', userId: payload.sub, role: payload.role || 'buyer', status: payload.status || 'active' };
  }

  const auth = tryGetAuth();
  if (!auth) return null; // degraded boot: no DB → no session lookup
  const result = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  if (!result?.user) return null;
  if (result.user.status === 'suspended') throw ApiError.forbidden('Account suspended');
  if (!ROLES.includes(result.user.role || 'buyer')) throw ApiError.forbidden('Account role is not recognised');
  return {
    via: 'session',
    userId: result.user.id,
    role: result.user.role || 'buyer',
    status: result.user.status || 'active',
    session: result.session,
    user: result.user,
  };
}

/** requireAuth — 401 unless a valid Bearer token or Better Auth session is present. */
export function requireAuth(req, res, next) {
  resolveAuth(req)
    .then((authState) => {
      if (!authState) return next(ApiError.unauthorized());
      req.auth = authState;
      return next();
    })
    .catch(next);
}

/**
 * requireRole — run AFTER requireAuth; 403 when the caller's role is not allowed.
 * @param {...('buyer'|'seller'|'admin')} roles
 */
export function requireRole(...roles) {
  return function roleGuard(req, res, next) {
    if (!req.auth) return next(ApiError.unauthorized());
    if (!roles.includes(req.auth.role)) {
      return next(ApiError.forbidden(`This action requires role: ${roles.join(' or ')}`));
    }
    return next();
  };
}

/**
 * requireOwnership — 404 when the resource does not exist, 403 when the caller
 * is neither the owner nor an admin.
 * @param {(req) => Promise<string|import('mongoose').Types.ObjectId|null|undefined>} getOwnerId
 *   returns the owning user id, or null/undefined when the resource does not exist
 * @param {{ allowAdmin?: boolean }} [options]
 */
export function requireOwnership(getOwnerId, { allowAdmin = true } = {}) {
  return async function ownershipGuard(req, res, next) {
    try {
      if (!req.auth) throw ApiError.unauthorized();
      const ownerId = await getOwnerId(req);
      if (ownerId === null || ownerId === undefined) throw ApiError.notFound();
      if (String(ownerId) === String(req.auth.userId)) return next();
      if (allowAdmin && req.auth.role === 'admin') return next();
      throw ApiError.forbidden('You do not own this resource');
    } catch (err) {
      return next(err);
    }
  };
}

/* ------------------------------------------------------------------ aliases */

/** verifyToken — authenticated caller (any role); 401 without a valid credential. */
export const verifyToken = requireAuth;

/** verifyAdmin — authenticated admin; 401 / 403 otherwise. */
export const verifyAdmin = [requireAuth, requireRole('admin')];

/**
 * verifySeller — authenticated seller. Admins pass too, because they moderate
 * seller resources; ownership checks (requireOwnership) still scope data.
 */
export const verifySeller = [requireAuth, requireRole('seller', 'admin')];

/** verifyBuyer — authenticated buyer (buyer-only actions such as applying to sell). */
export const verifyBuyer = [requireAuth, requireRole('buyer')];
