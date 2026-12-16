import { Router } from 'express';
import authRouter from './auth.js';
import sellerApplicationsRouter from './sellerApplications.js';
import adminRouter from './admin.js';
import categoriesRouter from './categories.js';
import productsRouter from './products.js';
import sellerProductsRouter from './sellerProducts.js';

/**
 * Versioned business API router (API_SPECIFICATION.md).
 * Mount resource routers here as phases land:
 *   auth ✓, seller-applications ✓, admin ✓, categories ✓, products ✓, seller/products ✓,
 *   orders, payments, downloads, reviews, dashboards, recommendations.
 */
const router = Router();

router.use('/auth', authRouter);
router.use('/seller-applications', sellerApplicationsRouter);
router.use('/admin', adminRouter);
router.use('/categories', categoriesRouter);
router.use('/products', productsRouter);
router.use('/seller/products', sellerProductsRouter);

export default router;
