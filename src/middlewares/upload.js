import multer from 'multer';
import { ApiError } from '../utils/ApiError.js';
import { MAX_MULTIPART_FILE_BYTES, validateAssetFile } from '../services/filePolicy.js';

const MAX_FILE_SIZE_BYTES = MAX_MULTIPART_FILE_BYTES; // memory-buffered; Vercel caps bodies at ~4.5 MB anyway
const MAX_FILES_PER_REQUEST = 5;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: MAX_FILES_PER_REQUEST,
  },
  fileFilter(_req, file, cb) {
    // Allowlist (extension + declared MIME); size is re-checked after buffering.
    try {
      validateAssetFile({ fileName: file.originalname, mimeType: file.mimetype });
      return cb(null, true);
    } catch (err) {
      return cb(err);
    }
  },
});

/**
 * Accept multipart uploads under either `files` (up to 5) or `file` (single),
 * normalizing multer limit errors onto ApiError.
 */
export function parseAssetUploads(req, res, next) {
  const handler = upload.fields([
    { name: 'files', maxCount: MAX_FILES_PER_REQUEST },
    { name: 'file', maxCount: 1 },
  ]);
  handler(req, res, (err) => {
    if (!err) {
      const files = [...(req.files?.files || []), ...(req.files?.file || [])];
      req.uploadedFiles = files;
      return next();
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(new ApiError(413, 'Uploaded file exceeds the 50 MB limit'));
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return next(ApiError.badRequest('Upload at most 5 files under field "files" or "file"'));
      }
      return next(ApiError.badRequest(err.message));
    }
    return next(err);
  });
}
