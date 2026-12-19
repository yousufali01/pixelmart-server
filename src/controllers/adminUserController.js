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
 * PATCH /v1/admin/users/:id — admin-only role/status change (block = status
 * `suspended`, unblock = `active`; `blocked: true|false` is accepted as an alias).
 * This is the ONLY path that can grant or revoke a role. Admins cannot change
 * themselves here, and the last active admin can never be demoted or blocked.
 * Blocking takes effect on the next request: both the Bearer and the session
 * path re-read the user's status from the database.
 */
export async function updateUser(req, res) {
  const body = adminUserUpdateSchema.parse(req.body);
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.notFound('User not found');
  if (String(req.params.id) === String(req.auth.userId)) {
    throw ApiError.forbidden('You cannot change your own role or status from this endpoint');
  }

  const target = await User.findById(req.params.id, { role: 1, status: 1 }).lean();
  if (!target) throw ApiError.notFound('User not found');

  const update = {};
  if (body.role !== undefined) update.role = body.role;
  if (body.status !== undefined) update.status = body.status;

  const losesActiveAdmin =
    target.role === 'admin' &&
    target.status !== 'suspended' &&
    ((update.role !== undefined && update.role !== 'admin') || update.status === 'suspended');
  if (losesActiveAdmin) {
    const otherActiveAdmins = await User.countDocuments({
      _id: { $ne: target._id },
      role: 'admin',
      status: { $ne: 'suspended' },
    });
    if (otherActiveAdmins === 0) {
      throw ApiError.conflict('This is the only active admin; promote another admin before demoting or blocking this account');
    }
  }

  if (update.status === 'suspended') {
    update.blockedAt = new Date();
    update.blockReason = body.reason ?? '';
  } else if (update.status === 'active') {
    update.blockedAt = null;
    update.blockReason = '';
  }

  const user = await User.findByIdAndUpdate(
    target._id,
    { $set: update },
    { returnDocument: 'after', runValidators: true, strict: false },
  ).lean();
  if (!user) throw ApiError.notFound('User not found');

  // Two admins demoting/blocking each other at the same moment could both pass
  // the check above; re-check after the write and undo it if no active admin is left.
  if (losesActiveAdmin) {
    const activeAdmins = await User.countDocuments({ role: 'admin', status: { $ne: 'suspended' } });
    if (activeAdmins === 0) {
      await User.updateOne(
        { _id: target._id },
        { $set: { role: target.role, status: target.status ?? 'active', blockedAt: null, blockReason: '' } },
        { strict: false },
      );
      throw ApiError.conflict('This is the only active admin; promote another admin before demoting or blocking this account');
    }
  }

  return ok(res, publicProfile(user));
}
