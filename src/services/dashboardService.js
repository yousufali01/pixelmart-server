import mongoose from 'mongoose';
import { Order } from '../models/Order.js';
import { Payment } from '../models/Payment.js';
import { Product } from '../models/Product.js';
import { Review } from '../models/Review.js';
import { Category } from '../models/Category.js';
import { SellerApplication } from '../models/SellerApplication.js';
import { User } from '../models/User.js';
import { sanitizeOrder } from './orderService.js';
import { itemDownloadState } from './downloadService.js';
import { REVIEWABLE_ORDER_STATUSES } from './reviewService.js';
import { PLATFORM_COMMISSION_RATE } from './paymentService.js';

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}


/**
 * Orders that count as sales. Partially refunded orders count for the part
 * that was kept; fully refunded orders count for nothing.
 */
const SOLD_STATUSES = ['paid', 'fulfilled', 'partially_refunded'];

/** Share of an order's money that was kept after refunds (1 = no refund). */
const KEPT_SHARE = {
  $cond: [
    { $gt: ['$total', 0] },
    { $max: [0, { $subtract: [1, { $divide: [{ $ifNull: ['$refundedAmount', 0] }, '$total'] }] }] },
    1,
  ],
};
const kept = (field) => ({ $multiply: [field, KEPT_SHARE] });

/**
 * Buyer Dashboard — live MongoDB aggregation over orders, download entitlements,
 * and reviews for `buyerId`.
 */
