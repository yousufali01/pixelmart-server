import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as creatorController from '../../controllers/creatorController.js';

/** /api/v1/creators — public featured creators list. */
const router = Router();

router.get('/', asyncHandler(creatorController.list));

export default router;
