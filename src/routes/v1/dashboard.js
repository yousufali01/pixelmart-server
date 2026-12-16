import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole } from '../../auth/guards.js';
import * as dashboardController from '../../controllers/dashboardController.js';

/** /api/v1/dashboard — live read-only aggregation dashboards (API_SPECIFICATION.md §9). */
const router = Router();

router.use(requireAuth);

router.get('/buyer', asyncHandler(dashboardController.buyer));
router.get('/seller', requireRole('seller', 'admin'), asyncHandler(dashboardController.seller));
router.get('/admin', requireRole('admin'), asyncHandler(dashboardController.admin));

export default router;
