import { fromNodeHeaders } from 'better-auth/node';
import { tryGetAuth } from './betterAuth.js';
import { verifyAccessToken } from './jwt.js';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Authentication/authorization guards (BACKEND_ARCHITECTURE.md §5).
 *
 * Two verification paths, both accepted everywhere:
 *   1. `Authorization: Bearer <jwt>`  — stateless, role/status claims embedded
 *   2. Better Auth session cookie     — identity verified against the DB session
 * An invalid/expired Bearer token fails loudly (401) instead of silently
 * falling back to the cookie — explicit credentials must not mask errors.
 */

/**
 * Resolve the caller from the request.
 * @returns {Promise<{ via: 'jwt'|'session', userId: string, role: string, status: string, session?: object, user?: object } | null>}
 * @throws {ApiError} 401 for a malformed/expired Bearer token
 */
export async function resolveAuth(req) {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Bearer(?:\s+|$)/i.test(header)) {
    const token = header.replace(/^Bearer\s*/i, '').trim();
    const payload = verifyAccessToken(token); // throws 401
    if (payload.status === 'suspended') throw ApiError.forbidden('Account suspended');
    // Access tokens live up to JWT_ACCESS_TTL: re-read role/status so a block or
    // demotion takes effect immediately, not when the token expires.
    let role = payload.role || 'buyer';
    let status = payload.status || 'active';
    if (mongoose.connection.readyState === 1 && mongoose.isValidObjectId(payload.sub)) {
      const current = await User.findById(payload.sub, { role: 1, status: 1 }).lean();
      if (!current) throw ApiError.unauthorized('Account no longer exists');
      if (current.status === 'suspended') throw ApiError.forbidden('Account suspended');
      role = current.role || 'buyer';
      status = current.status || 'active';
    }
    return { via: 'jwt', userId: payload.sub, role, status };
  }

  const auth = tryGetAuth();
  if (!auth) return null; // degraded boot: no DB → no session lookup
  const result = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  if (!result?.user) return null;
  if (result.user.status === 'suspended') throw ApiError.forbidden('Account suspended');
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
