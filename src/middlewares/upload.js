import path from 'node:path';
import multer from 'multer';
import { ApiError } from '../utils/ApiError.js';

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB per asset
const MAX_FILES_PER_REQUEST = 5;

const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.sh',
  '.ps1',
  '.vbs',
  '.scr',
  '.dll',
  '.pif',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: MAX_FILES_PER_REQUEST,
  },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) {
      return cb(ApiError.badRequest(`Executable file type "${ext}" is not allowed`));
    }
    return cb(null, true);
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
