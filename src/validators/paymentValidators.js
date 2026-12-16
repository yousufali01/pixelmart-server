import { z } from 'zod';

export const createCheckoutSchema = z.object({
  orderId: z.string().trim().min(1, 'orderId is required'),
});

export const refundPaymentSchema = z.object({
  amount: z.number().finite().positive('Refund amount must be positive').optional(),
  reason: z.string().trim().min(3, 'Refund reason must be at least 3 characters').max(500).default('Admin refund'),
});
