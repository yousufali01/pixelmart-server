import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { adminUserUpdateSchema, adminUsersQuerySchema } from '../validators/authValidators.js';
import { publicProfile } from './authController.js';
import { getPagination, buildMeta } from '../utils/pagination.js';
import { ok } from '../utils/response.js';
import { ApiError } from '../utils/ApiError.js';

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** GET /v1/admin/users — search & filter users by role/status, paginated. */
export async function listUsers(req, res) {
  const query = adminUsersQuerySchema.parse(req.query);
  const filter = {};
  if (query.role) filter.role = query.role;
  if (query.status) filter.status = query.status;

  const term = query.q || query.search;
  if (term) {
    const regex = new RegExp(escapeRegex(term), 'i');
    filter.$or = [{ name: regex }, { email: regex }];
  }

  const pagination = getPagination(query);
  const [users, total] = await Promise.all([
    User.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    User.countDocuments(filter),
  ]);

  return ok(res, users.map(publicProfile), buildMeta(total, pagination));
}

/** GET /v1/admin/users/:id — fetch a single user profile (admin only). */
export async function getUser(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.notFound('User not found');
  const user = await User.findById(req.params.id).lean();
  if (!user) throw ApiError.notFound('User not found');
  return ok(res, publicProfile(user));
}

/**
 * PATCH /v1/admin/users/:id — admin-only role/status change.
 * This is the ONLY path that can grant or revoke a role (role escalation is
 * impossible from register/profile updates). Admins cannot modify their own
 * role/status here — it prevents accidentally locking themselves out.
 */
export async function updateUser(req, res) {
  const body = adminUserUpdateSchema.parse(req.body);
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.notFound('User not found');
  if (String(req.params.id) === String(req.auth.userId)) {
    throw ApiError.forbidden('You cannot change your own role or status from this endpoint');
  }

  const update = {};
  if (body.role !== undefined) update.role = body.role;
  if (body.status !== undefined) update.status = body.status;

  const user = await User.findByIdAndUpdate(
    req.params.id,
    { $set: update },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!user) throw ApiError.notFound('User not found');

  return ok(res, publicProfile(user));
}
