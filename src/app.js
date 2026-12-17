import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { env } from './config/env.js';
import { connectDB } from './config/db.js';
import { createAuthHandler, initAuth } from './auth/betterAuth.js';
import { requestLogger } from './middlewares/requestLogger.js';
import { apiLimiter } from './middlewares/rateLimit.js';
import { notFound } from './middlewares/notFound.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { asyncHandler } from './utils/asyncHandler.js';
import * as downloadController from './controllers/downloadController.js';
import healthRouter from './routes/health.js';
import v1Router from './routes/v1/index.js';

const DEFAULT_ALLOWED_ORIGINS = new Set([
  'https://pixelmartclient.vercel.app',
  'https://pixelmartserver-three.vercel.app',
  'http://localhost:3000',
]);

/** Allowlist check: browser origins must be in CLIENT_ORIGIN; non-browser clients pass. */
function corsOrigin(origin, callback) {
  if (!origin) return callback(null, true); // curl / server-to-server (no Origin header)
  if (env.CORS_ORIGINS.includes('*')) return callback(null, true);
  return callback(null, env.CORS_ORIGINS.includes(origin) || DEFAULT_ALLOWED_ORIGINS.has(origin));
}

/**
 * Express app assembly — no listen(), no DB connection (src/server.js owns both).
 * Pipeline: helmet → cors → request log → /api rate limit
 *           → Better Auth handler (BEFORE body parsing — official requirement:
 *             body parsers consume the stream Better Auth reads)
 *           → body parsers → routes → 404 → centralized error handler.
 *
 * Call AFTER initAuth() so the auth handler is real; in degraded boot it mounts
 * a 503 fallback instead and the app still serves /health.
 */
export function createApp() {
  const app = express();

  app.set('trust proxy', 1); // correct client IPs for rate limiting behind a proxy
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(cors({ origin: corsOrigin, credentials: true, optionsSuccessStatus: 200 }));
  app.use(requestLogger);

  app.use('/api', apiLimiter);
  app.all('/api/auth/{*any}', createAuthHandler()); // Better Auth (sign-up/in/out, get-session…)

  // Stripe webhook requires the unparsed raw Buffer for signature verification.
  app.use('/api/v1/payments/webhook', express.raw({ type: 'application/json', limit: '1mb' }));

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  app.get('/', (_req, res) => {
    res.status(200).json({
      success: true,
      data: {
        name: 'PixelMart API',
        status: 'ok',
        health: '/health',
        api: '/api/v1',
      },
    });
  });

  app.use('/health', healthRouter);
  app.get('/download/:token', asyncHandler(downloadController.deliver));
  app.use('/api/v1', v1Router);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

let cachedServerlessApp = null;
let depsReady = false;
let initPromise = null;

async function getServerlessApp() {
  if (cachedServerlessApp && depsReady) return cachedServerlessApp;

  if (!initPromise) {
    initPromise = (async () => {
      try {
        await connectDB();
        await initAuth();
        depsReady = true;
        cachedServerlessApp = createApp();
        return cachedServerlessApp;
      } catch (err) {
        console.error('Serverless startup dependency unreachable — serving in degraded mode:', err);
        depsReady = false;
        return createApp();
      }
    })().finally(() => {
      initPromise = null;
    });
  }

  return initPromise;
}

/** Default export for Vercel / serverless entrypoints (also used by api/index.js). */
export default async function handler(req, res) {
  const app = await getServerlessApp();
  return new Promise((resolve) => {
    res.on('finish', resolve);
    res.on('close', resolve);
    app(req, res);
  });
}
