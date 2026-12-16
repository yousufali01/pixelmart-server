import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { requireAuth, requireRole } from '../../auth/guards.js';
import { parseAssetUploads } from '../../middlewares/upload.js';
import { presignUploadSchema } from '../../validators/uploadValidators.js';
import * as storageService from '../../services/storageService.js';
import { created, ok } from '../../utils/response.js';
import { ApiError } from '../../utils/ApiError.js';

/**
 * /api/v1/seller/uploads — private R2/S3-compatible digital asset uploads.
 * Returns private `storageKey` references for attaching to seller products.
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
    const body = presignUploadSchema.parse(req.body);
    const result = await storageService.createPresignedUpload({
      sellerId: req.auth.userId,
      ...body,
    });
    return ok(res, result);
  }),
);

export default router;
