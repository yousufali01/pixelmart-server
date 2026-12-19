import { Router } from 'express';
import authRouter from './auth.js';
import sellerApplicationsRouter from './sellerApplications.js';
import adminRouter from './admin.js';
import categoriesRouter from './categories.js';
import productsRouter from './products.js';
import sellerProductsRouter from './sellerProducts.js';
import uploadsRouter from './uploads.js';
import ordersRouter from './orders.js';
import sellerOrdersRouter from './sellerOrders.js';
import sellerRouter from './seller.js';
import paymentsRouter from './payments.js';
import downloadsRouter from './downloads.js';
import reviewsRouter from './reviews.js';
import dashboardRouter from './dashboard.js';
import recommendationsRouter from './recommendations.js';
import creatorsRouter from './creators.js';

/**
 * Versioned business API router (API_SPECIFICATION.md).
 * Mount resource routers here as phases land:
 *   auth ✓, seller-applications ✓, admin ✓, categories ✓, products ✓,
 *   seller/products ✓, seller/uploads ✓, orders ✓, seller/orders ✓,
 *   payments ✓, downloads ✓, reviews ✓, dashboard ✓, recommendations ✓.
 */
const router = Router();

router.use('/auth', authRouter);
router.use('/seller-applications', sellerApplicationsRouter);
router.use('/admin', adminRouter);
router.use('/categories', categoriesRouter);
router.use('/products', productsRouter);
router.use('/seller/products', sellerProductsRouter);
router.use('/seller/uploads', uploadsRouter);
router.use('/orders', ordersRouter);
router.use('/seller/orders', sellerOrdersRouter);
router.use('/seller', sellerRouter);
router.use('/payments', paymentsRouter);
router.use('/downloads', downloadsRouter);
router.use('/reviews', reviewsRouter);
router.use('/dashboard', dashboardRouter);
router.use('/recommendations', recommendationsRouter);
router.use('/creators', creatorsRouter);

export default router;
