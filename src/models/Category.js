import mongoose from 'mongoose';

/**
 * Product category (DATABASE_SCHEMA.md / API_SPECIFICATION.md §3).
 * Referenced on products via `slug` (e.g. 'ui-kits-figma').
 * Indexes live in src/db/indexes.js as the single source of truth.
 */
const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, default: '', trim: true },
    productCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true, collection: 'categories', autoIndex: false },
);

export const Category = mongoose.models.Category || mongoose.model('Category', categorySchema);
