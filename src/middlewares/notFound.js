import { ApiError } from '../utils/ApiError.js';

/** 404 for any unmatched route → centralized error handler formats the envelope. */
export function notFound(req, _res, next) {
  next(ApiError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}
