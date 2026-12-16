import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole } from '../../auth/guards.js';
import * as adminUserController from '../../controllers/adminUserController.js';

/** /api/v1/admin — admin-only management endpoints (API_SPECIFICATION.md §11). */
const router = Router();

router.get('/users', requireAuth, requireRole('admin'), asyncHandler(adminUserController.listUsers));
router.get('/users/:id', requireAuth, requireRole('admin'), asyncHandler(adminUserController.getUser));
router.patch('/users/:id', requireAuth, requireRole('admin'), asyncHandler(adminUserController.updateUser));

export default router;
