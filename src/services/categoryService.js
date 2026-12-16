import mongoose from 'mongoose';
import { Category } from '../models/Category.js';
import { Product } from '../models/Product.js';
import { ApiError } from '../utils/ApiError.js';
import { slugify } from '../utils/slug.js';

/** Recompute and persist `productCount` for a category from approved products. */
export async function syncCategoryProductCount(slug) {
  if (!slug) return;
  const count = await Product.countDocuments({ category: slug, status: 'approved' });
  await Category.updateOne({ slug }, { $set: { productCount: count } });
}

/** Public list of all categories sorted alphabetically. */
export async function listCategories() {
  return Category.find({}).sort({ name: 1 }).lean();
}

/** Create a category (admin). Generates slug when omitted; 409 on duplicate slug. */
export async function createCategory(data) {
  const slug = data.slug || slugify(data.name);
  if (!slug) throw ApiError.badRequest('Category name must contain letters or numbers');

  const existing = await Category.findOne({ slug }).lean();
  if (existing) throw ApiError.conflict(`Category slug "${slug}" already exists`);

  const [category] = await Category.create([
    { name: data.name, slug, description: data.description ?? '' },
  ]);
  return category.toObject();
}

/** Update a category (admin). Cascades slug renames onto referencing products. */
export async function updateCategory(id, data) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Category not found');
  const existing = await Category.findById(id).lean();
  if (!existing) throw ApiError.notFound('Category not found');

  const update = {};
  if (data.name !== undefined) update.name = data.name;
  if (data.description !== undefined) update.description = data.description;
  if (data.slug !== undefined && data.slug !== existing.slug) {
    const taken = await Category.findOne({ slug: data.slug, _id: { $ne: existing._id } }).lean();
    if (taken) throw ApiError.conflict(`Category slug "${data.slug}" already exists`);
    update.slug = data.slug;
  }

  const updated = await Category.findByIdAndUpdate(
    existing._id,
    { $set: update },
    { returnDocument: 'after', runValidators: true },
  ).lean();

  if (update.slug) {
    await Product.updateMany({ category: existing.slug }, { $set: { category: update.slug } });
    await syncCategoryProductCount(update.slug);
  }

  return updated;
}

/** Delete a category (admin). Rejects with 409 if any product references its slug. */
export async function deleteCategory(id) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Category not found');
  const existing = await Category.findById(id).lean();
  if (!existing) throw ApiError.notFound('Category not found');

  const referenced = await Product.exists({ category: existing.slug });
  if (referenced) {
    throw ApiError.conflict(`Cannot delete category "${existing.slug}" while products reference it`);
  }

  await Category.deleteOne({ _id: existing._id });
  return { deleted: true, id: String(existing._id), slug: existing.slug };
}
