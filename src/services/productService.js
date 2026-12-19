import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Category } from '../models/Category.js';
import { Product } from '../models/Product.js';
import { Order } from '../models/Order.js';
import { Review } from '../models/Review.js';
import { User } from '../models/User.js';
import { syncCategoryProductCount } from './categoryService.js';
import {
  deletePrivateFile,
  headPrivateObject,
  isS3Configured,
  verifyProductFiles,
  verifyProductImageUrls,
} from './storageService.js';
import { validateAssetFile } from './filePolicy.js';
import { syncPurchasedFilesForProduct } from './downloadService.js';
import { logger } from '../utils/logger.js';
import { ApiError } from '../utils/ApiError.js';
import { getPagination, buildMeta } from '../utils/pagination.js';
import { slugify } from '../utils/slug.js';

const SORT_MAP = {
  newest: { createdAt: -1, _id: -1 },
  // _effectivePrice = salePrice when set, else price (what checkout charges); added in the catalog pipeline.
  'price-asc': { _effectivePrice: 1, createdAt: -1, _id: -1 },
  'price-desc': { _effectivePrice: -1, createdAt: -1, _id: -1 },
  popular: { 'stats.salesCount': -1, createdAt: -1, _id: -1 },
  rating: { 'rating.avg': -1, 'rating.count': -1, createdAt: -1, _id: -1 },
  featured: { isFeatured: -1, 'stats.salesCount': -1, createdAt: -1, _id: -1 },
};
// Aliases accepted by the public catalog (client wording) → canonical keys above.
SORT_MAP['price-low'] = SORT_MAP['price-asc'];
SORT_MAP['price-high'] = SORT_MAP['price-desc'];
SORT_MAP['best-selling'] = SORT_MAP.popular;

/** SORT_MAP for plain find() lists (no pipeline): list price instead of the computed effective price. */
function findSort(key) {
  const sort = SORT_MAP[key] ?? SORT_MAP.newest;
  if (!('_effectivePrice' in sort)) return sort;
  const { _effectivePrice: dir, ...rest } = sort;
  return { price: dir, ...rest };
}

/** Every sort key the catalog accepts (canonical + aliases) — shared with validators. */
export const PRODUCT_SORT_KEYS = Object.freeze(Object.keys(SORT_MAP));

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Match products that contain at least one file of the requested type(s).
 * A type matches a file extension (`fig` → `*.fig`) or a MIME type fragment
 * (`zip` → `application/zip`).
 */
/** Extensions that mean the same file type. */
const FILE_TYPE_ALIASES = { jpg: ['jpg', 'jpeg'], jpeg: ['jpg', 'jpeg'], tif: ['tif', 'tiff'], tiff: ['tif', 'tiff'], htm: ['htm', 'html'], html: ['htm', 'html'] };

/**
 * Products with at least one file of the requested type(s), matched on the
 * file extension. The MIME type is only consulted for files without an
 * extension (so `zip` never matches .gz, and `pdf` never matches an .ai file).
 */
function buildFileTypeClause(fileTypes = []) {
  const exts = [...new Set(fileTypes.flatMap((t) => FILE_TYPE_ALIASES[t.replace(/^\./, '')] ?? [t.replace(/^\./, '')]))];
  if (exts.length === 0) return null;
  const alt = exts.map(escapeRegex).join('|');
  return {
    files: {
      $elemMatch: {
        $or: [
          { fileName: { $regex: `\\.(${alt})$`, $options: 'i' } },
          { fileName: { $not: /\.[a-z0-9]+$/i }, mimeType: { $regex: `/(x-)?(${alt})$`, $options: 'i' } },
        ],
      },
    },
  };
}

function summarizeFiles(files = []) {
  return {
    count: files.length,
    totalSizeBytes: files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0),
  };
}

