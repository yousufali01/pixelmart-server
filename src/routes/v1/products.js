import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth } from '../../auth/guards.js';
import * as productController from '../../controllers/productController.js';
import * as reviewController from '../../controllers/reviewController.js';

/**
 * /api/v1/products — public catalog endpoints (API_SPECIFICATION.md §2, §8).
 * Order matters: `/featured`, `/trending`, `/:id/preview`, and `/:id/reviews`
 * are declared before `/:slug` so static/nested segments never match as slugs.
 */
const router = Router();

router.get('/', asyncHandler(productController.listPublic));
router.get('/featured', asyncHandler(productController.listFeatured));
router.get('/trending', asyncHandler(productController.listTrending));
router.get('/:id/preview', asyncHandler(productController.getPreview));
router.get('/:id/reviews', asyncHandler(reviewController.listByProduct));
router.post('/:id/reviews', requireAuth, asyncHandler(reviewController.createForProduct));
router.get('/:slug', asyncHandler(productController.getPublicBySlug));

export default router;
