import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Access-token JWT (HS256) — the authorization half of the split
 * (BACKEND_ARCHITECTURE.md §3): Better Auth proves identity, this token
 * carries `sub` + `role` for stateless role checks on business routes.
 */
const ISSUER = 'pixelmart';
const AUDIENCE = 'pixelmart-api';

/**
 * Sign an access token.
 * @param {{ sub: string, role?: string, status?: string }} claims
 * @param {{ expiresIn?: string }} [options] overrides env.JWT_ACCESS_TTL (tests use short/negative TTLs)
 */
export function signAccessToken({ sub, role = 'buyer', status = 'active' }, { expiresIn = env.JWT_ACCESS_TTL } = {}) {
  if (!sub) throw new Error('signAccessToken: sub (user id) is required');
  return jwt.sign({ sub, role, status }, env.JWT_ACCESS_SECRET, {
    expiresIn,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

/**
 * Verify an access token. Throws ApiError 401 on expiry/tamper/wrong key —
 * callers never see raw jsonwebtoken errors.
 * @param {string} token
 * @returns {{ sub: string, role: string, status: string, iat: number, exp: number }}
 */
export function verifyAccessToken(token) {
  try {
    return jwt.verify(token, env.JWT_ACCESS_SECRET, { issuer: ISSUER, audience: AUDIENCE });
  } catch (err) {
    if (err?.name === 'TokenExpiredError') throw ApiError.unauthorized('Access token expired');
    throw ApiError.unauthorized('Invalid access token');
  }
}
