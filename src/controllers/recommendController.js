import * as recommendService from '../services/recommendService.js';
import { aiRecommendQuerySchema, relatedOrForYouQuerySchema } from '../validators/recommendValidators.js';
import { ok } from '../utils/response.js';

/** GET /v1/recommendations/ai?query=... — natural-language AI Asset Finder. */
export async function aiFinder(req, res) {
  const { query, limit } = aiRecommendQuerySchema.parse(req.query);
  const result = await recommendService.findAiRecommendations({ query, limit });
  return ok(res, result);
}

/** GET /v1/recommendations/related/:productId — similar approved products. */
export async function related(req, res) {
  const { limit } = relatedOrForYouQuerySchema.parse(req.query);
  const result = await recommendService.findRelatedProducts({
    productId: req.params.productId,
    limit,
  });
  return ok(res, result);
}

/** GET /v1/recommendations/for-you — buyer history-based recommendations. */
export async function forYou(req, res) {
  const { limit } = relatedOrForYouQuerySchema.parse(req.query);
  const result = await recommendService.findForYouProducts({
    buyerId: req.auth.userId,
    limit,
  });
  return ok(res, result);
}
