import mongoose from 'mongoose';
import { logger } from './logger.js';

/**
 * Run `operations(session)` in a MongoDB transaction when the topology supports
 * it (Atlas/replica set). Standalone mongod rejects transaction numbers —
 * falls back to sequential writes (`session = null`) for local dev.
 * @param {(session: import('mongoose').ClientSession | null) => Promise<T>} operations
 * @returns {Promise<T>}
 * @template T
 */
export async function runTransaction(operations) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await operations(session);
    });
    return result;
  } catch (err) {
    const unsupported =
      err?.code === 20 ||
      /Transaction numbers are only allowed|does not support transactions/i.test(err?.message || '');
    if (!unsupported) throw err;
    logger.warn('MongoDB transactions unavailable (standalone) — running operations sequentially');
    return operations(null);
  } finally {
    await session.endSession();
  }
}
