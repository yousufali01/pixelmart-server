import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireOwnership, requireRole } from '../../auth/guards.js';
import { getRawOrderById } from '../../services/orderService.js';
import * as orderController from '../../controllers/orderController.js';

/** /api/v1/orders — buyer order creation & history (API_SPECIFICATION.md §5). */
const router = Router();

const ownsOrder = requireOwnership(async (req) => {
  const order = await getRawOrderById(req.params.id);
  return order?.buyerId ?? null;
});

router.use(requireAuth);

// Purchasing is buyer-only; order history stays readable for past purchases.
router.post('/', requireRole('buyer'), asyncHandler(orderController.create));
router.get('/', asyncHandler(orderController.listMine));
router.get('/:id', ownsOrder, asyncHandler(orderController.getById));

export default router;
