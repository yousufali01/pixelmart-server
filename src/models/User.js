import mongoose from 'mongoose';

/**
 * Read/write access to Better Auth's `users` collection (DATABASE_SCHEMA.md §1).
 * Better Auth owns creation (sign-up) and its own fields; this model covers the
 * application-owned fields (role, status, sellerProfile, stats) that only our
 * server code mutates — profile updates, admin approval, role/status changes.
 *
 * - `_id` is an ObjectId in the DB (the mongo adapter generates ObjectId ids,
 *   exposed as 24-hex strings on the API) — mongoose's default matches.
 * - `strict: false` keeps unknown Better Auth fields intact on reads.
 * - `autoIndex: false` — indexes live in src/db/indexes.js as the single source.
 */
const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    emailVerified: { type: Boolean, default: false },
    image: { type: String, default: null },
    phone: { type: String, default: '', maxlength: 30 },
    bio: { type: String, default: '', maxlength: 500 },
    role: { type: String, enum: ['buyer', 'seller', 'admin'], default: 'buyer' },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    sellerProfile: { type: mongoose.Schema.Types.Mixed, default: null },
    stats: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true, collection: 'users', strict: false, autoIndex: false },
);

export const User = mongoose.models.User || mongoose.model('User', userSchema);
