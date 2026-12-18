import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole, requireOwnership } from '../../auth/guards.js';
import { getRawReviewById } from '../../services/reviewService.js';
import * as reviewController from '../../controllers/reviewController.js';

/** /api/v1/reviews — verified-buyer review management & seller replies (API_SPECIFICATION.md §8). */
const router = Router();

const ownsReviewOnly = requireOwnership(
  async (req) => {
    const review = await getRawReviewById(req.params.id);
    return review?.buyerId ?? null;
  },
  { allowAdmin: false },
);

const ownsReviewOrAdmin = requireOwnership(
  async (req) => {
    const review = await getRawReviewById(req.params.id);
    return review?.buyerId ?? null;
  },
  { allowAdmin: true },
);

// Public route must be registered before the router-level auth guard.
router.get('/recent', asyncHandler(reviewController.listRecent));

router.use(requireAuth);

router.get('/mine', asyncHandler(reviewController.listMine));
router.patch('/:id', ownsReviewOnly, asyncHandler(reviewController.update));
router.delete('/:id', ownsReviewOrAdmin, asyncHandler(reviewController.remove));
router.post('/:id/reply', requireRole('seller', 'admin'), asyncHandler(reviewController.reply));

export default router;
