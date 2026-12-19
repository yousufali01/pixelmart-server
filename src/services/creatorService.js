import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Product } from '../models/Product.js';
import { getPagination, buildMeta } from '../utils/pagination.js';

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

/**
 * Public featured creators: active approved sellers ranked by their number of
 * approved products. Projects only safe public profile fields (never email,
 * payout/private profile data, or auth fields).
 */
export async function listFeaturedCreators(query = {}) {
  const pagination = getPagination(query, { defaultLimit: 6, maxLimit: 50 });

  const [result] = await User.aggregate([
    {
      $match: {
        role: 'seller',
        status: 'active',
        sellerProfile: { $ne: null },
      },
    },
    {
      $lookup: {
        from: 'products',
        let: { sellerId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [{ $eq: ['$sellerId', '$$sellerId'] }, { $eq: ['$status', 'approved'] }],
              },
            },
          },
          { $count: 'count' },
        ],
        as: 'approvedProducts',
      },
    },
    {
      $project: {
        name: 1,
        image: 1,
        sellerProfile: 1,
        productCount: {
          $ifNull: [{ $arrayElemAt: ['$approvedProducts.count', 0] }, 0],
        },
      },
    },
    { $sort: { productCount: -1, _id: 1 } },
    {
      $facet: {
        items: [{ $skip: pagination.skip }, { $limit: pagination.limit }],
        total: [{ $count: 'count' }],
      },
    },
  ]);

  const docs = result?.items ?? [];
  const total = result?.total?.[0]?.count ?? 0;

  const items = docs.map((doc) => {
    const profile = parseProfile(doc.sellerProfile);
    return {
      id: String(doc._id),
      shopName: profile?.shopName ?? doc.name ?? '',
      shopSlug: profile?.shopSlug ?? '',
      logoUrl: profile?.logoUrl || doc.image || '',
      bio: profile?.bio ?? '',
      productCount: doc.productCount ?? 0,
    };
  });

  return { items, meta: buildMeta(total, pagination) };
}

/**
 * Public profile of one active seller, or null. Safe fields only: never email,
 * phone, payout or auth data.
 */
export async function getPublicCreator(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const user = await User.findOne(
    { _id: id, role: 'seller', status: 'active' },
    'name image sellerProfile createdAt',
  ).lean();
  if (!user) return null;
  const profile = parseProfile(user.sellerProfile);
  return {
    id: String(user._id),
    name: user.name ?? '',
    shopName: profile?.shopName ?? user.name ?? '',
    image: profile?.logoUrl || user.image || '',
    bio: profile?.bio ?? '',
    productCount: await Product.countDocuments({ sellerId: user._id, status: 'approved' }),
    joinedAt: user.createdAt ?? null,
  };
}
