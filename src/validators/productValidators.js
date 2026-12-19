import { z } from 'zod';
import { isSafeStorageKey } from '../services/storageService.js';
import { PRODUCT_SORT_KEYS } from '../services/productService.js';

// http(s) only — z.url() alone also accepts javascript:/data: URLs, which the client renders.
const httpUrl = (message) => z.url({ protocol: /^https?$/, message });

const urlOrEmpty = z
  .union([httpUrl('Must be a valid http(s) URL'), z.literal('')])
  .refine((v) => v === '' || v.length <= 2048, { message: 'URL must be at most 2048 characters' });

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Stripe Checkout cannot charge less than $0.50, so cheaper products could never be bought.
const MIN_PRICE = 0.5;
const MIN_PRICE_MESSAGE = 'Price must be at least $0.50';

export const productFileSchema = z.object({
  fileName: z.string().trim().min(1, 'File name is required').max(255),
  storageKey: z
    .string()
    .trim()
    .min(1, 'Storage key is required')
    .max(500)
    .refine(isSafeStorageKey, 'Storage key contains invalid path characters'),
  sizeBytes: z.number().int().min(0, 'File size cannot be negative').max(10 * 1024 * 1024 * 1024),
  mimeType: z.string().trim().min(1).max(120).default('application/octet-stream'),
});

const tagsSchema = z
  .array(z.string().trim().min(1).max(40))
  .max(20)
  .transform((items) => [...new Set(items.map((t) => t.toLowerCase()).filter(Boolean))]);

export const createProductSchema = z
  .object({
    title: z.string().trim().min(3, 'Title must be at least 3 characters').max(140),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(3)
      .max(140)
      .regex(slugPattern, 'Slug may only contain lowercase letters, numbers, and hyphens')
      .optional(),
    description: z.string().trim().min(20, 'Description must be at least 20 characters').max(10000),
    shortDescription: z.string().trim().max(200, 'Short description must be 200 characters or fewer').default(''),
    category: z.string().trim().toLowerCase().min(2, 'Category is required').max(80),
    tags: tagsSchema.default([]),
    price: z.number().finite().min(MIN_PRICE, MIN_PRICE_MESSAGE).max(100000),
    salePrice: z.number().finite().min(MIN_PRICE, `Sale ${MIN_PRICE_MESSAGE.toLowerCase()}`).max(100000).nullable().optional(),
    // Optional inventory. Omit or send null for unlimited (digital goods default).
    stock: z.number().int('Stock must be a whole number').min(0, 'Stock cannot be negative').max(1_000_000).nullable().optional(),
    thumbnailUrl: urlOrEmpty.default(''),
    galleryUrls: z.array(httpUrl('Gallery items must be valid http(s) URLs').max(2048)).max(12).default([]),
    previewUrl: urlOrEmpty.nullable().optional(),
    files: z.array(productFileSchema).max(20).default([]),
    version: z.string().trim().min(1).max(40).default('1.0.0'),
    changelog: z.string().trim().max(4000).default(''),
    // Sellers can create drafts or submit for review; never self-approve.
    status: z.enum(['draft', 'pending_review']).default('pending_review'),
  })
  .refine((v) => v.salePrice == null || v.salePrice < v.price, {
    message: 'Sale price must be less than regular price',
    path: ['salePrice'],
  })
  .refine((v) => v.status === 'draft' || v.files.length > 0, {
    message: 'At least one digital file is required to submit a product for review',
    path: ['files'],
  });

export const updateProductSchema = z
  .object({
    title: z.string().trim().min(3, 'Title must be at least 3 characters').max(140).optional(),
    description: z.string().trim().min(20, 'Description must be at least 20 characters').max(10000).optional(),
    shortDescription: z.string().trim().max(200, 'Short description must be 200 characters or fewer').optional(),
    category: z.string().trim().toLowerCase().min(2).max(80).optional(),
    tags: tagsSchema.optional(),
    price: z.number().finite().min(MIN_PRICE, MIN_PRICE_MESSAGE).max(100000).optional(),
    salePrice: z.number().finite().min(MIN_PRICE, `Sale ${MIN_PRICE_MESSAGE.toLowerCase()}`).max(100000).nullable().optional(),
    stock: z.number().int('Stock must be a whole number').min(0, 'Stock cannot be negative').max(1_000_000).nullable().optional(),
    thumbnailUrl: urlOrEmpty.optional(),
    galleryUrls: z.array(httpUrl('Gallery items must be valid http(s) URLs').max(2048)).max(12).optional(),
    previewUrl: urlOrEmpty.nullable().optional(),
    files: z.array(productFileSchema).max(20).optional(),
    version: z.string().trim().min(1).max(40).optional(),
    changelog: z.string().trim().max(4000).optional(),
  })
  .refine((v) => Object.values(v).some((val) => val !== undefined), {
    message: 'Provide at least one updatable field',
  })
  .refine((v) => v.price === undefined || v.salePrice == null || v.salePrice < v.price, {
    message: 'Sale price must be less than regular price',
    path: ['salePrice'],
  });

