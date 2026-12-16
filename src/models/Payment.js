import mongoose from 'mongoose';

const rawEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true },
    type: { type: String, required: true },
    receivedAt: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

/**
 * Payment & Stripe webhook idempotency record (DATABASE_SCHEMA.md §5).
 * Stores processed `stripeEventIds` to guarantee duplicate webhooks are no-ops.
 * Indexes live in src/db/indexes.js.
 */
const paymentSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    provider: { type: String, default: 'stripe', enum: ['stripe'] },
    stripeCheckoutSessionId: { type: String, required: true },
    stripePaymentIntentId: { type: String, default: null },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'USD', enum: ['USD'] },
    status: {
      type: String,
      enum: ['requires_payment', 'succeeded', 'failed', 'refunded', 'partially_refunded'],
      default: 'requires_payment',
    },
    commission: { type: Number, required: true, min: 0 },
    stripeEventIds: { type: [String], default: [] },
    refund: {
      type: {
        amount: { type: Number, min: 0 },
        reason: { type: String, default: '' },
        stripeRefundId: { type: String, default: null },
        refundedAt: { type: Date, default: null },
      },
      default: null,
      _id: false,
    },
    rawEvents: { type: [rawEventSchema], default: [] },
  },
  { timestamps: true, collection: 'payments', autoIndex: false },
);

export const Payment = mongoose.models.Payment || mongoose.model('Payment', paymentSchema);
