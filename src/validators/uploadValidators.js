import { z } from 'zod';

/**
 * Shape checks only — type/MIME/size policy (incl. STORAGE_MAX_UPLOAD_MB) is
 * enforced by services/filePolicy.js so every upload path shares one rule set.
 */
export const presignUploadSchema = z.object({
  // file = private purchasable asset (default); thumbnail / preview = public product image
  purpose: z.enum(['file', 'thumbnail', 'preview']).default('file'),
  fileName: z.string().trim().min(1, 'File name is required').max(255),
  mimeType: z.string().trim().min(1).max(120).default('application/octet-stream'),
  sizeBytes: z.number().int().min(1, 'File size must be positive'),
});

export const confirmUploadSchema = z.object({
  storageKey: z.string().trim().min(1, 'storageKey is required').max(500),
});