export async function getBuyerDashboard(buyerId) {
  const buyerObjId = new mongoose.Types.ObjectId(buyerId);
  const PURCHASED = [...SOLD_STATUSES, 'refunded'];

  const [orderStats, recentOrdersDocs, reviews, purchasedOrders] = await Promise.all([
    Order.aggregate([
      { $match: { buyerId: buyerObjId } },
      {
        $facet: {
          byStatus: [
            {
              $group: {
                _id: '$status',
                count: { $sum: 1 },
                totalAmount: { $sum: '$total' },
                refunded: { $sum: { $ifNull: ['$refundedAmount', 0] } },
                items: { $sum: { $size: '$items' } },
              },
            },
          ],
        },
      },
    ]),
    Order.find({ buyerId: buyerObjId }).sort({ createdAt: -1, _id: -1 }).limit(5).lean(),
    Review.find({ buyerId: buyerObjId }, { productId: 1, orderId: 1 }).lean(),
    // Purchased orders only (bounded per buyer), for per-item download and review state.
    Order.find(
      { buyerId: buyerObjId, status: { $in: PURCHASED } },
      { orderNumber: 1, status: 1, items: 1, downloads: 1, paidAt: 1, createdAt: 1, total: 1, refundedAmount: 1 },
    )
      .sort({ paidAt: -1, createdAt: -1, _id: -1 })
      .limit(500)
      .lean(),
  ]);

  const statusMap = new Map((orderStats[0]?.byStatus || []).map((row) => [row._id, row]));
  const sum = (statuses, key) => statuses.reduce((acc, st) => acc + (statusMap.get(st)?.[key] ?? 0), 0);
  const ordersByStatus = Object.fromEntries([...statusMap].map(([status, row]) => [status, row.count]));

  // Spent = what was paid minus what was refunded (fully refunded orders net to 0).
  const totalSpent = sum(PURCHASED, 'totalAmount') - sum(PURCHASED, 'refunded');

  const reviewed = new Set(reviews.map((r) => `${r.orderId}:${r.productId}`));
  const downloadableProducts = new Set();
  let downloadableItems = 0;
  const purchasedItems = [];
  const reviewablePurchases = [];
  const recentDownloads = [];
  let totalDownloads = 0;
  // UTC months, zero-filled, built from the same orders as the list above.
  const activity = new Map(monthKeys(12).keys.map((month) => [month, { month, orders: 0, items: 0, spent: 0 }]));
  const reviewableSeen = new Set();

  for (const order of purchasedOrders) {
    const ents = new Map((order.downloads || []).map((d) => [String(d.itemId), d]));
    const bucket = activity.get(new Date(order.paidAt ?? order.createdAt).toISOString().slice(0, 7));
    if (bucket && SOLD_STATUSES.includes(order.status)) {
      bucket.orders += 1;
      bucket.items += order.items?.length ?? 0;
    }
    for (const item of order.items || []) {
      totalDownloads += ents.get(String(item._id))?.usedCount ?? 0;
      const lastDownloadedAt = ents.get(String(item._id))?.lastDownloadedAt;
      if (lastDownloadedAt) {
        recentDownloads.push({
          orderId: String(order._id),
          itemId: String(item._id),
          productId: String(item.productId),
          title: item.title,
          slug: item.slug,
          thumbnailUrl: item.thumbnailUrl ?? '',
          lastDownloadedAt,
        });
      }
      const state = itemDownloadState(order, item, ents.get(String(item._id)));
      if (state.downloadable) {
        downloadableItems += 1;
        downloadableProducts.add(String(item.productId));
      }
      const isReviewed = reviewed.has(`${order._id}:${item.productId}`);
      const entry = {
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        orderStatus: order.status,
        itemId: String(item._id),
        productId: String(item.productId),
        title: item.title,
        slug: item.slug,
        thumbnailUrl: item.thumbnailUrl ?? '',
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        lineTotal: item.lineTotal,
        purchasedAt: order.paidAt ?? order.createdAt,
        downloadable: state.downloadable,
        downloadStatus: state.status,
        reviewed: isReviewed,
      };
      purchasedItems.push(entry);
      const key = `${order._id}:${item.productId}`;
      if (!isReviewed && REVIEWABLE_ORDER_STATUSES.includes(order.status) && !reviewableSeen.has(key)) {
        reviewableSeen.add(key);
        reviewablePurchases.push({
          orderId: entry.orderId,
          orderNumber: entry.orderNumber,
          productId: entry.productId,
          title: entry.title,
          slug: entry.slug,
          thumbnailUrl: entry.thumbnailUrl,
          purchasedAt: entry.purchasedAt,
        });
      }
    }
  }

  // Net of refunds per month; fully refunded orders contribute nothing.
  for (const order of purchasedOrders) {
    const bucket = activity.get(new Date(order.paidAt ?? order.createdAt).toISOString().slice(0, 7));
    if (bucket) bucket.spent = roundMoney(bucket.spent + (order.total ?? 0) - (order.refundedAmount ?? 0));
  }

  return {
    // Orders that were paid and not fully refunded.
    totalPurchases: sum(SOLD_STATUSES, 'count'),
    purchasedItemsCount: sum(SOLD_STATUSES, 'items'),
    totalSpent: roundMoney(totalSpent),
    totalRefunded: roundMoney(sum(PURCHASED, 'refunded')),
    downloadableProductsCount: downloadableProducts.size,
    downloadableItemsCount: downloadableItems,
    // Download links actually issued for this buyer's purchases.
    totalDownloads,
    reviewsCount: reviews.length,
    ordersByStatus,
    totalOrdersAll: [...statusMap.values()].reduce((acc, row) => acc + row.count, 0),
    pendingOrdersCount: statusMap.get('pending')?.count ?? 0,
    refundedOrdersCount: statusMap.get('refunded')?.count ?? 0,
    recentPurchases: purchasedItems.filter((p) => p.orderStatus !== 'refunded').slice(0, 5),
    reviewablePurchases,
    recentDownloads: recentDownloads.sort((a, b) => b.lastDownloadedAt - a.lastDownloadedAt).slice(0, 5),
    monthlyActivity: [...activity.values()],
    recentOrders: recentOrdersDocs.map(sanitizeOrder),
    // Deprecated aliases kept for existing clients.
    ordersCount: sum(SOLD_STATUSES, 'count'),
    activeDownloadsCount: downloadableItems,
  };
}

/**
 * Seller Dashboard — live MongoDB aggregation for 90% net earnings, sales trend,
 * top products, product status breakdown, review summary, and store profile.
 */
