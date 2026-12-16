import { connectDB } from '../src/config/db.js';
import { initAuth } from '../src/auth/betterAuth.js';
import { createApp } from '../src/app.js';

let appPromise = null;

async function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      await connectDB();
      await initAuth();
      return createApp();
    })().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

/**
 * Vercel Serverless Function entrypoint.
 * Initializes MongoDB + Better Auth once per cold start, then delegates to Express.
 */
export default async function handler(req, res) {
  const app = await getApp();
  return app(req, res);
}
