import { z } from 'zod';
import { resolveAuth } from '../auth/guards.js';
import * as downloadService from '../services/downloadService.js';
import { sanitizeFileName } from '../services/storageService.js';
import { ok } from '../utils/response.js';

const mintQuerySchema = z.object({
  fileIndex: z.coerce.number().int().min(0).max(50).default(0),
});

/** GET /v1/downloads — buyer's purchased download library. */
export async function listMine(req, res) {
  const items = await downloadService.listBuyerEntitlements(req.auth.userId);
  return ok(res, items);
}

/** POST /v1/downloads/:orderId/:itemId — mint short-lived signed download URL. */
export async function mintToken(req, res) {
  const { fileIndex } = mintQuerySchema.parse({
    fileIndex: req.body?.fileIndex ?? req.query?.fileIndex ?? 0,
  });
  const result = await downloadService.mintDownloadToken({
    orderId: req.params.orderId,
    itemId: req.params.itemId,
    userId: req.auth.userId,
    fileIndex,
    requestOrigin: `${req.protocol}://${req.get('host')}`,
  });
  res.setHeader('Cache-Control', 'no-store');
  return ok(res, result);
}

/** GET /download/:token — verify signed token and stream or redirect to asset. */
export async function deliver(req, res) {
  let callerUserId = null;
  try {
    const auth = await resolveAuth(req);
    callerUserId = auth?.userId ?? null;
  } catch {
    // Public signed-URL access does not require a session/JWT; only reject
    // when an authenticated caller is explicitly resolved as someone else.
  }

  const delivery = await downloadService.verifyAndConsumeDownloadToken(req.params.token, {
    callerUserId,
  });

  // The token is in the URL: never cache it or leak it via Referer.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (delivery.mode === 'redirect') {
    // Short-lived (120s) presigned R2/S3 URL, never a permanent object URL.
    return res.redirect(302, delivery.url);
  }

  const safeName = sanitizeFileName(delivery.file.fileName);
  res.setHeader('Content-Type', delivery.file.mimeType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  if (typeof delivery.sizeBytes === 'number') {
    res.setHeader('Content-Length', String(delivery.sizeBytes));
  }
  return delivery.stream.pipe(res);
}
