import { z } from 'zod';

/** POST /v1/seller-applications — the /become-seller form (accepts shopName or client's storeName). */
export const createApplicationSchema = z
  .object({
    shopName: z.string().trim().min(3, 'Store name must be at least 3 characters').max(80).optional(),
    storeName: z.string().trim().min(3, 'Store name must be at least 3 characters').max(80).optional(),
    bio: z.string().trim().min(20, 'Tell us about your store (min 20 characters)').max(2000),
    category: z.string().trim().min(2).max(80),
    portfolioUrls: z
      .array(z.url('Portfolio links must be valid URLs'))
      .max(10)
      .default([]),
  })
  .refine((data) => Boolean(data.shopName || data.storeName), {
    message: 'Store name is required',
    path: ['shopName'],
  })
  .transform(({ storeName, shopName, ...rest }) => ({
    ...rest,
    shopName: shopName ?? storeName,
  }));

/** POST /v1/seller-applications/:id/reject — admins must explain the rejection. */
export const rejectApplicationSchema = z.object({
  note: z
    .string()
    .trim()
    .min(15, 'Rejection reason must be at least 15 characters')
    .max(1000)
    .refine((v) => v.split(/\s+/).filter((w) => /[a-z]{2,}/i.test(w)).length >= 3, {
      message: 'Rejection reason must contain at least 3 words',
    }),
});

/** POST /v1/seller-applications/:id/approve — note is optional context. */
export const approveApplicationSchema = z.object({
  note: z.string().trim().max(1000).default(''),
});

/** GET /v1/seller-applications — admin queue filters. */
export const listApplicationsQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'withdrawn']).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
