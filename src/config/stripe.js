import Stripe from 'stripe';
import { env } from './env.js';
import { ApiError } from '../utils/ApiError.js';

let stripeInstance = null;
let lastKey = null;

/**
 * Lazily return the configured Stripe SDK client (BACKEND_ARCHITECTURE.md §4).
 * Can be overridden in tests via `setStripeClient(mockClient)`.
 */
export function getStripeClient() {
  if (stripeInstance && (lastKey === null || lastKey === env.STRIPE_SECRET_KEY)) {
    return stripeInstance;
  }
  if (!env.STRIPE_SECRET_KEY) {
    throw new ApiError(503, 'Stripe is not configured (STRIPE_SECRET_KEY missing)');
  }
  lastKey = env.STRIPE_SECRET_KEY;
  stripeInstance = new Stripe(env.STRIPE_SECRET_KEY);
  return stripeInstance;
}

/** Override the Stripe client (for tests) or pass null to reset. */
export function setStripeClient(client) {
  stripeInstance = client;
  lastKey = null;
}

export function getStripeWebhookSecret() {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    throw new ApiError(503, 'Stripe webhook secret is not configured');
  }
  return env.STRIPE_WEBHOOK_SECRET;
}
