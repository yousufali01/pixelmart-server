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
  ...paginationFields,
});
