import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole } from '../../auth/guards.js';
import * as adminUserController from '../../controllers/adminUserController.js';
import * as categoryController from '../../controllers/categoryController.js';
import * as productController from '../../controllers/productController.js';
import * as adminCommerceController from '../../controllers/adminCommerceController.js';
import * as paymentController from '../../controllers/paymentController.js';
import * as reviewController from '../../controllers/reviewController.js';
import * as dashboardController from '../../controllers/dashboardController.js';

/** /api/v1/admin — admin-only management endpoints (API_SPECIFICATION.md §2, §3, §6, §8, §11). */
const router = Router();

router.use(requireAuth, requireRole('admin'));

// Users
router.get('/users', asyncHandler(adminUserController.listUsers));
router.get('/users/:id', asyncHandler(adminUserController.getUser));
router.patch('/users/:id', asyncHandler(adminUserController.updateUser));

// Categories
router.post('/categories', asyncHandler(categoryController.create));
router.patch('/categories/:id', asyncHandler(categoryController.update));
router.delete('/categories/:id', asyncHandler(categoryController.remove));

// Products moderation
router.get('/products', asyncHandler(productController.listAdmin));
router.get('/products/:id', asyncHandler(productController.getAdminById));
router.post('/products/:id/approve', asyncHandler(productController.approveAdmin));
router.post('/products/:id/reject', asyncHandler(productController.rejectAdmin));
router.post('/products/:id/archive', asyncHandler(productController.archiveAdmin));
router.delete('/products/:id', asyncHandler(productController.deleteAdmin));
router.patch('/products/:id/feature', asyncHandler(productController.featureAdmin));

// Orders (read-only: no endpoint sets an order to paid)
router.get('/orders', asyncHandler(adminCommerceController.listOrders));
router.get('/orders/:id', asyncHandler(adminCommerceController.getOrder));

// Payments & refunds (read-only except refunds; payments are marked paid only by verified Stripe events)
router.get('/payments', asyncHandler(adminCommerceController.listPayments));
router.get('/payments/:id', asyncHandler(adminCommerceController.getPayment));
router.post('/payments/:id/refund', asyncHandler(paymentController.refund));

// Commission: fixed 10%, read-only
router.get('/commission', asyncHandler(adminCommerceController.getCommission));

// Reviews moderation
router.get('/reviews', asyncHandler(reviewController.listAdmin));
router.post('/reviews/:id/hide', asyncHandler(reviewController.hideAdmin));
router.delete('/reviews/:id', asyncHandler(reviewController.remove));

// Platform stats
router.get('/stats', asyncHandler(dashboardController.adminStats));

export default router;
