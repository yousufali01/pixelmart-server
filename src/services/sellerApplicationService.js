import mongoose from 'mongoose';
import { SellerApplication } from '../models/SellerApplication.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { getPagination, buildMeta } from '../utils/pagination.js';
import { slugify } from '../utils/slug.js';
import { runTransaction } from '../utils/transaction.js';

export { slugify };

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

/**
 * Admin queue item: applicant identity plus the application itself. The ID
 * document URL is deliberately left out of the list (open a single application
 * to see it).
 */
function toQueueItem(app, applicant) {
  return {
    id: String(app._id),
    applicant: applicant
      ? { id: String(applicant._id), name: applicant.name ?? '', email: applicant.email ?? '', status: applicant.status ?? 'active', role: applicant.role ?? 'buyer' }
      : { id: String(app.applicantId), name: '', email: '', status: 'deleted', role: null },
    shopName: app.shopName,
    shopSlug: app.shopSlug,
    bio: app.bio,
    category: app.category,
    portfolioUrls: app.portfolioUrls ?? [],
    hasIdDocument: Boolean(app.idDocumentUrl),
    status: app.status,
    adminNote: app.adminNote ?? '',
    reviewedAt: app.reviewedAt ?? null,
    createdAt: app.createdAt ?? null,
    updatedAt: app.updatedAt ?? null,
  };
}

/** Admin queue: filter by status (and applicant/shop search), newest first, paginated. */
export async function listApplications({ status, q, ...query } = {}) {
  const filter = {};
  if (status) filter.status = status;
  if (q) {
    const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const applicantIds = await User.find({ $or: [{ name: rx }, { email: rx }] }).distinct('_id');
    filter.$or = [{ shopName: rx }, { shopSlug: rx }, { applicantId: { $in: applicantIds } }];
  }
  const pagination = getPagination(query);
  const [docs, total, counts] = await Promise.all([
    SellerApplication.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    SellerApplication.countDocuments(filter),
    SellerApplication.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const applicants = docs.length
    ? await User.find({ _id: { $in: docs.map((d) => d.applicantId) } }, { name: 1, email: 1, status: 1, role: 1 }).lean()
    : [];
  const byId = new Map(applicants.map((u) => [String(u._id), u]));
  const statusCounts = { pending: 0, approved: 0, rejected: 0, withdrawn: 0 };
  for (const c of counts) if (c._id in statusCounts) statusCounts[c._id] = c.n;
  return {
    items: docs.map((d) => toQueueItem(d, byId.get(String(d.applicantId)))),
    meta: { ...buildMeta(total, pagination), statusCounts },
  };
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
