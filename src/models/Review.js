import mongoose from 'mongoose';

const replySchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

/**
 * Verified-buyer product review (DATABASE_SCHEMA.md §6).
 * Unique per { productId, buyerId, orderId } (enforced by uniq_review_per_purchase).
 * Indexes live in src/db/indexes.js as the single source of truth.
 */
const reviewSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    title: { type: String, default: '', trim: true },
    comment: { type: String, required: true, trim: true },
    reply: { type: replySchema, default: null },
    status: {
      type: String,
      enum: ['published', 'hidden'],
      default: 'published',
    },
    // Last admin moderation decision (hide / republish) and why.
    moderation: {
      type: {
        action: { type: String, enum: ['hidden', 'published'] },
        reason: { type: String, default: '' },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        at: { type: Date },
      },
      default: null,
      _id: false,
    },
  },
  { timestamps: true, collection: 'reviews', autoIndex: false },
);

export const Review = mongoose.models.Review || mongoose.model('Review', reviewSchema);
