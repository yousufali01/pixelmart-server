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

/** Stricter limiter for register/login (API_SPECIFICATION.md: auth 5/min, env AUTH_RATE_LIMIT_MAX). */
export function createAuthLimiter({ windowMs = 60_000, limit = env.AUTH_RATE_LIMIT_MAX } = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: RATE_LIMIT_BODY,
    handler: sendRateLimit,
  });
}

/** Stricter limiter for checkout (API_SPECIFICATION.md: checkout 10/min, env CHECKOUT_RATE_LIMIT_MAX). */
export function createCheckoutLimiter({ windowMs = 60_000, limit = env.CHECKOUT_RATE_LIMIT_MAX } = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: RATE_LIMIT_BODY,
    handler: sendRateLimit,
  });
}

/** Rate limiter for AI recommendation queries (env AI_RATE_LIMIT_MAX, default 20/min). */
export function createAiLimiter({ windowMs = 60_000, limit = env.AI_RATE_LIMIT_MAX } = {}) {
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
