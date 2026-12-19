import mongoose from 'mongoose';

/**
 * Audit trail of admin moderation actions whose target may disappear (e.g. a
 * deleted review), with a snapshot of what was removed and why.
 */
const moderationLogSchema = new mongoose.Schema(
  {
    action: { type: String, required: true }, // e.g. review.delete
    targetType: { type: String, required: true },
    targetId: { type: mongoose.Schema.Types.ObjectId, required: true },
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, required: true },
    snapshot: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true, collection: 'moderation_logs', autoIndex: false },
);

export const ModerationLog = mongoose.models.ModerationLog || mongoose.model('ModerationLog', moderationLogSchema);
