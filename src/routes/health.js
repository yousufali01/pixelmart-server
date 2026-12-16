import { Router } from 'express';
import { dbStatus } from '../config/db.js';

const router = Router();

/**
 * GET /health — liveness/readiness probe.
 * 200 when MongoDB is connected, 503 (degraded) otherwise.
 */
router.get('/', (_req, res) => {
  const db = dbStatus();
  const up = db === 'up';
  res.status(up ? 200 : 503).json({
    success: true,
    data: {
      status: up ? 'ok' : 'degraded',
      db,
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    },
  });
});

export default router;
