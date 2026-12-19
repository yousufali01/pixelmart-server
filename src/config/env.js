import 'dotenv/config';
import { z } from 'zod';

/**
 * Fail-fast environment validation (BACKEND_ARCHITECTURE.md §9).
 * A malformed/missing env crashes the process with one aggregated, readable
 * message instead of an opaque stack trace deep inside the app.
 */

/** Keys with no default — reported explicitly as "missing" before schema parsing. */
const REQUIRED_KEYS = [
  'MONGO_URI',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'JWT_ACCESS_SECRET',
  'JWT_ACCESS_TTL',
  'JWT_DOWNLOAD_SECRET',
  'CLIENT_ORIGIN',
];

const TTL_PATTERN = { pattern: /^\d+[smhd]$/, message: "must look like '30m', '12h' or '7d'" };

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  MONGO_URI: z
    .string()
    .min(1, { message: 'is required' })
    .refine((v) => /^mongodb(\+srv)?:\/\//.test(v), {
      message: 'must start with mongodb:// or mongodb+srv://',
    }),
  // Database name override — wins over the URI path; defaults to 'pixelmart'
  MONGODB_DB_NAME: z.string().min(1).optional(),

  // Auth (Better Auth identity + JWT authorization — BACKEND_ARCHITECTURE.md §3)
  BETTER_AUTH_SECRET: z.string().min(16, { message: 'must be at least 16 characters' }),
  BETTER_AUTH_URL: z.url({ message: 'must be a valid URL' }),
  JWT_ACCESS_SECRET: z.string().min(16, { message: 'must be at least 16 characters' }),
  JWT_ACCESS_TTL: z.string().regex(TTL_PATTERN.pattern, { message: TTL_PATTERN.message }),
  JWT_DOWNLOAD_SECRET: z.string().min(16, { message: 'must be at least 16 characters' }),
  // Public origin of this API (e.g. https://api.example.com). Download links are
  // absolute URLs on this origin; when empty, the request's own origin is used.
  API_PUBLIC_URL: z.union([z.url({ protocol: /^https?$/ }), z.literal('')]).default(''),
  JWT_DOWNLOAD_TTL: z.string().regex(TTL_PATTERN.pattern, { message: TTL_PATTERN.message }).default('10m'),

  // CORS allowlist — comma-separated, e.g. "http://localhost:5173,https://app.pixelmart.dev"
  CLIENT_ORIGIN: z.string().min(1, { message: 'is required (comma-separated origin allowlist)' }),
  CORS_ORIGINS: z.array(z.string()).optional(), // derived below, never read from process.env

  // Rate limiting (/api router — BACKEND_ARCHITECTURE.md §8)
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  // Stricter bucket for POST /v1/auth/register|login (API_SPECIFICATION.md: auth 5/min)
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(5),
  // Stricter bucket for POST /v1/payments/checkout (API_SPECIFICATION.md: checkout 10/min)
  CHECKOUT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  // Rate limit for AI recommendations (per minute per IP)
  AI_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),

  // Private storage (Cloudflare R2 / S3-compatible or local private disk fallback)
  STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
  S3_ENDPOINT: z.string().default(''),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().default(''),
  S3_ACCESS_KEY_ID: z.string().default(''),
  S3_SECRET_ACCESS_KEY: z.string().default(''),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  LOCAL_UPLOAD_DIR: z.string().min(1).default('uploads'),
  // Largest file a seller may upload directly to R2/S3 via a presigned URL (MB).
  STORAGE_MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(5120).default(200),
  // Lifetime of presigned upload URLs (seconds).
  STORAGE_PRESIGN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
  // Largest thumbnail / preview image a seller may upload (MB).
  STORAGE_MAX_IMAGE_MB: z.coerce.number().int().min(1).max(50).default(10),
  // Public media bucket for product thumbnails / preview images (same S3_* credentials).
  // Both must be set to enable image uploads; digital files always stay in S3_BUCKET (private).
  S3_MEDIA_BUCKET: z.string().default(''),
  S3_MEDIA_PUBLIC_URL: z.string().default(''),

  // Stripe — optional until Phase 4; config/stripe.js asserts them at payment init
  STRIPE_SECRET_KEY: z.string().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().default(''),
  STRIPE_SUCCESS_URL: z.string().default(''),
  STRIPE_CANCEL_URL: z.string().default(''),

  // AI recommendations — keyword strategy is the keyless default (§7).
  // gemini = Google Gemini API (generateContent); llm = any OpenAI-compatible /chat/completions;
  // embedding = OpenAI-compatible /embeddings. Keys are read here only and never sent to clients.
  AI_PROVIDER: z.enum(['keyword', 'gemini', 'llm', 'embedding']).default('keyword'),
  AI_API_KEY: z.string().default(''),
  GEMINI_API_KEY: z.string().default(''), // alias accepted when AI_PROVIDER=gemini
  AI_API_BASE_URL: z.string().default(''), // default per provider (see recommendService)
  AI_MODEL: z.string().default(''), // default per provider: gemini-2.5-flash / gpt-4o-mini
  AI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
  AI_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(8000),
  AI_CACHE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(300_000),

  // Google OAuth (Better Auth socialProviders.google)
  GOOGLE_CLIENT_ID: z.string().default(''),
  GOOGLE_CLIENT_SECRET: z.string().default(''),

  // Initial Admin account setup (used by seed/bootstrap — never exposed to clients)
  ADMIN_EMAIL: z.string().default(''),
  ADMIN_PASSWORD: z.string().default(''),
  ADMIN_NAME: z.string().default('PixelMart Admin'),
});

/**
 * Parse + validate an environment source. Pure function (no side effects) —
 * used by the module-level boot check below and by unit tests.
 * @param {Record<string, string|undefined>} source
 * @returns {object} validated env with derived CORS_ORIGINS
 */
export function loadEnv(source = process.env) {
  const missing = REQUIRED_KEYS.filter((key) => source[key] === undefined || String(source[key]).trim() === '');
  if (missing.length > 0) {
    const error = new Error(
      `Invalid environment configuration:\n${missing
        .map((key) => `  ✖ ${key}: missing — copy .env.example to .env and fill it in`)
        .join('\n')}`,
    );
    error.name = 'EnvError';
    throw error;
  }

  const result = envSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      return `  ✖ ${key}: ${issue.message}`;
    });
    const error = new Error(`Invalid environment configuration:\n${lines.join('\n')}\n  See .env.example for reference.`);
    error.name = 'EnvError';
    error.issues = result.error.issues;
    throw error;
  }

  const data = result.data;
  data.CORS_ORIGINS = data.CLIENT_ORIGIN.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return data;
}

// Boot-time guard: crash immediately with a clear message on bad config.
let bootEnv;
try {
  bootEnv = loadEnv();
} catch (error) {
  console.error(`\nPixelMart cannot start — environment configuration invalid.\n${error.message}\n`);
  if (process.env.VERCEL) {
    throw error;
  }
  process.exit(1);
}

/** Validated environment (validated once at module load). */
export const env = bootEnv;
