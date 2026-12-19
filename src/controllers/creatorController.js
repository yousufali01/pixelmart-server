import * as creatorService from '../services/creatorService.js';
import { ok } from '../utils/response.js';
import { ApiError } from '../utils/ApiError.js';

/** GET /v1/creators — public featured creators ranked by approved product count. */
export async function list(req, res) {
  const { items, meta } = await creatorService.listFeaturedCreators(req.query);
  return ok(res, items, meta);
}

/** GET /v1/creators/:id — public profile of one active seller. */
export async function getById(req, res) {
  const creator = await creatorService.getPublicCreator(req.params.id);
  if (!creator) throw new ApiError(404, 'Seller not found');
  return ok(res, creator);
}