function publicSellerInfo(sellerDoc) {
  if (!sellerDoc) return null;
  let profile = sellerDoc.sellerProfile ?? null;
  if (typeof profile === 'string') {
    // Better Auth may store json fields as strings; a malformed value must not 500 the catalog.
    try {
      profile = JSON.parse(profile);
    } catch {
      profile = null;
    }
  }
  return {
    id: String(sellerDoc._id),
    name: sellerDoc.name,
    image: sellerDoc.image ?? null,
    shopName: profile?.shopName ?? sellerDoc.name,
    shopSlug: profile?.shopSlug ?? null,
    bio: profile?.bio ?? '',
    logoUrl: profile?.logoUrl ?? '',
    bannerUrl: profile?.bannerUrl ?? '',
    links: Array.isArray(profile?.links) ? profile.links : [],
    website: profile?.website ?? '',
  };
}

/**
 * Public catalog representation: strips private `files[].storageKey` and
 * internal `moderation` notes; includes safe file metadata & summary.
 */
export function publicProduct(doc, sellerDoc = null) {
  const files = (doc.files || []).map(({ fileName, sizeBytes, mimeType }) => ({
    fileName,
    sizeBytes,
    mimeType: mimeType || 'application/octet-stream',
  }));
  const result = {
    id: String(doc._id),
    sellerId: String(doc.sellerId),
    title: doc.title,
    slug: doc.slug,
    description: doc.description,
    shortDescription: doc.shortDescription ?? '',
    category: doc.category,
    tags: doc.tags ?? [],
    price: doc.price,
    currency: doc.currency ?? 'USD',
    salePrice: doc.salePrice ?? null,
    stock: doc.stock ?? null,
    inStock: doc.stock == null || doc.stock > 0,
    thumbnailUrl: doc.thumbnailUrl ?? '',
    galleryUrls: doc.galleryUrls ?? [],
    previewUrl: doc.previewUrl ?? null,
    files,
    fileSummary: summarizeFiles(doc.files),
    version: doc.version ?? '1.0.0',
    changelog: doc.changelog ?? '',
    status: doc.status,
    stats: doc.stats ?? { salesCount: 0, viewCount: 0, revenue: 0 },
    rating: doc.rating ?? { avg: 0, count: 0 },
    isFeatured: Boolean(doc.isFeatured),
    isTrending: Boolean(doc.isTrending),
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
  if (sellerDoc) result.seller = publicSellerInfo(sellerDoc);
  return result;
}

/** Owner/Admin representation: includes full `files` (with `storageKey`) and `moderation`. */
export function privateProduct(doc) {
  return {
    id: String(doc._id),
    sellerId: String(doc.sellerId),
    title: doc.title,
    slug: doc.slug,
    description: doc.description,
    shortDescription: doc.shortDescription ?? '',
    category: doc.category,
    tags: doc.tags ?? [],
    price: doc.price,
    currency: doc.currency ?? 'USD',
    salePrice: doc.salePrice ?? null,
    stock: doc.stock ?? null,
    inStock: doc.stock == null || doc.stock > 0,
    thumbnailUrl: doc.thumbnailUrl ?? '',
    galleryUrls: doc.galleryUrls ?? [],
    previewUrl: doc.previewUrl ?? null,
    files: (doc.files || []).map((f) => ({
      fileName: f.fileName,
      storageKey: f.storageKey,
      sizeBytes: f.sizeBytes,
      mimeType: f.mimeType || 'application/octet-stream',
    })),
    fileSummary: summarizeFiles(doc.files),
    version: doc.version ?? '1.0.0',
    changelog: doc.changelog ?? '',
    status: doc.status,
    moderation: doc.moderation ?? null,
    stats: doc.stats ?? { salesCount: 0, viewCount: 0, revenue: 0 },
    rating: doc.rating ?? { avg: 0, count: 0 },
    isFeatured: Boolean(doc.isFeatured),
    isTrending: Boolean(doc.isTrending),
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

async function assertCategoryExists(slug) {
  const exists = await Category.exists({ slug });
  if (!exists) throw ApiError.badRequest(`Unknown category "${slug}"`);
}

async function resolveProductSlug(title, explicitSlug) {
  if (explicitSlug) {
    const taken = await Product.exists({ slug: explicitSlug });
    if (taken) throw ApiError.conflict(`Product slug "${explicitSlug}" is already taken`);
    return explicitSlug;
  }

  const base = slugify(title, { maxLength: 100 }) || 'product';
  if (!(await Product.exists({ slug: base }))) return base;

  for (let i = 2; i <= 20; i += 1) {
    const candidate = `${base}-${i}`;
    if (!(await Product.exists({ slug: candidate }))) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** Search terms: up to 8 distinct words, each at most 40 characters. */
function searchTerms(q) {
  return [...new Set(String(q || '').toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8).map((w) => w.slice(0, 40));
}

/**
 * Partial, case-insensitive search: every word must appear in the title, the
 * description or a tag ("ico pack" finds "3D Icon Pack").
 */
function buildSearchClause(q) {
  const words = searchTerms(q);
  if (words.length === 0) return null;
  return {
    $and: words.map((word) => {
      const rx = new RegExp(escapeRegex(word), 'i');
      return { $or: [{ title: rx }, { description: rx }, { tags: rx }] };
    }),
  };
}

/** Relevance for the default sort of a search: phrase in title > word in title > tag > description. */
function relevanceStage(q) {
  const words = searchTerms(q);
  const phrase = escapeRegex(String(q).trim());
  const inTitle = (re) => ({ $cond: [{ $regexMatch: { input: '$title', regex: re, options: 'i' } }, 1, 0] });
  const inDesc = (re) => ({ $cond: [{ $regexMatch: { input: { $ifNull: ['$description', ''] }, regex: re, options: 'i' } }, 1, 0] });
  const inTags = (re) => ({
    $cond: [
      { $anyElementTrue: [{ $map: { input: { $ifNull: ['$tags', []] }, as: 't', in: { $regexMatch: { input: '$$t', regex: re, options: 'i' } } } }] },
      1,
      0,
    ],
  });
  const terms = [{ $multiply: [6, inTitle(phrase)] }];
  for (const w of words) {
    const re = escapeRegex(w);
    terms.push({ $multiply: [3, inTitle(re)] }, { $multiply: [2, inTags(re)] }, inDesc(re));
  }
  return { $addFields: { _relevance: { $add: terms } } };
}

function buildPublicFilter(query) {
  const filter = { status: 'approved' };
  const and = [];
  if (query.category) filter.category = query.category;
  if (query.tag) filter.tags = query.tag;
  if (query.seller) filter.sellerId = new mongoose.Types.ObjectId(query.seller);
  if (query.featured !== undefined) filter.isFeatured = query.featured;
  // Price range is applied on the effective price in listPublicProducts (see priceStages).
  if (query.minRating !== undefined) filter['rating.avg'] = { $gte: query.minRating };
  // File type and search both use $or, so each goes in its own $and branch.
  const fileTypeClause = buildFileTypeClause(query.fileType);
  if (fileTypeClause) and.push(fileTypeClause);
  const searchClause = buildSearchClause(query.q);
  if (searchClause) and.push(searchClause);
  if (and.length > 0) filter.$and = and;
  // Applied last so no query parameter can widen the public catalog beyond approved products.
  filter.status = 'approved';
  return filter;
}

/**
 * Public list representation with the same safe seller summary that the
 * detail endpoint returns — one batched User lookup per page (no N+1).
 */
export async function toPublicProductsWithSellers(docs = []) {
  if (docs.length === 0) return [];
  const sellerIds = [...new Set(docs.map((d) => String(d.sellerId)).filter(mongoose.isValidObjectId))];
  const sellers = sellerIds.length
    ? await User.find(
        { _id: { $in: sellerIds.map((id) => new mongoose.Types.ObjectId(id)) } },
        'name image sellerProfile',
      ).lean()
    : [];
  const sellerById = new Map(sellers.map((s) => [String(s._id), s]));
  return docs.map((doc) => publicProduct(doc, sellerById.get(String(doc.sellerId)) ?? null));
}

/** Public catalog list: approved products with search, filters, sorting, pagination. */
export async function listPublicProducts(query = {}) {
  const filter = buildPublicFilter(query);
  const pagination = getPagination(query);

  // A search without an explicit sort is ranked by relevance; otherwise the chosen sort wins.
  const byRelevance = Boolean(query.q) && !query.sort && searchTerms(query.q).length > 0;
  const sort = byRelevance ? { _relevance: -1, ...SORT_MAP.popular } : SORT_MAP[query.sort] ?? SORT_MAP.newest;

  const price = {};
  if (query.min !== undefined) price.$gte = query.min;
  if (query.max !== undefined) price.$lte = query.max;

  const [result] = await Product.aggregate([
    { $match: filter },
    { $addFields: { _effectivePrice: { $ifNull: ['$salePrice', '$price'] } } },
    ...(Object.keys(price).length > 0 ? [{ $match: { _effectivePrice: price } }] : []),
    ...(byRelevance ? [relevanceStage(query.q)] : []),
    {
      $facet: {
        items: [{ $sort: sort }, { $skip: pagination.skip }, { $limit: pagination.limit }, { $project: { _relevance: 0, _effectivePrice: 0 } }],
        total: [{ $count: 'n' }],
      },
    },
  ]);
  const total = result?.total?.[0]?.n ?? 0;
  const appliedSort = byRelevance ? 'relevance' : query.sort ?? 'newest';
  return {
    items: await toPublicProductsWithSellers(result?.items ?? []),
    meta: { ...buildMeta(total, pagination), sort: appliedSort },
  };
}

/** Public featured approved products. */
export async function listFeaturedProducts(query = {}) {
  const filter = { status: 'approved', isFeatured: true };
  const pagination = getPagination(query, { defaultLimit: 8 });
  const [docs, total] = await Promise.all([
    Product.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Product.countDocuments(filter),
  ]);
  // The home page always needs a full row: when fewer products are flagged than asked for,
  // top up the first page with other approved products (best-selling, then newest).
  if (pagination.skip === 0 && docs.length < pagination.limit) {
    const extra = await Product.find({ status: 'approved', isFeatured: { $ne: true } })
      .sort({ 'stats.salesCount': -1, createdAt: -1, _id: -1 })
      .limit(pagination.limit - docs.length)
      .lean();
    docs.push(...extra);
  }
  return { items: await toPublicProductsWithSellers(docs), meta: buildMeta(Math.max(total, docs.length), pagination) };
}

/** Public trending approved products ranked by salesCount then rating. */
export async function listTrendingProducts(query = {}) {
  const filter = { status: 'approved' };
  const pagination = getPagination(query, { defaultLimit: 8 });
  const [docs, total] = await Promise.all([
    Product.find(filter)
      .sort({ 'stats.salesCount': -1, 'rating.avg': -1, createdAt: -1, _id: -1 })
      .skip(pagination.skip)
      .limit(pagination.limit)
      .lean(),
    Product.countDocuments(filter),
  ]);
  return { items: await toPublicProductsWithSellers(docs), meta: buildMeta(total, pagination) };
}

/** Public product detail by slug (approved only), including safe seller info. */
export async function getPublicProductBySlug(slug) {
  const doc = await Product.findOne({ slug: String(slug).toLowerCase(), status: 'approved' }).lean();
  if (!doc) throw ApiError.notFound('Product not found');
  const seller = await User.findById(doc.sellerId, 'name image sellerProfile').lean();
  return publicProduct(doc, seller);
}

/** Public preview metadata + short-lived signed preview token for approved products. */
export async function getPublicProductPreview(id) {
  if (!mongoose.isValidObjectId(id)) throw ApiError.notFound('Product not found');
  const doc = await Product.findOne({ _id: id, status: 'approved' }).lean();
  if (!doc) throw ApiError.notFound('Product not found');

  let previewToken = null;
  let expiresAt = null;
  if (doc.previewUrl) {
    previewToken = jwt.sign(
      { sub: String(doc._id), purpose: 'preview', previewUrl: doc.previewUrl },
      env.JWT_DOWNLOAD_SECRET,
      { expiresIn: env.JWT_DOWNLOAD_TTL, issuer: 'pixelmart', audience: 'pixelmart-preview' },
    );
    const decoded = jwt.decode(previewToken);
    if (decoded?.exp) expiresAt = new Date(decoded.exp * 1000).toISOString();
  }

  return {
    productId: String(doc._id),
    title: doc.title,
    slug: doc.slug,
    thumbnailUrl: doc.thumbnailUrl ?? '',
    galleryUrls: doc.galleryUrls ?? [],
    previewUrl: doc.previewUrl ?? null,
    previewToken,
    expiresAt,
  };
}

/** Seller's own products (all statuses). */
export async function listSellerProducts(sellerId, query = {}) {
  const filter = { sellerId: new mongoose.Types.ObjectId(sellerId) };
  if (query.status) filter.status = query.status;
  if (query.category) filter.category = query.category;
  Object.assign(filter, buildSearchClause(query.q));

  const pagination = getPagination(query);
  const [items, total] = await Promise.all([
    Product.find(filter).sort({ createdAt: -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Product.countDocuments(filter),
  ]);
  return { items: items.map(privateProduct), meta: buildMeta(total, pagination) };
}

/** Load raw product by ID (lean) or null — used by ownership guard and detail lookups. */
export async function getRawProductById(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Product.findById(id).lean();
}

export async function getSellerProductById(id) {
  const doc = await getRawProductById(id);
  if (!doc) throw ApiError.notFound('Product not found');
  return privateProduct(doc);
}

/**
 * Fields buyers rely on: changing any of them on an approved product needs
 * re-approval. Tags, version and changelog are housekeeping and stay live.
 */
export const REVIEWED_PRODUCT_FIELDS = Object.freeze([
  'title',
  'slug',
  'description',
  'shortDescription',
  'category',
  'price',
  'salePrice',
  'thumbnailUrl',
  'galleryUrls',
  'previewUrl',
  'files',
]);

function comparable(field, value) {
  if (field === 'files') {
    return JSON.stringify((value ?? []).map((f) => [f.storageKey, f.fileName]));
  }
  if (value === undefined || value === '') return JSON.stringify(null);
  return JSON.stringify(value);
}

/** True when `update` actually changes a reviewed field compared to `existing`. */
function changesReviewedFields(existing, update) {
  return REVIEWED_PRODUCT_FIELDS.some(
    (field) => update[field] !== undefined && comparable(field, update[field]) !== comparable(field, existing[field]),
  );
}

/**
 * Approval needs at least one deliverable file: each must pass the file policy
 * and, with R2/S3 configured, exist in private storage.
 */
async function assertApprovableFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw ApiError.conflict('Products without digital files cannot be approved');
  }
  const checkStorage = isS3Configured();
  for (const file of files) {
    if (!file?.storageKey) throw ApiError.conflict('Product has a digital file without a storage location');
    try {
      validateAssetFile({ fileName: file.fileName, mimeType: file.mimeType });
    } catch (err) {
      throw ApiError.conflict(`Digital file "${file.fileName}" is not a valid product file: ${err.message}`);
    }
    if (checkStorage) {
      const object = await headPrivateObject(file.storageKey);
      if (!object || object.sizeBytes <= 0) {
        throw ApiError.conflict(`Digital file "${file.fileName}" is missing from storage; ask the seller to re-upload it`);
      }
    }
  }
}

function imageUrlsOf(doc) {
  return [doc.thumbnailUrl, ...(doc.galleryUrls ?? []), doc.previewUrl].filter(Boolean);
}

/** Every product outside `draft` must deliver at least one digital file. */
function assertHasDigitalFiles(files, action = 'submit a product for review') {
  if (!Array.isArray(files) || files.length === 0) {
    throw ApiError.badRequest(`At least one digital file is required to ${action}`);
  }
}

/**
 * Create a product owned by `sellerId`. Category must exist; status is draft
 * or pending_review (never approved — only an admin can approve). Non-draft
 * products need at least one private digital file.
 */
export async function createProduct({ sellerId, data }) {
  await assertCategoryExists(data.category);
  // Ownership + type checks on attached storage keys (and real object metadata with R2/S3).
  const status = data.status === 'draft' ? 'draft' : 'pending_review';
  if (status !== 'draft') assertHasDigitalFiles(data.files);
  const files = await verifyProductFiles(data.files ?? [], { sellerId });
  await verifyProductImageUrls(imageUrlsOf(data), { sellerId });
  const slug = await resolveProductSlug(data.title, data.slug);

  const [created] = await Product.create([
    {
      sellerId: new mongoose.Types.ObjectId(sellerId),
      title: data.title,
      slug,
      description: data.description,
      shortDescription: data.shortDescription ?? '',
      category: data.category,
      tags: data.tags ?? [],
      price: data.price,
      salePrice: data.salePrice ?? null,
      stock: data.stock ?? null,
      thumbnailUrl: data.thumbnailUrl ?? '',
      galleryUrls: data.galleryUrls ?? [],
      previewUrl: data.previewUrl ? data.previewUrl : null,
      files,
      version: data.version ?? '1.0.0',
      changelog: data.changelog ?? '',
      status,
    },
  ]);

  return privateProduct(created.toObject());
}

/**
 * Update whitelisted metadata on a non-archived product (ownership already checked).
 * Editing an approved product sends it back to `pending_review`, so sellers
 * cannot change a live listing without moderation. An admin editing someone
 * else's product keeps its status.
 */
export async function updateProduct({ id, data, actor = {} }) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');
  if (existing.status === 'archived') {
    throw ApiError.conflict('Archived products cannot be edited');
  }

  if (data.category !== undefined && data.category !== existing.category) {
    await assertCategoryExists(data.category);
  }

  const nextPrice = data.price !== undefined ? data.price : existing.price;
  const nextSalePrice = data.salePrice !== undefined ? data.salePrice : existing.salePrice;
  if (nextSalePrice !== null && nextSalePrice !== undefined && nextSalePrice >= nextPrice) {
    throw ApiError.badRequest('Sale price must be less than regular price');
  }

  if (data.files !== undefined && existing.status !== 'draft') {
    assertHasDigitalFiles(data.files, 'keep a submitted product');
  }
  if (data.files !== undefined) {
    // New keys must live in the product owner's namespace (an admin editing
    // someone's product cannot attach other sellers' assets either).
    data = {
      ...data,
      files: await verifyProductFiles(data.files, { sellerId: existing.sellerId, existingFiles: existing.files ?? [] }),
    };
  }

  const imageFieldsChanged = ['thumbnailUrl', 'galleryUrls', 'previewUrl'].some((key) => data[key] !== undefined);
  if (imageFieldsChanged) {
    await verifyProductImageUrls(
      imageUrlsOf({
        thumbnailUrl: data.thumbnailUrl ?? existing.thumbnailUrl,
        galleryUrls: data.galleryUrls ?? existing.galleryUrls,
        previewUrl: data.previewUrl !== undefined ? data.previewUrl : existing.previewUrl,
      }),
      { sellerId: existing.sellerId, existingUrls: imageUrlsOf(existing) },
    );
  }

  const update = {};
  const fields = [
    'title',
    'description',
    'shortDescription',
    'category',
    'tags',
    'price',
    'salePrice',
    'stock',
    'thumbnailUrl',
    'galleryUrls',
    'files',
    'version',
    'changelog',
  ];
  for (const key of fields) {
    if (data[key] !== undefined) update[key] = data[key];
  }
  if (data.previewUrl !== undefined) {
    update.previewUrl = data.previewUrl ? data.previewUrl : null;
  }

  const actingForOtherSeller = actor.isAdmin && String(actor.userId) !== String(existing.sellerId);
  const requeue = existing.status === 'approved' && !actingForOtherSeller && changesReviewedFields(existing, update);
  if (requeue) update.status = 'pending_review';

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    { $set: update },
    { returnDocument: 'after', runValidators: true },
  ).lean();

  if (requeue) {
    await Promise.all([syncCategoryProductCount(existing.category), syncCategoryProductCount(updated.category)]);
  } else if (data.category !== undefined && data.category !== existing.category && existing.status === 'approved') {
    await Promise.all([syncCategoryProductCount(existing.category), syncCategoryProductCount(data.category)]);
  }

  return privateProduct(updated);
}

/** Seller submits a draft or rejected product for admin review. */
export async function submitProduct(id) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');
  if (!['draft', 'rejected'].includes(existing.status)) {
    throw ApiError.conflict(`Cannot submit a product with status "${existing.status}"`);
  }

  assertHasDigitalFiles(existing.files);

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    { $set: { status: 'pending_review' } },
    { returnDocument: 'after' },
  ).lean();
  return privateProduct(updated);
}

/** Seller archives their own product (idempotent if already archived). */
export async function archiveProductBySeller(id) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');

  if (existing.status === 'archived') return privateProduct(existing);

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    { $set: { status: 'archived', isFeatured: false } },
    { returnDocument: 'after' },
  ).lean();

  if (existing.status === 'approved') {
    await syncCategoryProductCount(existing.category);
  }
  return privateProduct(updated);
}

