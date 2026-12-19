import * as dashboardService from '../services/dashboardService.js';
import { sellerDashboardQuerySchema, adminStatsQuerySchema, adminDashboardQuerySchema } from '../validators/dashboardValidators.js';
import { ok } from '../utils/response.js';

/** GET /v1/dashboard/buyer — buyer purchase & download summary. */
export async function buyer(req, res) {
  const data = await dashboardService.getBuyerDashboard(req.auth.userId);
  return ok(res, data);
}

/** GET /v1/dashboard/seller — seller 90% revenue, trend, top products & store status. */
export async function seller(req, res) {
  const query = sellerDashboardQuerySchema.parse(req.query);
  const data = await dashboardService.getSellerDashboard(req.auth.userId, query);
  return ok(res, data);
}

/** GET /v1/dashboard/admin — platform-wide live aggregations. */
export async function admin(req, res) {
  const query = adminDashboardQuerySchema.parse(req.query);
  const data = await dashboardService.getAdminDashboard(query);
  return ok(res, data);
}

/** GET /v1/admin/stats — time-ranged admin KPIs. */
export async function adminStats(req, res) {
  const query = adminStatsQuerySchema.parse(req.query);
  const data = await dashboardService.getAdminStats(query);
  return ok(res, data);
}
