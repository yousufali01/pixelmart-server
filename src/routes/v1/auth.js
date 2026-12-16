import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth } from '../../auth/guards.js';
import { createAuthLimiter } from '../../middlewares/rateLimit.js';
import * as authController from '../../controllers/authController.js';

/**
 * /api/v1/auth — wrapper endpoints around Better Auth (API_SPECIFICATION.md §1).
 * Native Better Auth routes stay available at /api/auth/* (mounted in app.js).
 * register/login get the stricter auth rate limit (spec: auth 5/min).
 */
const router = Router();
const registerLimiter = createAuthLimiter();
const loginLimiter = createAuthLimiter();

router.post('/register', registerLimiter, asyncHandler(authController.register));
router.post('/login', loginLimiter, asyncHandler(authController.login));
router.post('/logout', asyncHandler(authController.logout));
router.post('/refresh', asyncHandler(authController.refresh));
router.get('/me', requireAuth, asyncHandler(authController.me));
router.patch('/me', requireAuth, asyncHandler(authController.updateMe));

export default router;
