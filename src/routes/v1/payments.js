import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireOwnership, requireRole } from '../../auth/guards.js';
import { createCheckoutLimiter } from '../../middlewares/rateLimit.js';
import { getRawPaymentById } from '../../services/paymentService.js';
import * as paymentController from '../../controllers/paymentController.js';

/**
 * /api/v1/payments — Stripe Checkout & verified webhook (API_SPECIFICATION.md §6).
 * `/webhook` uses the raw Buffer mounted before express.json() in app.js.
 */
const router = Router();
const checkoutLimiter = createCheckoutLimiter();

const ownsPayment = requireOwnership(async (req) => {
  const payment = await getRawPaymentById(req.params.id);
  return payment?.buyerId ?? null;
});

router.post('/webhook', asyncHandler(paymentController.webhook));
router.post('/checkout', checkoutLimiter, requireAuth, requireRole('buyer'), asyncHandler(paymentController.checkout));
router.get('/session/:sessionId', requireAuth, asyncHandler(paymentController.getSessionStatus));
router.get('/:id', requireAuth, ownsPayment, asyncHandler(paymentController.getById));

export default router;
