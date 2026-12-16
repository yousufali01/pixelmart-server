import { z } from 'zod';

export const aiRecommendQuerySchema = z.object({
  query: z.string().trim().min(2, 'Search query must be at least 2 characters').max(300),
  limit: z.coerce.number().int().min(1).max(20).default(8),
});

export const relatedOrForYouQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(20).default(8),
});
