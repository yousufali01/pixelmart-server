import mongoose from 'mongoose';

/**
 * Ledger of Stripe webhook events (`_id` = Stripe event id). Claiming the id
 * before processing makes delivery idempotent even for concurrent retries and
 * for events that do not touch a Payment (e.g. orphaned payments).
 */
const stripeEventSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    type: { type: String, required: true },
    status: { type: String, enum: ['processing', 'processed'], default: 'processing' },
    outcome: { type: String, default: '' },
    needsReview: { type: Boolean, default: false },
  },
  { timestamps: true, collection: 'stripe_events', autoIndex: false },
);

export const StripeEvent = mongoose.models.StripeEvent || mongoose.model('StripeEvent', stripeEventSchema);
