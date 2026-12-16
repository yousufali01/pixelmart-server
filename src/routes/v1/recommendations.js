import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth } from '../../auth/guards.js';
import { createAiLimiter } from '../../middlewares/rateLimit.js';
import * as recommendController from '../../controllers/recommendController.js';

/** /api/v1/recommendations — AI Asset Finder & related/personalized recommendations (API_SPECIFICATION.md §10). */
const router = Router();
const aiLimiter = createAiLimiter();

router.get('/ai', aiLimiter, asyncHandler(recommendController.aiFinder));
router.get('/related/:productId', asyncHandler(recommendController.related));
router.get('/for-you', requireAuth, asyncHandler(recommendController.forYou));

export default router;
