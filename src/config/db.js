import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

let listenersBound = false;

function bindConnectionListeners() {
  if (listenersBound) return;
  listenersBound = true;
  mongoose.connection.on('error', (err) => logger.error({ err }, 'MongoDB connection error'));
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'));
  mongoose.connection.on('reconnected', () => logger.info('MongoDB reconnected'));
}

/**
 * Connect to MongoDB (fail-fast unless called from the dev-degraded boot path).
 * When MONGODB_DB_NAME is set it wins over the URI path — the same resolution
 * Better Auth uses (src/auth/betterAuth.js) so both layers share one database.
 * @param {string} [uri] defaults to validated env.MONGO_URI
 * @param {{ timeoutMS?: number }} [options]
 */
export async function connectDB(uri = env.MONGO_URI, { timeoutMS = 5000 } = {}) {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  mongoose.set('strictQuery', true);
  bindConnectionListeners();
  const options = { serverSelectionTimeoutMS: timeoutMS };
  if (env.MONGODB_DB_NAME) options.dbName = env.MONGODB_DB_NAME;
  const instance = await mongoose.connect(uri, options);
  logger.info({ database: instance.connection.name }, 'MongoDB connected');
  return instance.connection;
}

export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect(); // 'disconnected' event listener logs the event
  }
}

/** @returns {'up'|'down'} — used by GET /health */
export function dbStatus() {
  return mongoose.connection.readyState === 1 ? 'up' : 'down';
}
