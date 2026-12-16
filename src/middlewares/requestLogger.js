import pinoHttp from 'pino-http';
import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';

/** Request logging with credential redaction; /health stays quiet. */
export const requestLogger = pinoHttp({
  logger,
  genReqId: (req) => req.headers['x-request-id'] || randomUUID(),
  autoLogging: {
    ignore: (req) => req.url === '/health',
  },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    censor: '[REDACTED]',
  },
});
