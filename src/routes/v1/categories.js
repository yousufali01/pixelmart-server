import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as categoryController from '../../controllers/categoryController.js';

/** /api/v1/categories — public category list (API_SPECIFICATION.md §3). */
const router = Router();

router.get('/', asyncHandler(categoryController.list));

export default router;
