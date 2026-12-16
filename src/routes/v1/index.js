import { Router } from 'express';
import authRouter from './auth.js';
import sellerApplicationsRouter from './sellerApplications.js';
import adminRouter from './admin.js';

/**
 * Versioned business API router (API_SPECIFICATION.md).
 * Mount resource routers here as phases land:
 *   auth ✓, seller-applications ✓, admin ✓,
 *   products, categories, orders, payments, downloads, reviews, dashboards,
 *   recommendations.
 */
const router = Router();

router.use('/auth', authRouter);
router.use('/seller-applications', sellerApplicationsRouter);
router.use('/admin', adminRouter);

export default router;
