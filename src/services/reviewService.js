import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { Review } from '../models/Review.js';
import { ModerationLog } from '../models/ModerationLog.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { getPagination, buildMeta } from '../utils/pagination.js';

const REVIEW_SORT_MAP = {
  newest: { createdAt: -1, _id: -1 },
  highest: { rating: -1, createdAt: -1 },
  lowest: { rating: 1, createdAt: -1 },
};

export function sanitizeReview(doc, { buyerMap, productMap } = {}) {
  const buyer = buyerMap?.get(String(doc.buyerId));
  const product = productMap?.get(String(doc.productId));
  const result = {
    id: String(doc._id),
    productId: String(doc.productId),
    buyerId: String(doc.buyerId),
    orderId: String(doc.orderId),
    rating: doc.rating,
    title: doc.title ?? '',
    comment: doc.comment,
    reply: doc.reply
      ? {
          text: doc.reply.text,
          by: String(doc.reply.by),
          at: doc.reply.at,
        }
      : null,
    status: doc.status,
    moderation: doc.moderation
      ? { action: doc.moderation.action, reason: doc.moderation.reason ?? '', at: doc.moderation.at ?? null }
      : null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
  if (buyer) {
    result.buyer = { id: String(buyer._id), name: buyer.name, image: buyer.image ?? null };
    // Email is only loaded for admin listings (includeBuyerEmail), never for public reviews.
    if (buyer.email) result.buyer.email = buyer.email;
  }
  if (product) {
    result.product = {
      id: String(product._id),
      title: product.title,
      slug: product.slug,
      thumbnailUrl: product.thumbnailUrl ?? '',
    };
  }
  return result;
}

async function hydrateReviews(docs, { includeBuyer = true, includeProduct = false, includeBuyerEmail = false } = {}) {
  if (docs.length === 0) return [];
  const buyerIds = includeBuyer ? [...new Set(docs.map((d) => String(d.buyerId)))] : [];
  const productIds = includeProduct ? [...new Set(docs.map((d) => String(d.productId)))] : [];

  const [buyers, products] = await Promise.all([
    buyerIds.length > 0
      ? User.find(
          { _id: { $in: buyerIds.map((id) => new mongoose.Types.ObjectId(id)) } },
          includeBuyerEmail ? 'name image email' : 'name image',
        ).lean()
      : [],
    productIds.length > 0
      ? Product.find(
          { _id: { $in: productIds.map((id) => new mongoose.Types.ObjectId(id)) } },
          'title slug thumbnailUrl',
        ).lean()
      : [],
  ]);

  const buyerMap = new Map(buyers.map((b) => [String(b._id), b]));
  const productMap = new Map(products.map((p) => [String(p._id), p]));
  return docs.map((d) => sanitizeReview(d, { buyerMap, productMap }));
}

/** Recompute `products.rating.{avg,count}` from published reviews via aggregation. */
export async function syncProductRating(productId) {
  const prodObjId = new mongoose.Types.ObjectId(productId);
  const [agg] = await Review.aggregate([
    { $match: { productId: prodObjId, status: 'published' } },
    { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
  ]);

  const avg = agg ? Math.round(agg.avg * 100) / 100 : 0;
  const count = agg ? agg.count : 0;

  await Product.updateOne({ _id: prodObjId }, { $set: { rating: { avg, count } } });
  return { avg, count };
}

/**
 * Product review endpoints address products by MongoDB ObjectId only (never
 * by slug) — a malformed id is a client error, distinct from "not found".
 */
function assertProductObjectId(productId) {
  if (typeof productId !== 'string' || !/^[a-f\d]{24}$/i.test(productId)) {
    throw ApiError.badRequest('Invalid product id: expected a 24-character MongoDB ObjectId');
  }
}

export async function getRawReviewById(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Review.findById(id).lean();
}

/**
 * Public recent published reviews across all products, newest first.
 * Returns only safe public reviewer and product fields (no emails, IDs, orders, etc.).
 */
export async function listRecentReviews(query = {}) {
  const filter = { status: 'published' };
  const pagination = getPagination(query, { defaultLimit: 6, maxLimit: 50 });

  const [docs, total] = await Promise.all([
    Review.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Review.countDocuments(filter),
  ]);

  const hydrated = await hydrateReviews(docs, { includeBuyer: true, includeProduct: true });
  const items = hydrated.map((review) => ({
    id: review.id,
    rating: review.rating,
    comment: review.comment,
    createdAt: review.createdAt,
    buyer: review.buyer ? { name: review.buyer.name, image: review.buyer.image } : null,
    product: review.product
      ? { title: review.product.title, thumbnailUrl: review.product.thumbnailUrl }
      : null,
  }));

  return { items, meta: buildMeta(total, pagination) };
}

/** Public published reviews for an approved product, paginated + rating summary. */
export async function listProductReviews(productId, query = {}) {
  assertProductObjectId(productId);
  const product = await Product.findOne({ _id: productId, status: 'approved' }).lean();
  if (!product) throw ApiError.notFound('Product not found');

  const prodObjId = new mongoose.Types.ObjectId(productId);
  const filter = { productId: prodObjId, status: 'published' };
  const pagination = getPagination(query);
  const sort = REVIEW_SORT_MAP[query.sort] || REVIEW_SORT_MAP.newest;

  const [docs, total] = await Promise.all([
    Review.find(filter).sort(sort).skip(pagination.skip).limit(pagination.limit).lean(),
    Review.countDocuments(filter),
  ]);

  const items = await hydrateReviews(docs, { includeBuyer: true });
  return { items, meta: buildMeta(total, pagination) };
}

/**
 * Create a verified-purchase review.
 * - Requires an approved product (cannot review own product).
 * - Requires a paid/fulfilled Order owned by `buyerId` containing `productId`.
 * - Prevents duplicate reviews per purchase (`409 Conflict`).
 */
/** Purchases that may be reviewed: paid, or partially refunded. A fully refunded purchase may not. */
export const REVIEWABLE_ORDER_STATUSES = Object.freeze(['paid', 'fulfilled', 'partially_refunded']);

/** True when the review's purchase is still eligible (not refunded). */
async function isPurchaseStillEligible(review) {
  return Boolean(
    await Order.exists({
      _id: review.orderId,
      buyerId: review.buyerId,
      status: { $in: REVIEWABLE_ORDER_STATUSES },
      'items.productId': review.productId,
    }),
  );
}

export async function createReview({ productId, buyerId, data }) {
  assertProductObjectId(productId);
  const product = await Product.findOne({ _id: productId, status: 'approved' }).lean();
  if (!product) throw ApiError.notFound('Product not found');

  if (String(product.sellerId) === String(buyerId)) {
    throw ApiError.forbidden('You cannot review your own product');
  }

  const buyerObjId = new mongoose.Types.ObjectId(buyerId);
  const prodObjId = new mongoose.Types.ObjectId(productId);

  let targetOrderId = null;

  if (data.orderId) {
    if (!mongoose.isValidObjectId(data.orderId)) {
      throw ApiError.badRequest('Invalid orderId');
    }
    const order = await Order.findOne({
      _id: new mongoose.Types.ObjectId(data.orderId),
      buyerId: buyerObjId,
      status: { $in: REVIEWABLE_ORDER_STATUSES },
      'items.productId': prodObjId,
    }).lean();

    if (!order) {
      throw ApiError.forbidden('Verified paid purchase of this product is required to review');
    }
    targetOrderId = order._id;
  } else {
    const paidOrders = await Order.find({
      buyerId: buyerObjId,
      status: { $in: REVIEWABLE_ORDER_STATUSES },
      'items.productId': prodObjId,
    })
      .sort({ paidAt: -1, createdAt: -1 })
      .select('_id')
      .lean();

    if (paidOrders.length === 0) {
      throw ApiError.forbidden('Verified paid purchase of this product is required to review');
    }

    const existingReviews = await Review.find({
      productId: prodObjId,
      buyerId: buyerObjId,
    })
      .select('orderId')
      .lean();

    const reviewedOrderIds = new Set(existingReviews.map((r) => String(r.orderId)));
    const unreviewed = paidOrders.find((o) => !reviewedOrderIds.has(String(o._id)));
    if (!unreviewed) {
      throw ApiError.conflict('You have already reviewed this purchase');
    }
    targetOrderId = unreviewed._id;
  }

  const duplicate = await Review.exists({
    productId: prodObjId,
    buyerId: buyerObjId,
    orderId: targetOrderId,
  });
  if (duplicate) {
    throw ApiError.conflict('You have already reviewed this purchase');
  }

  const [created] = await Review.create([
    {
      productId: prodObjId,
      buyerId: buyerObjId,
      orderId: targetOrderId,
      rating: data.rating,
      title: data.title ?? '',
      comment: data.comment,
      status: 'published',
    },
  ]);

  await syncProductRating(prodObjId);
  const [hydrated] = await hydrateReviews([created.toObject()], { includeBuyer: true, includeProduct: true });
  return hydrated;
}

/** Buyer's own reviews, paginated. */
export async function listMyReviews(buyerId, query = {}) {
  const filter = { buyerId: new mongoose.Types.ObjectId(buyerId) };
  const pagination = getPagination(query);

  const [docs, total] = await Promise.all([
    Review.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Review.countDocuments(filter),
  ]);

  const items = await hydrateReviews(docs, { includeBuyer: false, includeProduct: true });
  const eligibleOrderIds = new Set(
    (
      await Order.find(
        { _id: { $in: docs.map((d) => d.orderId) }, buyerId: filter.buyerId, status: { $in: REVIEWABLE_ORDER_STATUSES } },
        { _id: 1 },
      ).lean()
    ).map((o) => String(o._id)),
  );
  return {
    items: items.map((item, i) => ({
      ...item,
      // Edit is allowed while the purchase is not refunded; delete is always allowed.
      canEdit: eligibleOrderIds.has(String(docs[i].orderId)),
      canDelete: true,
    })),
    meta: buildMeta(total, pagination),
  };
}

/**
 * Reviews on the seller's own products (published and admin-hidden), newest
 * first by default, filterable by product and rating. `meta.ratingCounts` and
 * `meta.avgRating` describe the published reviews for the current product filter.
 */
export async function listSellerReviews(sellerId, query = {}) {
  const sellerObjId = new mongoose.Types.ObjectId(sellerId);
  let productIds;
  if (query.productId) {
    assertProductObjectId(query.productId);
    const own = await Product.exists({ _id: query.productId, sellerId: sellerObjId });
    // Same answer for "not yours" and "does not exist": no leaking other sellers' catalog.
    if (!own) throw ApiError.notFound('Product not found');
    productIds = [new mongoose.Types.ObjectId(query.productId)];
  } else {
    productIds = await Product.find({ sellerId: sellerObjId }).distinct('_id');
  }

  const base = { productId: { $in: productIds }, status: { $in: ['published', 'hidden'] } };
  const filter = query.rating ? { ...base, rating: query.rating } : base;
  const sort =
    query.sort === 'highest'
      ? { rating: -1, createdAt: -1, _id: -1 }
      : query.sort === 'lowest'
        ? { rating: 1, createdAt: -1, _id: -1 }
        : { createdAt: -1, _id: -1 };
  const pagination = getPagination(query);

  const [docs, total, ratingRows] = await Promise.all([
    Review.find(filter).sort(sort).skip(pagination.skip).limit(pagination.limit).lean(),
    Review.countDocuments(filter),
    Review.aggregate([
      { $match: { productId: { $in: productIds }, status: 'published' } },
      { $group: { _id: '$rating', count: { $sum: 1 } } },
    ]),
  ]);

  const ratingCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let ratingSum = 0;
  let ratingTotal = 0;
  for (const row of ratingRows) {
    if (row._id in ratingCounts) {
      ratingCounts[row._id] = row.count;
      ratingSum += row._id * row.count;
      ratingTotal += row.count;
    }
  }

  const items = await hydrateReviews(docs, { includeBuyer: true, includeProduct: true });
  return {
    items,
    meta: {
      ...buildMeta(total, pagination),
      ratingCounts,
      avgRating: ratingTotal ? Math.round((ratingSum / ratingTotal) * 100) / 100 : 0,
      publishedCount: ratingTotal,
    },
  };
}

/** Author updates their own review and recomputes product rating. */
export async function updateReview({ id, data }) {
  const existing = await getRawReviewById(id);
  if (!existing) throw ApiError.notFound('Review not found');
  if (!(await isPurchaseStillEligible(existing))) {
    throw ApiError.forbidden('This purchase was refunded, so its review can no longer be edited (you can still delete it)');
  }

  const update = {};
  if (data.rating !== undefined) update.rating = data.rating;
  if (data.title !== undefined) update.title = data.title;
  if (data.comment !== undefined) update.comment = data.comment;

  const updated = await Review.findByIdAndUpdate(
    existing._id,
    { $set: update },
    { returnDocument: 'after', runValidators: true },
  ).lean();

  await syncProductRating(existing.productId);
  const [hydrated] = await hydrateReviews([updated], { includeBuyer: true, includeProduct: true });
  return hydrated;
}

/**
 * Author or admin deletes a review and recomputes product rating. An admin
 * deleting someone else's review must give a reason; it is kept, with a
 * snapshot of the review, in `moderation_logs`.
 */
export async function deleteReview(id, { actorId = null, isAdmin = false, reason = '' } = {}) {
  const existing = await getRawReviewById(id);
  if (!existing) throw ApiError.notFound('Review not found');
  const moderatedByAdmin = isAdmin && String(existing.buyerId) !== String(actorId);
  if (moderatedByAdmin) {
    if (reason.trim().length < 10) {
      throw ApiError.badRequest('A moderation reason of at least 10 characters is required to delete a review');
    }
    await ModerationLog.create({
      action: 'review.delete',
      targetType: 'review',
      targetId: existing._id,
      adminId: new mongoose.Types.ObjectId(actorId),
      reason: reason.trim(),
      snapshot: {
        productId: existing.productId,
        buyerId: existing.buyerId,
        orderId: existing.orderId,
        rating: existing.rating,
        title: existing.title,
        comment: existing.comment,
        status: existing.status,
        createdAt: existing.createdAt,
      },
    });
  }

  await Review.deleteOne({ _id: existing._id });
  await syncProductRating(existing.productId);
  return { deleted: true, id: String(existing._id) };
}

/** Product owner (or admin) replies to a review on their product. */
export async function replyToReview({ id, callerId, isAdmin = false, text }) {
  const existing = await getRawReviewById(id);
  if (!existing) throw ApiError.notFound('Review not found');

  const product = await Product.findById(existing.productId, 'sellerId').lean();
  if (!product) throw ApiError.notFound('Product not found');
  if (!isAdmin && String(product.sellerId) !== String(callerId)) {
    throw ApiError.forbidden('You do not own the product for this review');
  }

  const updated = await Review.findByIdAndUpdate(
    existing._id,
    {
      $set: {
        reply: {
          text,
          by: new mongoose.Types.ObjectId(callerId),
          at: new Date(),
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();

  const [hydrated] = await hydrateReviews([updated], { includeBuyer: true, includeProduct: true });
  return hydrated;
}

/** Admin moderation queue for reviews. */
export async function listAdminReviews(query = {}) {
  const filter = {};
  if (query.status) filter.status = query.status;
  if (query.rating) filter.rating = query.rating;
  if (query.productId) {
    if (!mongoose.isValidObjectId(query.productId)) {
      return { items: [], meta: buildMeta(0, getPagination(query)) };
    }
    filter.productId = new mongoose.Types.ObjectId(query.productId);
  }
  if (query.q) {
    // Text in the review, or the buyer's name/email, or the product title.
    const rx = new RegExp(String(query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [buyerIds, productIds] = await Promise.all([
      User.find({ $or: [{ name: rx }, { email: rx }] }).distinct('_id'),
      Product.find({ title: rx }).distinct('_id'),
    ]);
    filter.$or = [{ title: rx }, { comment: rx }, { buyerId: { $in: buyerIds } }, { productId: { $in: productIds } }];
  }

  const pagination = getPagination(query);
  const [docs, total] = await Promise.all([
    Review.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Review.countDocuments(filter),
  ]);

  const items = await hydrateReviews(docs, { includeBuyer: true, includeProduct: true, includeBuyerEmail: true });
  return { items, meta: buildMeta(total, pagination) };
}

/** Admin hides or republishes a review (with a reason) and recomputes product rating. */
export async function moderateReviewStatus({ id, status = 'hidden', reason = '', adminId = null }) {
  const existing = await getRawReviewById(id);
  if (!existing) throw ApiError.notFound('Review not found');

  const updated = await Review.findByIdAndUpdate(
    existing._id,
    {
      $set: {
        status,
        moderation: {
          action: status,
          reason,
          by: adminId && mongoose.isValidObjectId(adminId) ? new mongoose.Types.ObjectId(adminId) : null,
          at: new Date(),
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();

  await syncProductRating(existing.productId);
  const [hydrated] = await hydrateReviews([updated], { includeBuyer: true, includeProduct: true });
  return hydrated;
}
