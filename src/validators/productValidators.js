import { z } from 'zod';
import { isSafeStorageKey } from '../services/storageService.js';

const urlOrEmpty = z
  .union([z.url('Must be a valid URL'), z.literal('')])
  .refine((v) => v === '' || v.length <= 2048, { message: 'URL must be at most 2048 characters' });

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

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
    category: z.string().trim().toLowerCase().min(2, 'Category is required').max(80),
    tags: tagsSchema.default([]),
    price: z.number().finite().min(0, 'Price cannot be negative').max(100000),
    salePrice: z.number().finite().min(0, 'Sale price cannot be negative').max(100000).nullable().optional(),
    thumbnailUrl: urlOrEmpty.default(''),
    galleryUrls: z.array(z.url('Gallery items must be valid URLs').max(2048)).max(12).default([]),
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
  });

export const updateProductSchema = z
  .object({
    title: z.string().trim().min(3, 'Title must be at least 3 characters').max(140).optional(),
    description: z.string().trim().min(20, 'Description must be at least 20 characters').max(10000).optional(),
    category: z.string().trim().toLowerCase().min(2).max(80).optional(),
    tags: tagsSchema.optional(),
    price: z.number().finite().min(0, 'Price cannot be negative').max(100000).optional(),
    salePrice: z.number().finite().min(0, 'Sale price cannot be negative').max(100000).nullable().optional(),
    thumbnailUrl: urlOrEmpty.optional(),
    galleryUrls: z.array(z.url('Gallery items must be valid URLs').max(2048)).max(12).optional(),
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

export const listProductsQuerySchema = z
  .object({
    q: z.string().trim().max(120).optional(),
    category: z.string().trim().toLowerCase().max(80).optional(),
    tag: z.string().trim().toLowerCase().max(40).optional(),
    min: z.coerce.number().finite().min(0).optional(),
    max: z.coerce.number().finite().min(0).optional(),
    minRating: z.coerce.number().finite().min(0).max(5).optional(),
    featured: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    sort: z.enum(['newest', 'price-asc', 'price-desc', 'popular', 'rating']).optional(),
    ...paginationFields,
  })
  .refine((v) => v.min === undefined || v.max === undefined || v.min <= v.max, {
    message: 'min price cannot exceed max price',
    path: ['min'],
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
  sort: z.enum(['newest', 'price-asc', 'price-desc', 'popular', 'rating']).optional(),
  ...paginationFields,
});

export const approveProductSchema = z.object({
  note: z.string().trim().max(1000).default(''),
});

export const rejectProductSchema = z.object({
  reason: z.string().trim().min(3, 'Rejection reason must be at least 3 characters').max(1000),
});

export const archiveProductSchema = z.object({
  reason: z.string().trim().max(1000).default(''),
});

export const featureProductSchema = z.object({
  isFeatured: z.boolean().optional(),
});
