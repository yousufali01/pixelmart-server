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
      // expired = Checkout Session expired unpaid; the order stays pending and can be retried.
      enum: ['requires_payment', 'succeeded', 'failed', 'expired', 'refunded', 'partially_refunded'],
      default: 'requires_payment',
    },
    commission: { type: Number, required: true, min: 0 },
    // Hosted Checkout URL + expiry, so a repeated checkout call reuses the open session.
    checkoutUrl: { type: String, default: null },
    checkoutExpiresAt: { type: Date, default: null },
    // Last decline message from Stripe (shown to the buyer; no card data is stored).
    failureMessage: { type: String, default: '' },
    // Set when money arrived that could not be applied normally (orphaned payment).
    needsReview: { type: Boolean, default: false },
    reviewReason: { type: String, default: '' },
    // Lock held while a refund call to Stripe is in flight (prevents double refunds).
    refundInProgress: { type: Boolean, default: false },
    refunds: {
      type: [
        {
          stripeRefundId: { type: String, default: null },
          amount: { type: Number, min: 0, required: true },
          reason: { type: String, default: '' },
          source: { type: String, enum: ['admin', 'webhook', 'orphan'], default: 'admin' },
          createdAt: { type: Date, default: () => new Date() },
        },
      ],
      default: [],
      _id: false,
    },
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
