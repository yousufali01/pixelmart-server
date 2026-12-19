import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole } from '../../auth/guards.js';
import * as sellerController from '../../controllers/sellerController.js';

/**
 * /api/v1/seller — the caller's own reviews and store profile. Everything is
 * scoped to req.auth.userId, so a seller can never read another seller's data.
 */
const router = Router();

router.use(requireAuth, requireRole('seller', 'admin'));

router.get('/reviews', asyncHandler(sellerController.listReviews));
router.get('/profile', asyncHandler(sellerController.getProfile));
router.patch('/profile', asyncHandler(sellerController.updateProfile));

export default router;
