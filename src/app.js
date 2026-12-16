import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { env } from './config/env.js';
import { requestLogger } from './middlewares/requestLogger.js';
import { apiLimiter } from './middlewares/rateLimit.js';
import { notFound } from './middlewares/notFound.js';
import { errorHandler } from './middlewares/errorHandler.js';
import healthRouter from './routes/health.js';
import v1Router from './routes/v1/index.js';

/** Allowlist check: browser origins must be in CLIENT_ORIGIN; non-browser clients pass. */
function corsOrigin(origin, callback) {
  if (!origin) return callback(null, true); // curl / server-to-server (no Origin header)
  if (env.CORS_ORIGINS.includes('*')) return callback(null, true);
  return callback(null, env.CORS_ORIGINS.includes(origin));
}

/**
 * Express app assembly — no listen(), no DB connection (src/server.js owns both).
 * Pipeline: helmet → cors → body parsers → request log → /api rate limit
 *           → routes → 404 → centralized error handler.
 */
export function createApp() {
  const app = express();

  app.set('trust proxy', 1); // correct client IPs for rate limiting behind a proxy
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(cors({ origin: corsOrigin, credentials: true, optionsSuccessStatus: 200 }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(requestLogger);

  app.use('/api', apiLimiter);
  app.use('/health', healthRouter);
  app.use('/api/v1', v1Router);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