/** Admin product queue: all statuses with filters, sorting, pagination. */
export async function listAdminProducts(query = {}) {
  const filter = {};
  if (query.status) filter.status = query.status;
  if (query.category) filter.category = query.category;
  if (query.isFeatured !== undefined) filter.isFeatured = query.isFeatured;
  if (query.sellerId) {
    if (!mongoose.isValidObjectId(query.sellerId)) {
      return { items: [], meta: buildMeta(0, getPagination(query)) };
    }
    filter.sellerId = new mongoose.Types.ObjectId(query.sellerId);
  }
  Object.assign(filter, buildSearchClause(query.q));

  const pagination = getPagination(query);
  const sort = query.sort ? findSort(query.sort) : SORT_MAP.newest;

  const countFilter = { ...filter };
  delete countFilter.status;
  const [items, total, counts] = await Promise.all([
    Product.find(filter).sort(sort).skip(pagination.skip).limit(pagination.limit).lean(),
    Product.countDocuments(filter),
    Product.aggregate([{ $match: countFilter }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);

  const sellerIds = [...new Set(items.map((p) => String(p.sellerId)))];
  const sellers = sellerIds.length
    ? await User.find({ _id: { $in: sellerIds.map((id) => new mongoose.Types.ObjectId(id)) } }, { name: 1, email: 1 }).lean()
    : [];
  const sellerById = new Map(sellers.map((u) => [String(u._id), { id: String(u._id), name: u.name ?? '', email: u.email ?? '' }]));

  const statusCounts = { draft: 0, pending_review: 0, approved: 0, rejected: 0, archived: 0 };
  for (const row of counts) if (row._id in statusCounts) statusCounts[row._id] = row.count;

  return {
    items: items.map((p) => ({ ...privateProduct(p), seller: sellerById.get(String(p.sellerId)) ?? null })),
    meta: { ...buildMeta(total, pagination), statusCounts },
  };
}

export async function getAdminProductById(id) {
  const doc = await getRawProductById(id);
  if (!doc) throw ApiError.notFound('Product not found');
  return privateProduct(doc);
}

/** Admin approves a product → visible in public catalog; updates category count. */
export async function approveProduct({ id, adminId, note = '' }) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');
  if (existing.status === 'approved') throw ApiError.conflict('Product is already approved');
  if (existing.status === 'archived') throw ApiError.conflict('Archived products cannot be approved');
  if (String(existing.sellerId) === String(adminId)) {
    throw ApiError.forbidden('You cannot approve your own product; another admin must review it');
  }
  await assertApprovableFiles(existing.files);

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    {
      $set: {
        status: 'approved',
        moderation: {
          reviewedBy: mongoose.isValidObjectId(adminId) ? new mongoose.Types.ObjectId(adminId) : null,
          reviewedAt: new Date(),
          reason: note,
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();

  await syncCategoryProductCount(existing.category);
  // Buyers move to the newly approved files; links for the old version stop working.
  await syncPurchasedFilesForProduct(updated);
  return privateProduct(updated);
}

/** Admin rejects a product with a required reason; updates category count if previously approved. */
export async function rejectProduct({ id, adminId, reason }) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');
  if (existing.status === 'archived') throw ApiError.conflict('Archived products cannot be rejected');

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    {
      $set: {
        status: 'rejected',
        isFeatured: false,
        moderation: {
          reviewedBy: mongoose.isValidObjectId(adminId) ? new mongoose.Types.ObjectId(adminId) : null,
          reviewedAt: new Date(),
          reason,
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();

  if (existing.status === 'approved') {
    await syncCategoryProductCount(existing.category);
  }
  return privateProduct(updated);
}

/** Admin archives any non-archived product with an optional reason. */
export async function archiveProductByAdmin({ id, adminId, reason = '' }) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');
  if (existing.status === 'archived') throw ApiError.conflict('Product is already archived');

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    {
      $set: {
        status: 'archived',
        isFeatured: false,
        moderation: {
          reviewedBy: mongoose.isValidObjectId(adminId) ? new mongoose.Types.ObjectId(adminId) : null,
          reviewedAt: new Date(),
          reason,
        },
      },
    },
    { returnDocument: 'after' },
  ).lean();

  if (existing.status === 'approved') {
    await syncCategoryProductCount(existing.category);
  }
  return privateProduct(updated);
}

/**
 * Admin permanently deletes a product. Products that were ever ordered are
 * refused (409): buyers keep access to what they paid for, so those must be
 * archived instead. Stored files are removed best-effort.
 */
export async function deleteProductByAdmin({ id }) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');

  const ordered = await Order.exists({ 'items.productId': existing._id });
  if (ordered) {
    throw ApiError.conflict('This product has orders, so buyers still need it. Archive it instead of deleting it.');
  }

  await Product.deleteOne({ _id: existing._id });
  await Review.deleteMany({ productId: existing._id });
  if (existing.status === 'approved') await syncCategoryProductCount(existing.category);

  // Only keys not used by any other product (seeded data may share keys).
  for (const file of existing.files ?? []) {
    if (!file?.storageKey) continue;
    const shared = await Product.exists({ 'files.storageKey': file.storageKey });
    if (!shared) {
      await deletePrivateFile(file.storageKey).catch((err) =>
        logger.warn({ err: err?.message }, 'Failed to delete stored file of deleted product'),
      );
    }
  }
  return { id: String(existing._id), deleted: true };
}

/** Admin toggles or sets `isFeatured` on an approved product. */
export async function featureProduct({ id, isFeatured }) {
  const existing = await getRawProductById(id);
  if (!existing) throw ApiError.notFound('Product not found');

  const nextFeatured = isFeatured !== undefined ? isFeatured : !existing.isFeatured;
  if (nextFeatured && existing.status !== 'approved') {
    throw ApiError.conflict('Only approved products can be featured');
  }

  const updated = await Product.findByIdAndUpdate(
    existing._id,
    { $set: { isFeatured: nextFeatured } },
    { returnDocument: 'after' },
  ).lean();
  return privateProduct(updated);
}
