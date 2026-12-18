import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole } from '../../auth/guards.js';
import { parseAssetUploads } from '../../middlewares/upload.js';
import { presignUploadSchema, confirmUploadSchema } from '../../validators/uploadValidators.js';
import * as storageService from '../../services/storageService.js';
import { created, ok } from '../../utils/response.js';
import { ApiError } from '../../utils/ApiError.js';
import { isMediaStorageKey } from '../../services/filePolicy.js';

/**
 * /api/v1/seller/uploads — private R2/S3-compatible digital asset uploads.
 * Returns private `storageKey` references (owner-only) for attaching to products.
 *
 * Production flow (bypasses Vercel's ~4.5 MB request body limit):
 *   1. POST /presign  { purpose, fileName, mimeType, sizeBytes } → { uploadUrl, headers, storageKey[, publicUrl] }
 *      purpose: file (private digital asset, default) | thumbnail | preview (public image)
 *   2. PUT the file to uploadUrl with the returned headers
 *   3. POST /confirm  { storageKey } → verified metadata (+ `url` for images)
 *   4. Product payload: digital files in `files[]`; image `url` as thumbnailUrl /
 *      galleryUrls[] (preview images) on POST/PATCH /seller/products
 * Multipart POST / remains for local development and small files.
 */
const router = Router();

router.use(requireAuth, requireRole('seller', 'admin'));

router.post(
  '/',
  parseAssetUploads,
  asyncHandler(async (req, res) => {
    const files = req.uploadedFiles || [];
    if (files.length === 0) {
      throw ApiError.badRequest('At least one file is required under field "files" or "file"');
    }
    const uploaded = await Promise.all(
      files.map((file) =>
        storageService.uploadPrivateFile({
          buffer: file.buffer,
          fileName: file.originalname,
          mimeType: file.mimetype,
          sellerId: req.auth.userId,
        }),
      ),
    );
    return created(res, { files: uploaded });
  }),
);

router.post(
  '/presign',
  asyncHandler(async (req, res) => {
    const { purpose, ...body } = presignUploadSchema.parse(req.body);
    const result =
      purpose === 'file'
        ? await storageService.createPresignedUpload({ sellerId: req.auth.userId, ...body })
        : await storageService.createPresignedImageUpload({ sellerId: req.auth.userId, purpose, ...body });
    return ok(res, purpose === 'file' ? { purpose, ...result } : result);
  }),
);

router.post(
  '/confirm',
  asyncHandler(async (req, res) => {
    const body = confirmUploadSchema.parse(req.body);
    const input = { storageKey: body.storageKey, sellerId: req.auth.userId };
    const result = isMediaStorageKey(body.storageKey)
      ? await storageService.confirmSellerImageUpload(input)
      : await storageService.confirmSellerUpload(input);
    return ok(res, result);
  }),
);

export default router;
