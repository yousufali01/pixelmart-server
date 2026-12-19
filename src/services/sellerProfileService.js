import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';

/** Fields a seller may edit. shopSlug (the public store URL) never changes here. */
export const EDITABLE_PROFILE_FIELDS = Object.freeze(['shopName', 'bio', 'logoUrl', 'bannerUrl', 'website', 'links', 'payoutEmail']);

function parseProfile(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

function toResponse(user, profile) {
  return {
    userId: String(user._id),
    name: user.name ?? '',
    email: user.email ?? '',
    image: user.image ?? null,
    accountStatus: user.status ?? 'active',
    shopName: profile?.shopName ?? '',
    shopSlug: profile?.shopSlug ?? '',
    bio: profile?.bio ?? '',
    logoUrl: profile?.logoUrl ?? '',
    bannerUrl: profile?.bannerUrl ?? '',
    website: profile?.website ?? '',
    links: Array.isArray(profile?.links) ? profile.links : [],
    payoutEmail: profile?.payoutEmail ?? '',
    approvedAt: profile?.approvedAt ?? null,
  };
}

async function loadSeller(userId) {
  if (!mongoose.isValidObjectId(userId)) throw ApiError.notFound('Seller not found');
  const user = await User.findById(userId, { name: 1, email: 1, image: 1, status: 1, role: 1, sellerProfile: 1 }).lean();
  if (!user) throw ApiError.notFound('Seller not found');
  return user;
}

/** GET /seller/profile — the caller's own store profile. */
export async function getSellerProfile(userId) {
  const user = await loadSeller(userId);
  return toResponse(user, parseProfile(user.sellerProfile));
}

/** PATCH /seller/profile — update the caller's own store profile (whitelisted fields only). */
export async function updateSellerProfile(userId, data) {
  const user = await loadSeller(userId);
  const current = parseProfile(user.sellerProfile) ?? {};
  if (!current.shopSlug && user.role !== 'admin') {
    throw ApiError.conflict('Seller profile has not been set up; apply to become a seller first');
  }
  const next = { ...current };
  for (const key of EDITABLE_PROFILE_FIELDS) {
    if (data[key] !== undefined) next[key] = data[key];
  }
  next.updatedAt = new Date();
  await User.updateOne({ _id: user._id }, { $set: { sellerProfile: next } });
  return toResponse(user, next);
}
