import mongoose from 'mongoose';
import { SellerApplication } from '../models/SellerApplication.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { getPagination, buildMeta } from '../utils/pagination.js';
import { logger } from '../utils/logger.js';

/** URL-safe slug from a shop name: "Pixel Forge & Co" → "pixel-forge-co". */
export function slugify(input) {
  return String(input)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/**
 * Run `operations(session)` in a MongoDB transaction when the topology allows
 * it (Atlas/replica set). A standalone mongod rejects transaction numbers —
 * fall back to sequential writes so local dev still works; the fallback is
 * pre-checked (see approveApplication) to keep it consistent.
 */
async function runTransaction(operations) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => operations(session));
    return;
  } catch (err) {
    const unsupported =
      err?.code === 20 ||
      /Transaction numbers are only allowed|does not support transactions/i.test(err?.message || '');
    if (!unsupported) throw err;
    logger.warn('MongoDB transactions unavailable (standalone) — running approval sequentially');
    await operations(null);
  } finally {
    await session.endSession();
  }
}

/**
 * Create a pending application. Buyer-only, one open application at a time,
 * shopSlug unique among pending+approved (partial index uniq_app_slug).
 * @param {{ applicantId: string, data: { shopName: string, bio: string, category: string, portfolioUrls?: string[] } }} input
 */
export async function createApplication({ applicantId, data }) {
  const user = await User.findById(applicantId).lean();
  if (!user) throw ApiError.notFound('Account not found');
  if (user.status === 'suspended') throw ApiError.forbidden('Account suspended');
  if (user.role !== 'buyer') throw ApiError.conflict('Only buyers can submit a seller application');

  const open = await SellerApplication.findOne({ applicantId: user._id, status: 'pending' }).lean();
  if (open) throw ApiError.conflict('A seller application is already under review');

  const shopSlug = slugify(data.shopName);
  if (!shopSlug) throw ApiError.badRequest('shopName must contain letters or numbers');
  const [slugInApplications, slugInSellers] = await Promise.all([
    SellerApplication.findOne({
      shopSlug,
      status: { $in: ['pending', 'approved'] },
    }).lean(),
    User.findOne({ 'sellerProfile.shopSlug': shopSlug }).lean(),
  ]);
  if (slugInApplications || slugInSellers) throw ApiError.conflict('This shop name is already taken');

  const [application] = await SellerApplication.create([
    {
      applicantId: user._id,
      shopName: data.shopName,
      shopSlug,
      bio: data.bio,
      category: data.category,
      portfolioUrls: data.portfolioUrls ?? [],
    },
  ]);
  return application.toObject();
}

/** The applicant's most recent application (any status), or null. */
export async function getOwnApplication(applicantId) {
  if (!mongoose.isValidObjectId(applicantId)) return null;
  return SellerApplication.findOne({ applicantId }).sort({ createdAt: -1 }).lean();
}

/** Application by id (lean) or null. */
export async function getApplicationById(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return SellerApplication.findById(id).lean();
}

/** Admin queue: filter by status, newest first, paginated. */
export async function listApplications({ status, ...query } = {}) {
  const filter = {};
  if (status) filter.status = status;
  const pagination = getPagination(query);
  const [items, total] = await Promise.all([
    SellerApplication.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    SellerApplication.countDocuments(filter),
  ]);
  return { items, meta: buildMeta(total, pagination) };
}

/**
 * Approve: application → approved AND applicant → role='seller' + sellerProfile,
 * atomically (transaction; sequential fallback on standalone mongod).
 * @param {{ id: string, adminId: string, note?: string }} input
 */
export async function approveApplication({ id, adminId, note = '' }) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Application not found');
  const application = await SellerApplication.findById(id).lean();
  if (!application) throw ApiError.notFound('Application not found');
  if (application.status !== 'pending') throw ApiError.conflict(`Application is already ${application.status}`);

  const user = await User.findById(application.applicantId).lean();
  if (!user) throw ApiError.notFound('Applicant no longer exists');
  if (user.role !== 'buyer') throw ApiError.conflict('Applicant is no longer a buyer');

  const sellerProfile = {
    shopName: application.shopName,
    shopSlug: application.shopSlug,
    bio: application.bio,
    logoUrl: '',
    bannerUrl: '',
    links: application.portfolioUrls ?? [],
    website: '',
    payoutEmail: user.email,
    approvedAt: new Date(),
  };

  await runTransaction(async (session) => {
    const updated = await SellerApplication.updateOne(
      { _id: application._id, status: 'pending' },
      {
        $set: {
          status: 'approved',
          adminNote: note,
          reviewedBy: toObjectIdOrSelf(adminId),
          reviewedAt: new Date(),
        },
      },
      { session },
    );
    if (updated.matchedCount === 0) throw ApiError.conflict('Application was already processed');

    const promoted = await User.updateOne(
      { _id: user._id, role: 'buyer' },
      { $set: { role: 'seller', sellerProfile } },
      { session },
    );
    if (promoted.matchedCount === 0) throw ApiError.conflict('Applicant is no longer a buyer');
  });

  return {
    application: await SellerApplication.findById(application._id).lean(),
    user: await User.findById(user._id).lean(),
  };
}

/** Reject a pending application with an admin note. */
export async function rejectApplication({ id, adminId, note }) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Application not found');
  const application = await SellerApplication.findById(id).lean();
  if (!application) throw ApiError.notFound('Application not found');
  if (application.status !== 'pending') throw ApiError.conflict(`Application is already ${application.status}`);

  const updated = await SellerApplication.updateOne(
    { _id: application._id, status: 'pending' },
    { $set: { status: 'rejected', adminNote: note, reviewedBy: toObjectIdOrSelf(adminId), reviewedAt: new Date() } },
  );
  if (updated.matchedCount === 0) throw ApiError.conflict('Application was already processed');

  return SellerApplication.findById(application._id).lean();
}

function toObjectIdOrSelf(id) {
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : null;
}
