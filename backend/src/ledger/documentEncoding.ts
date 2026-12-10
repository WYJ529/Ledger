import { isUtf8 } from 'node:buffer';
import { LedgerServiceError } from './providers';

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

interface DocumentFormat { maximum: number; matches: (bytes: Buffer) => boolean }

const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const documentFormats = new Map<string, DocumentFormat>([
  ['image/jpeg', { maximum: MAX_IMAGE_BYTES, matches: bytes => bytes.subarray(0, jpeg.length).equals(jpeg) }],
  ['image/png', { maximum: MAX_IMAGE_BYTES, matches: bytes => bytes.subarray(0, png.length).equals(png) }],
  ['image/webp', { maximum: MAX_IMAGE_BYTES, matches: bytes => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' }],
  ['application/pdf', { maximum: MAX_DOCUMENT_BYTES, matches: bytes => bytes.toString('latin1', 0, 5) === '%PDF-' }],
  ['text/csv', { maximum: MAX_DOCUMENT_BYTES, matches: bytes => isUtf8(bytes) && !bytes.includes(0) && bytes.toString('utf8').trim().length > 0 }],
]);

export function decodeDocument(dataBase64: unknown, maximum: number): Buffer {
  if (typeof dataBase64 === 'string' && dataBase64.length > Math.ceil(maximum / 3) * 4) {
    throw new LedgerServiceError(413, 'PDFs and CSVs support up to 20 MB; images up to 5 MiB.');
  }
  if (typeof dataBase64 !== 'string' || dataBase64.length === 0 ||
      dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) {
    throw new LedgerServiceError(400, 'The document is invalid or too large. PDFs and CSVs support up to 20 MB; images up to 5 MiB.');
  }
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length > maximum || bytes.toString('base64') !== dataBase64) throw new LedgerServiceError(413, 'PDFs and CSVs support up to 20 MB; images up to 5 MiB.');
  return bytes;
}
