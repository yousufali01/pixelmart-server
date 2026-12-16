import * as orderService from '../services/orderService.js';
import {
  createOrderSchema,
  listOrdersQuerySchema,
  fulfillOrderItemSchema,
} from '../validators/orderValidators.js';
import { ok, created } from '../utils/response.js';

/** POST /v1/orders — create a pending order priced strictly on the server. */
export async function create(req, res) {
  const body = createOrderSchema.parse(req.body);
  const order = await orderService.createOrder({
    buyerId: req.auth.userId,
    items: body.items,
    billingDetails: body.billingDetails,
  });
  return created(res, order);
}

/** GET /v1/orders — buyer's order history, paginated. */
export async function listMine(req, res) {
  const query = listOrdersQuerySchema.parse(req.query);
  const { items, meta } = await orderService.listBuyerOrders(req.auth.userId, query);
  return ok(res, items, meta);
}

/** GET /v1/orders/:id — owner or admin (ownership middleware ran first). */
export async function getById(req, res) {
  const order = await orderService.getOrderById(req.params.id);
  return ok(res, order);
}

/** GET /v1/seller/orders — orders containing seller's own items. */
export async function listSeller(req, res) {
  const query = listOrdersQuerySchema.parse(req.query);
  const { items, meta } = await orderService.listSellerOrders(req.auth.userId, query);
  return ok(res, items, meta);
}

/** PATCH /v1/seller/orders/:orderId/items/:itemId — mark paid item as fulfilled. */
export async function fulfillItem(req, res) {
  fulfillOrderItemSchema.parse(req.body ?? {});
  const order = await orderService.fulfillSellerOrderItem({
    orderId: req.params.orderId,
    itemId: req.params.itemId,
    sellerId: req.auth.userId,
    isAdmin: req.auth.role === 'admin',
  });
  return ok(res, order);
}
