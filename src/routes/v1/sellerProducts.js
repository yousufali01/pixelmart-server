import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole, requireOwnership } from '../../auth/guards.js';
import { getRawProductById } from '../../services/productService.js';
import * as productController from '../../controllers/productController.js';

/**
 * /api/v1/seller/products — seller-owned catalog management (API_SPECIFICATION.md §2).
 * All routes require seller or admin role; per-item routes enforce ownership.
 */
const router = Router();

const ownsProduct = requireOwnership(async (req) => {
  const product = await getRawProductById(req.params.id);
  return product?.sellerId ?? null;
});

router.use(requireAuth, requireRole('seller', 'admin'));

router.get('/', asyncHandler(productController.listSeller));
router.post('/', asyncHandler(productController.createSeller));
router.get('/:id', ownsProduct, asyncHandler(productController.getSellerById));
router.patch('/:id', ownsProduct, asyncHandler(productController.updateSeller));
router.delete('/:id', ownsProduct, asyncHandler(productController.archiveSeller));
router.post('/:id/submit', ownsProduct, asyncHandler(productController.submitSeller));

export default router;
