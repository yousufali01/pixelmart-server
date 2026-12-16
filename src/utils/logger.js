import pino from 'pino';

/**
 * App logger (BACKEND_ARCHITECTURE.md §8 — logging).
 * Silent in tests to keep output deterministic; LOG_LEVEL elsewhere.
 */
const level = process.env.NODE_ENV === 'test' ? 'silent' : process.env.LOG_LEVEL || 'info';

export const logger = pino({ level });
export default logger;
