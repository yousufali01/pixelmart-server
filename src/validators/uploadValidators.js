import { z } from 'zod';

export const presignUploadSchema = z.object({
  fileName: z.string().trim().min(1, 'File name is required').max(255),
  mimeType: z.string().trim().min(1).max(120).default('application/octet-stream'),
  sizeBytes: z.number().int().min(1, 'File size must be positive').max(50 * 1024 * 1024),
});
