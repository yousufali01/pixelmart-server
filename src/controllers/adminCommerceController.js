import * as service from '../services/adminCommerceService.js';
import { adminOrdersQuerySchema, adminPaymentsQuerySchema } from '../validators/adminCommerceValidators.js';
import { ok } from '../utils/response.js';

/** GET /v1/admin/orders */
export async function listOrders(req, res) {
  const { items, meta } = await service.listAdminOrders(adminOrdersQuerySchema.parse(req.query));
  return ok(res, items, meta);
}

/** GET /v1/admin/orders/:id */
export async function getOrder(req, res) {
  return ok(res, await service.getAdminOrder(req.params.id));
}

/** GET /v1/admin/payments */
export async function listPayments(req, res) {
  const { items, meta } = await service.listAdminPayments(adminPaymentsQuerySchema.parse(req.query));
  return ok(res, items, meta);
}

/** GET /v1/admin/payments/:id */
export async function getPayment(req, res) {
  return ok(res, await service.getAdminPayment(req.params.id));
}

/** GET /v1/admin/commission — fixed 10%, read-only. */
export async function getCommission(req, res) {
  return ok(res, service.getCommissionSettings());
}
