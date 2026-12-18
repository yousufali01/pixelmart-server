import * as creatorService from '../services/creatorService.js';
import { ok } from '../utils/response.js';

/** GET /v1/creators — public featured creators ranked by approved product count. */
export async function list(req, res) {
  const { items, meta } = await creatorService.listFeaturedCreators(req.query);
  return ok(res, items, meta);
}
