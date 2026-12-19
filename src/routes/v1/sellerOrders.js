import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { verifySeller } from '../../auth/guards.js';
import * as orderController from '../../controllers/orderController.js';

/** /api/v1/seller/orders — seller order view & fulfillment (API_SPECIFICATION.md §5). */
const router = Router();

router.use(verifySeller);

router.get('/', asyncHandler(orderController.listSeller));
router.patch('/:orderId/items/:itemId', asyncHandler(orderController.fulfillItem));

export default router;
