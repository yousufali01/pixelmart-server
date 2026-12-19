import * as reviewService from '../services/reviewService.js';
import * as sellerProfileService from '../services/sellerProfileService.js';
import { sellerReviewsQuerySchema, sellerProfileUpdateSchema } from '../validators/reviewValidators.js';
import { ok } from '../utils/response.js';

/** GET /v1/seller/reviews — reviews on the caller's own products. */
export async function listReviews(req, res) {
  const query = sellerReviewsQuerySchema.parse(req.query);
  const { items, meta } = await reviewService.listSellerReviews(req.auth.userId, query);
  return ok(res, items, meta);
}

/** GET /v1/seller/profile — the caller's store profile. */
export async function getProfile(req, res) {
  return ok(res, await sellerProfileService.getSellerProfile(req.auth.userId));
}

/** PATCH /v1/seller/profile — update the caller's store profile. */
export async function updateProfile(req, res) {
  const body = sellerProfileUpdateSchema.parse(req.body ?? {});
  return ok(res, await sellerProfileService.updateSellerProfile(req.auth.userId, body));
}
