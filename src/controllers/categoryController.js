import * as categoryService from '../services/categoryService.js';
import { createCategorySchema, updateCategorySchema } from '../validators/categoryValidators.js';
import { ok, created } from '../utils/response.js';

/** GET /v1/categories — public list for catalog filters. */
export async function list(req, res) {
  const categories = await categoryService.listCategories();
  return ok(res, categories);
}

/** POST /v1/admin/categories — admin creates a category. */
export async function create(req, res) {
  const body = createCategorySchema.parse(req.body);
  const category = await categoryService.createCategory(body);
  return created(res, category);
}

/** PATCH /v1/admin/categories/:id — admin updates name/slug/description. */
export async function update(req, res) {
  const body = updateCategorySchema.parse(req.body);
  const category = await categoryService.updateCategory(req.params.id, body);
  return ok(res, category);
}

/** DELETE /v1/admin/categories/:id — admin deletes unused category. */
export async function remove(req, res) {
  const result = await categoryService.deleteCategory(req.params.id);
  return ok(res, result);
}