export async function getSellerDashboard(sellerId, { days = 30, months = 12 } = {}) {
  const sellerObjId = new mongoose.Types.ObjectId(sellerId);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const now = new Date();
  // First day (UTC) of the oldest month in the history window.
  const monthsStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));

  const [orderAgg, productAgg, sellerUser] = await Promise.all([
    Order.aggregate([
      { $match: { 'items.sellerId': sellerObjId, status: { $in: SOLD_STATUSES } } },
      { $unwind: '$items' },
      { $match: { 'items.sellerId': sellerObjId } },
      // Net of refunds: gross, 10% platform fee and 90% seller share shrink together.
      {
        $set: {
          'items.lineTotal': kept('$items.lineTotal'),
          'items.platformFee': kept('$items.platformFee'),
          'items.sellerShare': kept('$items.sellerShare'),
        },
      },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                gross: { $sum: '$items.lineTotal' },
                platformFee: { $sum: '$items.platformFee' },
                netEarnings: { $sum: '$items.sellerShare' },
                unitsSold: { $sum: '$items.quantity' },
                orderIds: { $addToSet: '$_id' },
              },
            },
          ],
          salesTrend: [
            { $match: { $expr: { $gte: [{ $ifNull: ['$paidAt', '$createdAt'] }, since] } } },
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: '%Y-%m-%d',
                    date: { $ifNull: ['$paidAt', '$createdAt'] },
                  },
                },
                gross: { $sum: '$items.lineTotal' },
                netEarnings: { $sum: '$items.sellerShare' },
                unitsSold: { $sum: '$items.quantity' },
              },
            },
            { $sort: { _id: 1 } },
          ],
          monthly: [
            { $match: { $expr: { $gte: [{ $ifNull: ['$paidAt', '$createdAt'] }, monthsStart] } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: { $ifNull: ['$paidAt', '$createdAt'] } } },
                orderIds: { $addToSet: '$_id' },
                unitsSold: { $sum: '$items.quantity' },
                gross: { $sum: '$items.lineTotal' },
                platformFee: { $sum: '$items.platformFee' },
                netEarnings: { $sum: '$items.sellerShare' },
              },
            },
          ],
          // Best sellers: most units first, then earnings.
          topProducts: [
            {
              $group: {
                _id: '$items.productId',
                title: { $first: '$items.title' },
                slug: { $first: '$items.slug' },
                thumbnailUrl: { $first: '$items.thumbnailUrl' },
                gross: { $sum: '$items.lineTotal' },
                netEarnings: { $sum: '$items.sellerShare' },
                unitsSold: { $sum: '$items.quantity' },
              },
            },
            { $sort: { unitsSold: -1, netEarnings: -1 } },
            { $limit: 5 },
          ],
          verifiedSales: [{ $count: 'count' }],
        },
      },
    ]),
    Product.aggregate([
      { $match: { sellerId: sellerObjId } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          views: { $sum: '$stats.viewCount' },
        },
      },
    ]),
    User.findById(sellerObjId, 'name email status sellerProfile').lean(),
  ]);

  const sellerProductIds = await Product.find({ sellerId: sellerObjId }).distinct('_id');
  const [reviewAgg] = sellerProductIds.length
    ? await Review.aggregate([
        { $match: { productId: { $in: sellerProductIds }, status: 'published' } },
        {
          $group: {
            _id: null,
            totalReviews: { $sum: 1 },
            avgRating: { $avg: '$rating' },
            pendingReplies: {
              $sum: { $cond: [{ $eq: ['$reply', null] }, 1, 0] },
            },
          },
        },
      ])
    : [];

  const facet = orderAgg[0] || { totals: [], salesTrend: [], topProducts: [], monthly: [], verifiedSales: [] };

  // Zero-filled month series, oldest first.
  const monthlyMap = new Map((facet.monthly || []).map((m) => [m._id, m]));
  const monthlyHistory = [];
  for (let i = 0; i < months; i += 1) {
    const d = new Date(Date.UTC(monthsStart.getUTCFullYear(), monthsStart.getUTCMonth() + i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const m = monthlyMap.get(key);
    monthlyHistory.push({
      month: key,
      orders: m ? m.orderIds.length : 0,
      unitsSold: m?.unitsSold ?? 0,
      gross: roundMoney(m?.gross ?? 0),
      platformFee: roundMoney(m?.platformFee ?? 0),
      netEarnings: roundMoney(m?.netEarnings ?? 0),
    });
  }

  const topProductDocs = facet.topProducts.length
    ? await Product.find({ _id: { $in: facet.topProducts.map((p) => p._id) } }, { rating: 1, thumbnailUrl: 1, status: 1 }).lean()
    : [];
  const topProductMeta = new Map(topProductDocs.map((p) => [String(p._id), p]));
  const totals = facet.totals[0] || { gross: 0, platformFee: 0, netEarnings: 0, unitsSold: 0, orderIds: [] };

  const productsByStatus = { draft: 0, pending_review: 0, approved: 0, rejected: 0, archived: 0 };
  let totalViews = 0;
  let totalProducts = 0;
  for (const row of productAgg) {
    if (row._id in productsByStatus) productsByStatus[row._id] = row.count;
    totalViews += row.views || 0;
    totalProducts += row.count;
  }

  let parsedProfile = sellerUser?.sellerProfile ?? null;
  if (typeof parsedProfile === 'string') {
    try {
      parsedProfile = JSON.parse(parsedProfile);
    } catch {
      parsedProfile = null;
    }
  }

  return {
    revenue: {
      gross: roundMoney(totals.gross),
      platformFee: roundMoney(totals.platformFee),
      netEarnings: roundMoney(totals.netEarnings),
    },
    unitsSold: totals.unitsSold,
    ordersCount: totals.orderIds.length,
    salesTrend: facet.salesTrend.map((d) => ({
      date: d._id,
      gross: roundMoney(d.gross),
      netEarnings: roundMoney(d.netEarnings),
      unitsSold: d.unitsSold,
    })),
    // Sold order items from paid / partially refunded orders (fully refunded excluded).
    verifiedSales: facet.verifiedSales?.[0]?.count ?? 0,
    monthlyHistory,
    topProducts: facet.topProducts.map((p) => {
      const meta = topProductMeta.get(String(p._id));
      return {
        productId: String(p._id),
        title: p.title,
        slug: p.slug,
        thumbnailUrl: meta?.thumbnailUrl || p.thumbnailUrl || '',
        status: meta?.status ?? null,
        rating: { avg: meta?.rating?.avg ?? 0, count: meta?.rating?.count ?? 0 },
        gross: roundMoney(p.gross),
        netEarnings: roundMoney(p.netEarnings),
        unitsSold: p.unitsSold,
      };
    }),
    products: {
      total: totalProducts,
      totalViews,
      byStatus: productsByStatus,
    },
    reviews: {
      total: reviewAgg?.totalReviews ?? 0,
      avgRating: reviewAgg ? Math.round(reviewAgg.avgRating * 100) / 100 : 0,
      pendingReplies: reviewAgg?.pendingReplies ?? 0,
    },
    storeStatus: {
      accountStatus: sellerUser?.status ?? 'active',
      sellerProfile: parsedProfile,
    },
  };
}

/**
 * Admin Dashboard — live MongoDB aggregations across users, products, orders,
 * payments, seller applications, and reviews.
 */
/** Zero-filled 'YYYY-MM' keys for the last `months` UTC months, oldest first. */
function monthKeys(months) {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const keys = [];
  for (let i = 0; i < months; i += 1) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return { start, keys };
}

export async function getAdminDashboard({ months = 12 } = {}) {
  const { start: monthsStart, keys: monthList } = monthKeys(months);
  const [userAgg, productAgg, orderAgg, paymentAgg, pendingApps, hiddenReviews, paymentsNeedingReview, monthlyUsers] = await Promise.all([
    User.aggregate([
      {
        $facet: {
          byRole: [{ $group: { _id: '$role', count: { $sum: 1 } } }],
          byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
        },
      },
    ]),
    Product.aggregate([
      {
        $facet: {
          byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          featured: [{ $match: { isFeatured: true, status: 'approved' } }, { $count: 'count' }],
        },
      },
    ]),
    Order.aggregate([
      {
        $facet: {
          byStatus: [
            {
              $group: {
                _id: '$status',
                count: { $sum: 1 },
                total: { $sum: '$total' },
                refunded: { $sum: { $ifNull: ['$refundedAmount', 0] } },
                netTotal: { $sum: kept('$total') },
                platformFee: { $sum: kept('$platformFee') },
                sellerNet: { $sum: kept('$sellerNet') },
              },
            },
          ],
          topSellers: [
            { $match: { status: { $in: SOLD_STATUSES } } },
            { $unwind: '$items' },
            {
              $group: {
                _id: '$items.sellerId',
                gross: { $sum: kept('$items.lineTotal') },
                netEarnings: { $sum: kept('$items.sellerShare') },
                unitsSold: { $sum: '$items.quantity' },
              },
            },
            { $sort: { gross: -1 } },
            { $limit: 5 },
          ],
          monthly: [
            { $match: { status: { $in: SOLD_STATUSES } } },
            { $match: { $expr: { $gte: [{ $ifNull: ['$paidAt', '$createdAt'] }, monthsStart] } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: { $ifNull: ['$paidAt', '$createdAt'] } } },
                orders: { $sum: 1 },
                gmv: { $sum: kept('$total') },
                commission: { $sum: kept('$platformFee') },
                sellerNet: { $sum: kept('$sellerNet') },
              },
            },
          ],
        },
      },
    ]),
    Payment.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          amount: { $sum: '$amount' },
          commission: { $sum: '$commission' },
          refundedAmount: { $sum: { $ifNull: ['$refund.amount', 0] } },
        },
      },
    ]),
    SellerApplication.countDocuments({ status: 'pending' }),
    Review.countDocuments({ status: 'hidden' }),
    Payment.countDocuments({ needsReview: true }),
    User.aggregate([
      { $match: { createdAt: { $gte: monthsStart } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, count: { $sum: 1 } } },
    ]),
  ]);

  const usersFacet = userAgg[0] || { byRole: [], byStatus: [] };
  const usersByRole = { buyer: 0, seller: 0, admin: 0 };
  for (const r of usersFacet.byRole) {
    if (r._id in usersByRole) usersByRole[r._id] = r.count;
  }
  const usersByStatus = { active: 0, suspended: 0 };
  for (const s of usersFacet.byStatus) {
    if (s._id in usersByStatus) usersByStatus[s._id] = s.count;
  }
  const totalUsers = Object.values(usersByRole).reduce((a, b) => a + b, 0);

  const productsFacet = productAgg[0] || { byStatus: [], featured: [] };
  const productsByStatus = { draft: 0, pending_review: 0, approved: 0, rejected: 0, archived: 0 };
  for (const p of productsFacet.byStatus) {
    if (p._id in productsByStatus) productsByStatus[p._id] = p.count;
  }
  const totalProducts = Object.values(productsByStatus).reduce((a, b) => a + b, 0);

  const ordersFacet = orderAgg[0] || { byStatus: [], topSellers: [] };
  const ordersByStatus = {};
  let totalOrders = 0;
  let gmv = 0;
  let platformCommission = 0;
  let sellerNet = 0;
  let grossSales = 0;
  let refundedSales = 0;
  for (const o of ordersFacet.byStatus) {
    ordersByStatus[o._id] = o.count;
    totalOrders += o.count;
    if ([...SOLD_STATUSES, 'refunded'].includes(o._id)) {
      // Gross = everything ever paid; net (gmv) = gross minus refunds.
      grossSales += o.total;
      refundedSales += o.refunded;
    }
    if (SOLD_STATUSES.includes(o._id)) {
      gmv += o.netTotal;
      platformCommission += o.platformFee;
      sellerNet += o.sellerNet;
    }
  }

  const paymentsByStatus = {};
  let totalPayments = 0;
  let succeededVolume = 0;
  let refundedVolume = 0;
  let commissionTotal = 0;
  for (const p of paymentAgg) {
    paymentsByStatus[p._id] = p.count;
    totalPayments += p.count;
    if (p._id === 'succeeded') {
      succeededVolume += p.amount;
      commissionTotal += p.commission;
    }
    refundedVolume += p.refundedAmount || 0;
  }

  // Hydrate top sellers
  const topSellerIds = ordersFacet.topSellers.map((s) => s._id);
  const sellerUsers = topSellerIds.length
    ? await User.find({ _id: { $in: topSellerIds } }, 'name email sellerProfile').lean()
    : [];
  const sellerMap = new Map(sellerUsers.map((u) => [String(u._id), u]));

  const topSellers = ordersFacet.topSellers.map((s) => {
    const u = sellerMap.get(String(s._id));
    const profile = typeof u?.sellerProfile === 'string' ? JSON.parse(u.sellerProfile) : u?.sellerProfile;
    return {
      sellerId: String(s._id),
      name: u?.name ?? 'Unknown Seller',
      shopName: profile?.shopName ?? u?.name ?? 'Unknown Shop',
      gross: roundMoney(s.gross),
      netEarnings: roundMoney(s.netEarnings),
      unitsSold: s.unitsSold,
    };
  });

  const orderMonths = new Map((ordersFacet.monthly || []).map((m) => [m._id, m]));
  const userMonths = new Map(monthlyUsers.map((m) => [m._id, m.count]));
  const monthly = monthList.map((month) => {
    const o = orderMonths.get(month);
    return {
      month,
      orders: o?.orders ?? 0,
      gmv: roundMoney(o?.gmv ?? 0),
      commission: roundMoney(o?.commission ?? 0),
      sellerNet: roundMoney(o?.sellerNet ?? 0),
      newUsers: userMonths.get(month) ?? 0,
    };
  });

  return {
    commission: { rate: PLATFORM_COMMISSION_RATE, percent: PLATFORM_COMMISSION_RATE * 100 },
    monthly,
    users: {
      total: totalUsers,
      byRole: usersByRole,
      byStatus: usersByStatus,
    },
    products: {
      total: totalProducts,
      featured: productsFacet.featured[0]?.count ?? 0,
      byStatus: productsByStatus,
    },
    orders: {
      total: totalOrders,
      byStatus: ordersByStatus,
      // gmv = net sales (gross minus refunds); commission is 10% and sellerNet 90% of it.
      gmv: roundMoney(gmv),
      grossSales: roundMoney(grossSales),
      refundedSales: roundMoney(refundedSales),
      platformCommission: roundMoney(platformCommission),
      sellerNet: roundMoney(sellerNet),
    },
    payments: {
      total: totalPayments,
      needsReview: paymentsNeedingReview,
      byStatus: paymentsByStatus,
      succeededVolume: roundMoney(succeededVolume),
      refundedVolume: roundMoney(refundedVolume),
      commissionTotal: roundMoney(commissionTotal),
    },
    pendingQueues: {
      sellerApplications: pendingApps,
      productsPendingReview: productsByStatus.pending_review,
      hiddenReviews,
    },
    topSellers,
    ...(await getPlatformInsights()),
  };
}

