import multer from 'multer';
import { HttpError } from '../lib/httpError.js';

export const MAX_PDF_BYTES = 5 * 1024 * 1024; // 5 MB

// Multipart upload: one file field "pdf" plus one text field "data" (the PO as
// JSON). Memory storage only: the file never touches the server's disk.
const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 5, fieldSize: 512 * 1024, parts: 10 },
}).single('pdf');

// Wraps multer so every upload problem becomes a friendly 4xx.
export function uploadPdf(req, res, next) {
  parser(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return next(new HttpError(413, 'The PDF must be 5 MB or smaller.', { field: 'pdf' }));
    if (err.code === 'LIMIT_UNEXPECTED_FILE') return next(new HttpError(400, 'Attach one PDF, in the "pdf" field.', { field: 'pdf' }));
    if (err instanceof multer.MulterError) return next(new HttpError(400, 'The upload is too large or has too many parts.'));
    return next(new HttpError(400, 'The upload could not be read. Please try again.'));
  });
}
