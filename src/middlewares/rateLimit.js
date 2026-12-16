import { rateLimit } from 'express-rate-limit';
import { env } from '../config/env.js';

const RATE_LIMIT_BODY = { success: false, message: 'Too many requests, please try again later.' };

function sendRateLimit(req, res, next, options) {
  res.status(options.statusCode).json(options.message ?? RATE_LIMIT_BODY);
}

/**
 * Global limiter mounted on /api (env-driven: RATE_LIMIT_WINDOW_MS / RATE_LIMIT_MAX).
 * Factory exported so tests can create isolated instances with tiny limits.
 */
export function createApiLimiter({ windowMs = env.RATE_LIMIT_WINDOW_MS, limit = env.RATE_LIMIT_MAX } = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: RATE_LIMIT_BODY,
    handler: sendRateLimit,
  });
}

/** Stricter limiter for auth/sign-in & sensitive endpoints (mounted from Phase 2). */
export function createAuthLimiter({ windowMs = 60_000, limit = 10 } = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: RATE_LIMIT_BODY,
    handler: sendRateLimit,
  });
}

/** Shared instance used by createApp(). */
export const apiLimiter = createApiLimiter();
