import { z } from 'zod';

export const adminDashboardQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(36).default(12),
});

export const sellerDashboardQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  months: z.coerce.number().int().min(1).max(36).default(12),
});

export const adminStatsQuerySchema = z
  .object({
    days: z.coerce.number().int().min(1).max(365).default(30),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
  })
  .refine((v) => !v.from || !v.to || new Date(v.from) <= new Date(v.to), {
    message: '"from" date must be earlier than or equal to "to" date',
    path: ['from'],
  });