/**
 * Category distribution, product performance and rating summary — each one
 * aggregation pipeline over verified records (sold orders net of refunds,
 * published reviews), so nothing is loaded and summed in JavaScript.
 */
async function getPlatformInsights() {
  const [catalogAgg, salesByCategory, topProducts, reviewAgg, categories] = await Promise.all([
    Product.aggregate([{ $group: { _id: '$category', total: { $sum: 1 }, approved: { $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] } } } }]),
    Order.aggregate([
      { $match: { status: { $in: SOLD_STATUSES } } },
      { $addFields: { _kept: KEPT_SHARE } },
      { $unwind: '$items' },
      { $lookup: { from: 'products', localField: 'items.productId', foreignField: '_id', as: '_p', pipeline: [{ $project: { category: 1 } }] } },
      {
        $group: {
          _id: { $ifNull: [{ $first: '$_p.category' }, 'uncategorized'] },
          unitsSold: { $sum: '$items.quantity' },
          revenue: { $sum: { $multiply: ['$items.lineTotal', '$_kept'] } },
        },
      },
    ]),
    Order.aggregate([
      { $match: { status: { $in: SOLD_STATUSES } } },
      { $addFields: { _kept: KEPT_SHARE } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.productId',
          title: { $first: '$items.title' },
          slug: { $first: '$items.slug' },
          sellerId: { $first: '$items.sellerId' },
          orders: { $sum: 1 },
          unitsSold: { $sum: '$items.quantity' },
          revenue: { $sum: { $multiply: ['$items.lineTotal', '$_kept'] } },
          commission: { $sum: { $multiply: ['$items.platformFee', '$_kept'] } },
        },
      },
      { $sort: { unitsSold: -1, revenue: -1, _id: 1 } },
      { $limit: 10 },
      { $lookup: { from: 'products', localField: '_id', foreignField: '_id', as: '_p', pipeline: [{ $project: { rating: 1, category: 1, status: 1, thumbnailUrl: 1 } }] } },
      { $set: { product: { $first: '$_p' } } },
      { $project: { _p: 0 } },
    ]),
    Review.aggregate([
      {
        $facet: {
          byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          published: [
            { $match: { status: 'published' } },
            { $group: { _id: '$rating', count: { $sum: 1 } } },
          ],
        },
      },
    ]),
    Category.find({}, { slug: 1, name: 1 }).lean(),
  ]);

  const names = new Map(categories.map((c) => [c.slug, c.name]));
  const sales = new Map(salesByCategory.map((r) => [r._id, r]));
  const slugs = new Set([...catalogAgg.map((r) => r._id), ...salesByCategory.map((r) => r._id)]);
  const categoryDistribution = [...slugs]
    .map((slug) => {
      const c = catalogAgg.find((r) => r._id === slug);
      return {
        category: slug ?? 'uncategorized',
        name: names.get(slug) ?? slug ?? 'Uncategorized',
        products: c?.total ?? 0,
        approvedProducts: c?.approved ?? 0,
        unitsSold: sales.get(slug)?.unitsSold ?? 0,
        revenue: roundMoney(sales.get(slug)?.revenue ?? 0),
      };
    })
    .sort((a, b) => b.approvedProducts - a.approvedProducts || b.revenue - a.revenue || a.category.localeCompare(b.category));

  const facet = reviewAgg[0] ?? { byStatus: [], published: [] };
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let ratingSum = 0;
  let publishedCount = 0;
  for (const r of facet.published) {
    if (r._id in distribution) distribution[r._id] = r.count;
    ratingSum += r._id * r.count;
    publishedCount += r.count;
  }
  const byStatus = { published: 0, hidden: 0 };
  for (const r of facet.byStatus) if (r._id in byStatus) byStatus[r._id] = r.count;

  return {
    categoryDistribution,
    productPerformance: topProducts.map((p) => ({
      productId: String(p._id),
      title: p.title,
      slug: p.slug,
      sellerId: String(p.sellerId),
      category: p.product?.category ?? null,
      status: p.product?.status ?? 'deleted',
      thumbnailUrl: p.product?.thumbnailUrl ?? '',
      orders: p.orders,
      unitsSold: p.unitsSold,
      revenue: roundMoney(p.revenue),
      commission: roundMoney(p.commission),
      rating: { avg: p.product?.rating?.avg ?? 0, count: p.product?.rating?.count ?? 0 },
    })),
    reviews: {
      total: byStatus.published + byStatus.hidden,
      published: byStatus.published,
      hidden: byStatus.hidden,
      // Average over published reviews only (hidden ones do not count toward ratings).
      avgRating: publishedCount ? Math.round((ratingSum / publishedCount) * 100) / 100 : 0,
      distribution,
    },
  };
}

