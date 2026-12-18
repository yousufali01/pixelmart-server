import * as paymentService from '../services/paymentService.js';
import { createCheckoutSchema, refundPaymentSchema } from '../validators/paymentValidators.js';
import { ok } from '../utils/response.js';

/** POST /v1/payments/checkout — create Stripe Checkout Session for a pending order. */
export async function checkout(req, res) {
  const body = createCheckoutSchema.parse(req.body);
  const result = await paymentService.createCheckoutSession({
    orderId: body.orderId,
    buyerId: req.auth.userId,
  });
  return ok(res, result);
}

/** POST /v1/payments/webhook — Stripe-signed raw body webhook handler. */
export async function webhook(req, res) {
  const signature = req.headers['stripe-signature'];
  const result = await paymentService.handleStripeWebhook({
    rawBody: req.body,
    signature,
  });
  return ok(res, result);
}

/** GET /v1/payments/session/:sessionId — buyer checks a Checkout Session after returning from Stripe. */
export async function getSessionStatus(req, res) {
  const result = await paymentService.getCheckoutSessionStatus({
    sessionId: req.params.sessionId,
    userId: req.auth.userId,
    isAdmin: req.auth.role === 'admin',
  });
  res.setHeader('Cache-Control', 'no-store');
  return ok(res, result);
}

/** GET /v1/payments/:id — payment record (owner or admin). */
export async function getById(req, res) {
  const payment = await paymentService.getPaymentById(req.params.id, { asAdmin: req.auth.role === 'admin' });
  return ok(res, payment);
}

/** POST /v1/admin/payments/:id/refund — admin full or partial refund. */
export async function refund(req, res) {
  const body = refundPaymentSchema.parse(req.body ?? {});
  const payment = await paymentService.refundPayment({
    id: req.params.id,
    amount: body.amount,
    reason: body.reason,
  });
  return ok(res, payment);
}
