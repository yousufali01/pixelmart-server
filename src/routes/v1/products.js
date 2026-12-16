import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as productController from '../../controllers/productController.js';

/**
 * /api/v1/products — public catalog endpoints (API_SPECIFICATION.md §2).
 * Order matters: `/featured`, `/trending`, and `/:id/preview` are declared
 * before `/:slug` so static segments are never captured as slugs.
 */
const router = Router();

router.get('/', asyncHandler(productController.listPublic));
router.get('/featured', asyncHandler(productController.listFeatured));
router.get('/trending', asyncHandler(productController.listTrending));
router.get('/:id/preview', asyncHandler(productController.getPreview));
router.get('/:slug', asyncHandler(productController.getPublicBySlug));

export default router;
