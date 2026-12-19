import { z } from 'zod';

/**
 * Auth payload validation (ZodError → central 400 envelope via errorHandler).
 * Schemas use zod's default strip mode: unknown keys (e.g. a client-injected
 * `role`) are dropped before the payload ever reaches Better Auth — together
 * with `input: false` on the role field this is the role-escalation guard.
 */

export const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
  email: z.email('Invalid email address').max(254).transform((value) => value.toLowerCase()),
  password: z
    .string()
    .min(6, 'Password must be at least 6 characters')
    .max(128)
    .regex(/[A-Z]/, 'Password needs at least one uppercase letter')
    .regex(/[a-z]/, 'Password needs at least one lowercase letter'),
  roleChoice: z.enum(['buyer', 'seller']).default('buyer'),
});

export const loginSchema = z.object({
  email: z.email('Invalid email address').max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1, 'Password is required').max(128),
});

/** Profile whitelist — only presentation fields; role/status/email are not updatable here. */
export const profileUpdateSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80).optional(),
  image: z
    // http(s) only: the image is rendered by the client, so javascript:/data: URLs are refused.
    .union([z.url({ protocol: /^https?$/, message: 'Image must be a valid http(s) URL' }), z.literal('')])
    .refine((value) => value === '' || value.length <= 2048, {
      message: 'Image URL must be at most 2048 characters',
    })
    .nullable()
    .optional(),
  phone: z
    .string()
    .trim()
    .max(30, 'Phone must be 30 characters or fewer')
    .regex(/^[0-9+()\-\s]*$/, 'Phone may only contain digits, spaces, "+", "-" and brackets')
    .optional(),
  bio: z.string().trim().max(500, 'Bio must be 500 characters or fewer').optional(),
});

/** Admin-controlled account changes (PATCH /v1/admin/users/:id). */
export const adminUserUpdateSchema = z
  .object({
    role: z.enum(['buyer', 'seller', 'admin']).optional(),
    status: z.enum(['active', 'suspended']).optional(),
    // Alias used by the admin UI: blocked=true → suspended, false → active.
    blocked: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()
  .transform(({ blocked, ...rest }) => (blocked === undefined || rest.status !== undefined ? rest : { ...rest, status: blocked ? 'suspended' : 'active' }))
  .refine((value) => value.role !== undefined || value.status !== undefined, {
    message: 'Provide at least one of: role, status (or blocked)',
  });

/** GET /v1/admin/users — search, filter role/status, paginate. */
export const adminUsersQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  search: z.string().trim().max(100).optional(),
  role: z.enum(['buyer', 'seller', 'admin']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
