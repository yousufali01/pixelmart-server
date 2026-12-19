import { z } from 'zod';

const isoDate = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);
const paging = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
};

export const adminOrdersQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['pending', 'paid', 'failed', 'cancelled', 'refunded', 'partially_refunded', 'fulfilled']).optional(),
  sellerId: z.string().trim().max(64).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...paging,
});

export const adminPaymentsQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['requires_payment', 'succeeded', 'failed', 'expired', 'refunded', 'partially_refunded']).optional(),
  needsReview: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  verification: z.enum(['verified', 'pending', 'failed', 'mismatch']).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...paging,
});
