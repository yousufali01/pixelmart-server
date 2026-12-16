import { z } from 'zod';

const orderItemInputSchema = z
  .object({
    productId: z.string().trim().min(1, 'productId is required'),
    qty: z.number().int().min(1).max(10).optional(),
    quantity: z.number().int().min(1).max(10).optional(),
  })
  .transform(({ productId, qty, quantity }) => ({
    productId,
    quantity: quantity ?? qty ?? 1,
  }));

export const createOrderSchema = z.object({
  items: z.array(orderItemInputSchema).min(1, 'At least one item is required').max(20),
  billingDetails: z
    .object({
      name: z.string().trim().max(120).default(''),
      email: z.email('Invalid billing email').max(254).optional(),
      country: z.string().trim().max(80).default(''),
    })
    .optional(),
});

export const listOrdersQuerySchema = z.object({
  status: z.enum(['pending', 'paid', 'failed', 'cancelled', 'refunded', 'partially_refunded']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const fulfillOrderItemSchema = z.object({
  status: z.literal('fulfilled').default('fulfilled'),
});
