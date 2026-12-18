import mongoose from 'mongoose';

const orderFileSnapshotSchema = new mongoose.Schema(
  {
    fileName: { type: String, required: true },
    storageKey: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 0 },
    mimeType: { type: String, default: 'application/octet-stream' },
  },
  { _id: false },
);

const orderItemSchema = new mongoose.Schema({
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  title: { type: String, required: true },
  slug: { type: String, required: true },
  thumbnailUrl: { type: String, default: '' },
  unitPrice: { type: Number, required: true, min: 0 },
  quantity: { type: Number, required: true, min: 1, default: 1 },
  lineTotal: { type: Number, required: true, min: 0 },
  platformFee: { type: Number, required: true, min: 0 },
  sellerShare: { type: Number, required: true, min: 0 },
  fileKeys: { type: [orderFileSnapshotSchema], default: [] },
  // Product version the fileKeys snapshot belongs to (updated when a new version is approved).
  version: { type: String, default: '' },
  status: {
    type: String,
    enum: ['pending', 'paid', 'fulfilled', 'refunded'],
    default: 'pending',
  },
});

const downloadEntitlementSchema = new mongoose.Schema(
  {
    itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    tokenVersion: { type: Number, default: 1, min: 1 },
    maxDownloads: { type: Number, default: 20, min: 1 },
    usedCount: { type: Number, default: 0, min: 0 },
    lastDownloadedAt: { type: Date, default: null },
    revoked: { type: Boolean, default: false },
  },
  { _id: false },
);

/**
 * Order & download entitlement ledger (DATABASE_SCHEMA.md §4).
 * Prices, 10% platform commission, and 90% seller share are computed strictly
 * server-side at order creation from approved Product snapshots.
 * Indexes live in src/db/indexes.js.
 */
const orderSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    items: { type: [orderItemSchema], required: true },
    subtotal: { type: Number, required: true, min: 0 },
    platformFee: { type: Number, required: true, min: 0 },
    sellerNet: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'USD', enum: ['USD'] },
    status: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'cancelled', 'refunded', 'partially_refunded'],
      default: 'pending',
    },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', default: null },
    // Total refunded so far (USD); earnings and commission are reported net of it.
    refundedAmount: { type: Number, default: 0, min: 0 },
    // Short lock while a Checkout Session is being created (prevents duplicate sessions).
    checkoutLockUntil: { type: Date, default: null },
    downloads: { type: [downloadEntitlementSchema], default: [] },
    billingDetails: {
      name: { type: String, default: '' },
      email: { type: String, default: '' },
      country: { type: String, default: '' },
    },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'orders', autoIndex: false },
);

export const Order = mongoose.models.Order || mongoose.model('Order', orderSchema);
