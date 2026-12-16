import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth } from '../../auth/guards.js';
import * as downloadController from '../../controllers/downloadController.js';

/** /api/v1/downloads — buyer purchase entitlements & signed download minting. */
const router = Router();

router.use(requireAuth);

router.get('/', asyncHandler(downloadController.listMine));
router.post('/:orderId/:itemId', asyncHandler(downloadController.mintToken));

export default router;
