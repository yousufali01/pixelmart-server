import mongoose from 'mongoose';

const productFileSchema = new mongoose.Schema(
  {
    fileName: { type: String, required: true, trim: true },
    storageKey: { type: String, required: true, trim: true },
    sizeBytes: { type: Number, required: true, min: 0 },
    mimeType: { type: String, default: 'application/octet-stream', trim: true },
  },
  { _id: false },
);

/**
 * Digital product listing (DATABASE_SCHEMA.md §2).
 * Lifecycle: draft | pending_review → approved | rejected | archived.
 * `files[].storageKey` is private metadata — never exposed on public endpoints.
 * Indexes live in src/db/indexes.js as the single source of truth.
 */
const productSchema = new mongoose.Schema(
  {
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, required: true, trim: true },
    shortDescription: { type: String, default: '', trim: true, maxlength: 200 },
    category: { type: String, required: true, lowercase: true, trim: true },
    tags: { type: [String], default: [] },
    price: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'USD', enum: ['USD'] },
    salePrice: { type: Number, default: null, min: 0 },
    // Optional license/unit inventory. `null` = unlimited (digital goods default);
    // a finite number is validated at order creation and decremented atomically on payment.
    stock: {
      type: Number,
      default: null,
      min: 0,
      validate: {
        validator: (value) => value === null || (Number.isInteger(value) && value >= 0),
        message: 'Stock must be a non-negative integer or null',
      },
    },
    thumbnailUrl: { type: String, default: '', trim: true },
    galleryUrls: { type: [String], default: [] },
    files: { type: [productFileSchema], default: [] },
    previewUrl: { type: String, default: null, trim: true },
    version: { type: String, default: '1.0.0', trim: true },
    changelog: { type: String, default: '', trim: true },
    status: {
      type: String,
      enum: ['draft', 'pending_review', 'approved', 'rejected', 'archived'],
      default: 'pending_review',
    },
    moderation: {
      type: {
        reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        reviewedAt: { type: Date, default: null },
        reason: { type: String, default: '' },
      },
      default: null,
      _id: false,
    },
    stats: {
      salesCount: { type: Number, default: 0, min: 0 },
      viewCount: { type: Number, default: 0, min: 0 },
      revenue: { type: Number, default: 0, min: 0 },
    },
    rating: {
      avg: { type: Number, default: 0, min: 0, max: 5 },
      count: { type: Number, default: 0, min: 0 },
    },
    isFeatured: { type: Boolean, default: false },
    isTrending: { type: Boolean, default: false },
  },
  { timestamps: true, collection: 'products', autoIndex: false },
);

export const Product = mongoose.models.Product || mongoose.model('Product', productSchema);
