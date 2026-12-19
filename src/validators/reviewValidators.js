import { z } from 'zod';

const paginationFields = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  offset: z.coerce.number().int().min(0).optional(),
};

export const createReviewSchema = z.object({
  orderId: z.string().trim().min(1).optional(),
  rating: z.coerce.number().int().min(1, 'Rating must be between 1 and 5').max(5, 'Rating must be between 1 and 5'),
  title: z.string().trim().max(120).default(''),
  comment: z.string().trim().min(10, 'Review comment must be at least 10 characters').max(2000),
});

export const updateReviewSchema = z
  .object({
    rating: z.coerce.number().int().min(1).max(5).optional(),
    title: z.string().trim().max(120).optional(),
    comment: z.string().trim().min(10, 'Review comment must be at least 10 characters').max(2000).optional(),
  })
  .refine((v) => v.rating !== undefined || v.title !== undefined || v.comment !== undefined, {
    message: 'Provide at least one updatable field (rating, title, comment)',
  });

export const replyReviewSchema = z.object({
  text: z.string().trim().min(3, 'Reply must be at least 3 characters').max(1500),
});

export const moderateReviewSchema = z.object({
  status: z.enum(['hidden', 'published']).default('hidden'),
  // Shown to admins in the review history; required for hiding and republishing alike.
  reason: z.string().trim().min(10, 'Moderation reason must be at least 10 characters').max(500),
});

export const deleteReviewSchema = z.object({
  reason: z.string().trim().max(500).default(''),
});

export const listProductReviewsQuerySchema = z.object({
  sort: z.enum(['newest', 'highest', 'lowest']).default('newest'),
  ...paginationFields,
});

export const listMyReviewsQuerySchema = z.object({
  ...paginationFields,
});

export const adminReviewsQuerySchema = z.object({
  status: z.enum(['published', 'hidden']).optional(),
  productId: z.string().trim().max(64).optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  q: z.string().trim().max(100).optional(),
  ...paginationFields,
});

export const sellerReviewsQuerySchema = z.object({
  productId: z.string().trim().max(64).optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  sort: z.enum(['newest', 'highest', 'lowest']).default('newest'),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

// http(s) only: profile URLs are rendered as links/images by the client.
const httpUrlOrEmpty = z.union([z.url({ protocol: /^https?$/, message: 'Must be a valid http(s) URL' }).max(2048), z.literal('')]);

export const sellerProfileUpdateSchema = z
  .object({
    shopName: z.string().trim().min(3, 'Shop name must be at least 3 characters').max(80).optional(),
    bio: z.string().trim().min(20, 'Bio must be at least 20 characters').max(2000).optional(),
    logoUrl: httpUrlOrEmpty.optional(),
    bannerUrl: httpUrlOrEmpty.optional(),
    website: httpUrlOrEmpty.optional(),
    links: z.array(z.url({ protocol: /^https?$/, message: 'Links must be valid http(s) URLs' }).max(2048)).max(10).optional(),
    payoutEmail: z.union([z.email('Payout email must be a valid email'), z.literal('')]).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update' });
