let cachedApp = null;
let depsReady = false;
let initPromise = null;

async function getApp() {
  if (cachedApp && depsReady) return cachedApp;

  if (!initPromise) {
    initPromise = (async () => {
      const [{ connectDB }, { initAuth }, { createApp }] = await Promise.all([
        import('../src/config/db.js'),
        import('../src/auth/betterAuth.js'),
        import('../src/app.js'),
      ]);

      try {
        await connectDB();
        await initAuth();
        depsReady = true;
        cachedApp = createApp();
        return cachedApp;
      } catch (err) {
        console.error('Vercel startup dependency unreachable — serving in degraded mode:', err);
        depsReady = false;
        return createApp();
      }
    })().finally(() => {
      initPromise = null;
    });
  }

  return initPromise;
}

/**
 * Vercel Serverless Function entrypoint.
 * Initializes MongoDB + Better Auth once per cold start, then delegates to Express.
 * Falls back to degraded mode (matching src/server.js) if DB/Auth is temporarily unreachable.
 */
export default async function handler(req, res) {
  try {
    const app = await getApp();
    return await new Promise((resolve) => {
      res.on('finish', resolve);
      res.on('close', resolve);
      app(req, res);
    });
  } catch (err) {
    console.error('Vercel function boot error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: err?.message || 'Internal server error',
      });
    }
  }
}