const paginationFields = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  offset: z.coerce.number().int().min(0).optional(),
};

const priceParam = z.coerce.number().finite().min(0).optional();
const ratingParam = z.coerce.number().finite().min(0).max(5).optional();

/** `fileType=zip,fig` (or repeated `fileType=zip&fileType=fig`) → ['zip', 'fig']. */
const fileTypeParam = z
  .union([z.string(), z.array(z.string())])
  .transform((value) =>
    [
      ...new Set(
        (Array.isArray(value) ? value : [value])
          .flatMap((v) => v.split(','))
          .map((v) => v.trim().toLowerCase().replace(/^\./, ''))
          .filter(Boolean),
      ),
    ],
  )
  .pipe(
    z
      .array(z.string().max(40).regex(/^[a-z0-9][a-z0-9+.-]*$/, 'fileType may only contain letters, numbers, "+", "." and "-"'))
      .max(10),
  )
  .optional();

/**
 * Public catalog query. Canonical names: q, category, minPrice, maxPrice,
 * minRating, fileType, sort. Legacy aliases stay accepted: min/max (price),
 * rating (minRating), and sort keys price-asc/price-desc/popular.
 */
export const listProductsQuerySchema = z
  .object({
    q: z.string().trim().max(120).optional(),
    keyword: z.string().trim().max(120).optional(),
    category: z.string().trim().toLowerCase().max(80).optional(),
    tag: z.string().trim().toLowerCase().max(40).optional(),
    seller: z.string().regex(/^[a-f\d]{24}$/i, 'seller must be a valid seller id').optional(),
    minPrice: priceParam,
    maxPrice: priceParam,
    min: priceParam,
    max: priceParam,
    minRating: ratingParam,
    rating: ratingParam,
    fileType: fileTypeParam,
    featured: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    sort: z.enum(PRODUCT_SORT_KEYS).optional(),
    ...paginationFields,
  })
  .transform(({ keyword, minPrice, maxPrice, rating, ...rest }) => ({
    ...rest,
    q: rest.q || keyword || undefined,
    min: minPrice ?? rest.min,
    max: maxPrice ?? rest.max,
    minRating: rest.minRating ?? rating,
    // "all" is the client's no-filter sentinel, not a category slug.
    category: rest.category === 'all' || rest.category === '' ? undefined : rest.category,
  }))
  .refine((v) => v.min === undefined || v.max === undefined || v.min <= v.max, {
    message: 'minPrice cannot exceed maxPrice',
    path: ['minPrice'],
  });

export const featuredOrTrendingQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  page: z.coerce.number().int().min(1).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const sellerProductsQuerySchema = z.object({
  status: z.enum(['draft', 'pending_review', 'approved', 'rejected', 'archived']).optional(),
  category: z.string().trim().toLowerCase().max(80).optional(),
  q: z.string().trim().max(120).optional(),
  ...paginationFields,
});

export const adminProductsQuerySchema = z.object({
  status: z.enum(['draft', 'pending_review', 'approved', 'rejected', 'archived']).optional(),
  category: z.string().trim().toLowerCase().max(80).optional(),
  sellerId: z.string().trim().max(64).optional(),
  q: z.string().trim().max(120).optional(),
  isFeatured: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  sort: z.enum(PRODUCT_SORT_KEYS).optional(),
  ...paginationFields,
});

export const approveProductSchema = z.object({
  note: z.string().trim().max(1000).default(''),
});

// A reason the seller can act on: a real sentence, not "no", "bad" or "xxxxxxxxxx".
export const MIN_REJECTION_REASON_LENGTH = 15;
export const rejectProductSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(MIN_REJECTION_REASON_LENGTH, `Rejection reason must be at least ${MIN_REJECTION_REASON_LENGTH} characters`)
    .max(1000)
    .refine((v) => (v.match(/[\p{L}]{2,}/gu) ?? []).length >= 3, {
      message: 'Rejection reason must explain what the seller needs to fix (at least three words)',
    })
    .refine((v) => new Set(v.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')).size >= 5, {
      message: 'Rejection reason must explain what the seller needs to fix',
    }),
});

export const archiveProductSchema = z.object({
  reason: z.string().trim().max(1000).default(''),
});

export const featureProductSchema = z.object({
  isFeatured: z.boolean().optional(),
});
