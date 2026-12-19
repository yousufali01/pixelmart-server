import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as creatorController from '../../controllers/creatorController.js';

/** /api/v1/creators — public featured creators and seller profiles. */
const router = Router();

router.get('/', asyncHandler(creatorController.list));
router.get('/:id', asyncHandler(creatorController.getById));

export default router;
