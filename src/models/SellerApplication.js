import mongoose from 'mongoose';

/**
 * Seller application lifecycle (DATABASE_SCHEMA.md §3):
 * pending → approved | rejected (| withdrawn).
 * Approve promotes the applicant to role='seller' + fills users.sellerProfile
 * (transaction — see sellerApplicationService.approveApplication).
 *
 * Indexes (queue / applicant lookup / slug uniqueness) live in src/db/indexes.js.
 */
const sellerApplicationSchema = new mongoose.Schema(
  {
    applicantId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    shopName: { type: String, required: true, trim: true },
    shopSlug: { type: String, required: true, trim: true, lowercase: true },
    bio: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    portfolioUrls: { type: [String], default: [] },
    idDocumentUrl: { type: String, default: null },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'withdrawn'],
      default: 'pending',
    },
    adminNote: { type: String, default: '' },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'sellerApplications', autoIndex: false },
);

export const SellerApplication =
  mongoose.models.SellerApplication || mongoose.model('SellerApplication', sellerApplicationSchema);
