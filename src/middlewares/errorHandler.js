import { ZodError } from 'zod';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * Centralized error handler (BACKEND_ARCHITECTURE.md §8 — Errors).
 * Uniform envelope { success: false, message, errors? }; stack traces are
 * logged, never sent to clients.
 */
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let statusCode = 500;
  let message = 'Internal server error';
  let errors;

  if (err instanceof ApiError) {
    statusCode = err.statusCode;
    message = err.message;
    errors = err.errors;
  } else if (err instanceof ZodError) {
    statusCode = 400;
    message = 'Validation failed';
    errors = err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
  } else if (err.name === 'ValidationError' && err.errors) {
    // Mongoose document validation
    statusCode = 400;
    message = 'Validation failed';
    errors = Object.values(err.errors).map((e) => ({ path: e.path, message: e.message }));
  } else if (err.name === 'CastError') {
    statusCode = 400;
    message = `Invalid value for "${err.path}"`;
  } else if (err.code === 11000) {
    // MongoDB duplicate key
    statusCode = 409;
    const fields = Object.keys(err.keyValue || {}).join(', ');
    message = `Duplicate value for field${fields.includes(',') ? 's' : ''}: ${fields}`;
  } else if (err.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Malformed JSON in request body';
  } else if (err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request body too large';
  } else if (typeof err.statusCode === 'number' || typeof err.status === 'number') {
    statusCode = err.statusCode || err.status;
    message = err.message || message;
  }

  const logPayload = { err, status: statusCode, method: req.method, url: req.originalUrl, requestId: req.id };
  if (statusCode >= 500) logger.error(logPayload, 'request failed');
  else logger.warn(logPayload, 'request rejected');

  const body = { success: false, message };
  if (errors) body.errors = errors;
  res.status(statusCode).json(body);
}
