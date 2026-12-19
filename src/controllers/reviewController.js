import * as reviewService from '../services/reviewService.js';
import {
  createReviewSchema,
  updateReviewSchema,
  replyReviewSchema,
  moderateReviewSchema,
  listProductReviewsQuerySchema,
  listMyReviewsQuerySchema,
  adminReviewsQuerySchema,
  deleteReviewSchema,
} from '../validators/reviewValidators.js';
import { ok, created } from '../utils/response.js';

/** GET /v1/reviews/recent — public latest published reviews across products. */
export async function listRecent(req, res) {
  const { items, meta } = await reviewService.listRecentReviews(req.query);
  return ok(res, items, meta);
}

/** GET /v1/products/:id/reviews — public published reviews for a product. */
export async function listByProduct(req, res) {
  const query = listProductReviewsQuerySchema.parse(req.query);
  const { items, meta } = await reviewService.listProductReviews(req.params.id, query);
  return ok(res, items, meta);
}

/** POST /v1/products/:id/reviews — verified buyer creates a review. */
export async function createForProduct(req, res) {
  const body = createReviewSchema.parse(req.body);
  const review = await reviewService.createReview({
    productId: req.params.id,
    buyerId: req.auth.userId,
    data: body,
  });
  return created(res, review);
}

/** GET /v1/reviews/mine — buyer's own reviews. */
export async function listMine(req, res) {
  const query = listMyReviewsQuerySchema.parse(req.query);
  const { items, meta } = await reviewService.listMyReviews(req.auth.userId, query);
  return ok(res, items, meta);
}

/** PATCH /v1/reviews/:id — author edits own review. */
export async function update(req, res) {
  const body = updateReviewSchema.parse(req.body);
  const review = await reviewService.updateReview({ id: req.params.id, data: body });
  return ok(res, review);
}

/** DELETE /v1/reviews/:id — author or admin removes review. */
export async function remove(req, res) {
  const { reason } = deleteReviewSchema.parse({ reason: req.body?.reason ?? req.query?.reason ?? '' });
  const result = await reviewService.deleteReview(req.params.id, {
    actorId: req.auth.userId,
    isAdmin: req.auth.role === 'admin',
    reason,
  });
  return ok(res, result);
}

/** POST /v1/reviews/:id/reply — seller (product owner) or admin replies. */
export async function reply(req, res) {
  const body = replyReviewSchema.parse(req.body);
  const review = await reviewService.replyToReview({
    id: req.params.id,
    callerId: req.auth.userId,
    isAdmin: req.auth.role === 'admin',
    text: body.text,
  });
  return ok(res, review);
}

/** GET /v1/admin/reviews — admin review moderation queue. */
export async function listAdmin(req, res) {
  const query = adminReviewsQuerySchema.parse(req.query);
  const { items, meta } = await reviewService.listAdminReviews(query);
  return ok(res, items, meta);
}

/** POST /v1/admin/reviews/:id/hide — admin hides or republishes a review. */
export async function hideAdmin(req, res) {
  const body = moderateReviewSchema.parse(req.body ?? {});
  const review = await reviewService.moderateReviewStatus({
    id: req.params.id,
    status: body.status,
    reason: body.reason,
    adminId: req.auth.userId,
  });
  return ok(res, review);
}
