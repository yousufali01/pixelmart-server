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
 * @param {string} [uri] defaults to validated env.MONGO_URI
 * @param {{ timeoutMS?: number }} [options]
 */
export async function connectDB(uri = env.MONGO_URI, { timeoutMS = 5000 } = {}) {
  mongoose.set('strictQuery', true);
  bindConnectionListeners();
  const instance = await mongoose.connect(uri, { serverSelectionTimeoutMS: timeoutMS });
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
