import multer from 'multer';
import { MAX_PDF_BYTES } from '../domain/contracts/service.js';

/** PDFs are buffered in memory (≤ 10 MB), checked, then sent to object storage. */
export const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 10 },
});
