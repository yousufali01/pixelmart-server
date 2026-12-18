import * as productService from '../services/productService.js';
import {
  createProductSchema,
  updateProductSchema,
  listProductsQuerySchema,
  featuredOrTrendingQuerySchema,
  sellerProductsQuerySchema,
  adminProductsQuerySchema,
  approveProductSchema,
  rejectProductSchema,
  archiveProductSchema,
  featureProductSchema,
} from '../validators/productValidators.js';
import { ok, created } from '../utils/response.js';

/** GET /v1/products — public catalog with search, filters, sorting, pagination. */
export async function listPublic(req, res) {
  const query = listProductsQuerySchema.parse(req.query);
  const { items, meta } = await productService.listPublicProducts(query);
  return ok(res, items, meta);
}

/** GET /v1/products/featured — public featured approved products. */
export async function listFeatured(req, res) {
  const query = featuredOrTrendingQuerySchema.parse(req.query);
  const { items, meta } = await productService.listFeaturedProducts(query);
  return ok(res, items, meta);
}

/** GET /v1/products/trending — public trending approved products. */
export async function listTrending(req, res) {
  const query = featuredOrTrendingQuerySchema.parse(req.query);
  const { items, meta } = await productService.listTrendingProducts(query);
  return ok(res, items, meta);
}

/** GET /v1/products/:slug — public approved product detail + seller profile. */
export async function getPublicBySlug(req, res) {
  const product = await productService.getPublicProductBySlug(req.params.slug);
  return ok(res, product);
}

/** GET /v1/products/:id/preview — public preview metadata + short-lived signed token. */
export async function getPreview(req, res) {
  const preview = await productService.getPublicProductPreview(req.params.id);
  return ok(res, preview);
}

/** GET /v1/seller/products — seller's own products (all statuses). */
export async function listSeller(req, res) {
  const query = sellerProductsQuerySchema.parse(req.query);
  const { items, meta } = await productService.listSellerProducts(req.auth.userId, query);
  return ok(res, items, meta);
}

/** GET /v1/seller/products/:id — own product detail including private file metadata. */
export async function getSellerById(req, res) {
  const product = await productService.getSellerProductById(req.params.id);
  return ok(res, product);
}

/** POST /v1/seller/products — seller creates a product (draft or pending_review). */
export async function createSeller(req, res) {
  const body = createProductSchema.parse(req.body);
  const product = await productService.createProduct({ sellerId: req.auth.userId, data: body });
  return created(res, product);
}

/** PATCH /v1/seller/products/:id — seller updates whitelisted fields on own product. */
export async function updateSeller(req, res) {
  const body = updateProductSchema.parse(req.body);
  const product = await productService.updateProduct({
    id: req.params.id,
    data: body,
    actor: { userId: req.auth.userId, isAdmin: req.auth.role === 'admin' },
  });
  return ok(res, product);
}

/** POST /v1/seller/products/:id/submit — submit draft or rejected product for review. */
export async function submitSeller(req, res) {
  const product = await productService.submitProduct(req.params.id);
  return ok(res, product);
}

/** DELETE /v1/seller/products/:id — archive own product. */
export async function archiveSeller(req, res) {
  const product = await productService.archiveProductBySeller(req.params.id);
  return ok(res, product);
}

/** GET /v1/admin/products — admin queue across all statuses. */
export async function listAdmin(req, res) {
  const query = adminProductsQuerySchema.parse(req.query);
  const { items, meta } = await productService.listAdminProducts(query);
  return ok(res, items, meta);
}

/** GET /v1/admin/products/:id — admin full product detail. */
export async function getAdminById(req, res) {
  const product = await productService.getAdminProductById(req.params.id);
  return ok(res, product);
}

/** POST /v1/admin/products/:id/approve — admin approves a product. */
export async function approveAdmin(req, res) {
  const body = approveProductSchema.parse(req.body ?? {});
  const product = await productService.approveProduct({
    id: req.params.id,
    adminId: req.auth.userId,
    note: body.note,
  });
  return ok(res, product);
}

/** POST /v1/admin/products/:id/reject — admin rejects a product with a reason. */
export async function rejectAdmin(req, res) {
  const body = rejectProductSchema.parse(req.body ?? {});
  const product = await productService.rejectProduct({
    id: req.params.id,
    adminId: req.auth.userId,
    reason: body.reason,
  });
  return ok(res, product);
}

/** POST /v1/admin/products/:id/archive — admin archives a product. */
export async function archiveAdmin(req, res) {
  const body = archiveProductSchema.parse(req.body ?? {});
  const product = await productService.archiveProductByAdmin({
    id: req.params.id,
    adminId: req.auth.userId,
    reason: body.reason,
  });
  return ok(res, product);
}

/** DELETE /v1/admin/products/:id — admin permanently deletes a never-ordered product. */
export async function deleteAdmin(req, res) {
  const result = await productService.deleteProductByAdmin({ id: req.params.id });
  return ok(res, result);
}

/** PATCH /v1/admin/products/:id/feature — admin toggles/sets featured flag. */
export async function featureAdmin(req, res) {
  const body = featureProductSchema.parse(req.body ?? {});
  const product = await productService.featureProduct({
    id: req.params.id,
    isFeatured: body.isFeatured,
  });
  return ok(res, product);
}
