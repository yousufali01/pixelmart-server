import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireOwnership, verifyAdmin, verifyBuyer } from '../../auth/guards.js';
import * as controller from '../../controllers/sellerApplicationController.js';
import { getApplicationById } from '../../services/sellerApplicationService.js';

/**
 * /api/v1/seller-applications (API_SPECIFICATION.md §4).
 * Order matters: `/me` is declared before `/:id` so it never matches as an id.
 */
const router = Router();

router.post('/', verifyBuyer, asyncHandler(controller.create));
router.get('/me', requireAuth, asyncHandler(controller.me));
router.get('/', verifyAdmin, asyncHandler(controller.list));
router.get(
  '/:id',
  requireAuth,
  requireOwnership(async (req) => {
    const application = await getApplicationById(req.params.id);
    return application?.applicantId ?? null; // null → 404 from the middleware
  }),
  asyncHandler(controller.getById),
);
router.post('/:id/approve', verifyAdmin, asyncHandler(controller.approve));
router.post('/:id/reject', verifyAdmin, asyncHandler(controller.reject));

export default router;
