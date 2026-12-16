/**
 * Wrap an async route handler so rejections reach the central error handler.
 * (Express 5 also forwards rejections; wrapping keeps intent explicit and
 * stays portable if middleware order changes.)
 */
export function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
