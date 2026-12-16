import { env } from './config/env.js'; // validates config; exits with a clear message on failure
import { createApp } from './app.js';
import { connectDB, disconnectDB } from './config/db.js';
import { initAuth, closeAuth } from './auth/betterAuth.js';
import { logger } from './utils/logger.js';

try {
  await connectDB();
  await initAuth(); // Better Auth needs the DB — before createApp() mounts its handler
} catch (err) {
  if (env.NODE_ENV === 'production') {
    logger.fatal({ err }, 'Startup dependency failed — exiting');
    process.exit(1);
  }
  // Dev/test: boot anyway; /health → 503 and /api/auth → 503 until the DB is reachable.
  logger.error({ err }, 'Startup dependency unreachable — starting in degraded mode');
}

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'PixelMart server listening');
});

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down');
  server.close(async () => {
    await Promise.all([disconnectDB().catch(() => {}), closeAuth().catch(() => {})]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref(); // force-exit if stuck
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => logger.fatal({ err: reason }, 'Unhandled promise rejection'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception — exiting');
  process.exit(1);
});
