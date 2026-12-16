import { Router } from 'express';

/**
 * Versioned business API router (API_SPECIFICATION.md).
 * Mount resource routers here as phases land:
 *   auth, products, categories, seller-applications, orders, payments,
 *   downloads, reviews, dashboards, recommendations, admin.
 */
const router = Router();

export default router;