/** Time-ranged admin KPIs (`GET /v1/admin/stats`). */
export async function getAdminStats({ days = 30, from, to } = {}) {
  const endDate = to ? new Date(to) : new Date();
  const startDate = from ? new Date(from) : new Date(endDate.getTime() - days * 24 * 60 * 60 * 1000);
  const dateRange = { $gte: startDate, $lte: endDate };

  const [newUsers, newProducts, orderAgg, paymentAgg] = await Promise.all([
    User.countDocuments({ createdAt: dateRange }),
    Product.countDocuments({ createdAt: dateRange }),
    Order.aggregate([
      { $match: { createdAt: dateRange } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          total: { $sum: kept('$total') },
          platformFee: { $sum: kept('$platformFee') },
        },
      },
    ]),
    Payment.aggregate([
      { $match: { createdAt: dateRange } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          amount: { $sum: '$amount' },
          refundedAmount: { $sum: { $ifNull: ['$refund.amount', 0] } },
        },
      },
    ]),
  ]);

  let paidOrders = 0;
  let totalOrders = 0;
  let gmv = 0;
  let commission = 0;
  for (const row of orderAgg) {
    totalOrders += row.count;
    if (SOLD_STATUSES.includes(row._id)) {
      paidOrders += row.count;
      gmv += row.total;
      commission += row.platformFee;
    }
  }

  let succeededPayments = 0;
  let refundedVolume = 0;
  for (const row of paymentAgg) {
    if (row._id === 'succeeded') succeededPayments += row.count;
    refundedVolume += row.refundedAmount || 0;
  }

  return {
    range: { from: startDate.toISOString(), to: endDate.toISOString() },
    newUsers,
    newProducts,
    orders: { total: totalOrders, paid: paidOrders, gmv: roundMoney(gmv), commission: roundMoney(commission) },
    payments: { succeeded: succeededPayments, refundedVolume: roundMoney(refundedVolume) },
  };
}
