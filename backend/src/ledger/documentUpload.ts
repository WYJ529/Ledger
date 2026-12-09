import { isSupportedCurrencyCode } from '../currencies';
import { LedgerServiceError, type DocumentFile } from './providers';
import { decodeDocument, documentFormats } from './documentEncoding';

export function readDocument(body: unknown): { file: DocumentFile; currency: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LedgerServiceError(400, 'A document is required.');
  const { fileName, mimeType, dataBase64, defaultCurrency } = body as Record<string, unknown>;
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 180 || [...fileName].some(char => char.charCodeAt(0) < 32 || '/\\'.includes(char))) {
    throw new LedgerServiceError(400, 'Choose a document with a valid file name (up to 180 characters).');
  }
  if (!isSupportedCurrencyCode(defaultCurrency)) throw new LedgerServiceError(400, 'Choose a supported default currency.');
  const type = typeof mimeType === 'string' ? mimeType : '';
  const format = documentFormats.get(type);
  if (!format) throw new LedgerServiceError(415, 'Choose a CSV, PDF, JPEG, PNG or WebP file.');
  const bytes = decodeDocument(dataBase64, format.maximum);
  if (!format.matches(bytes)) throw new LedgerServiceError(415, 'The file content does not match its type. Choose a UTF-8 CSV, PDF or original image.');
  return { file: { fileName: fileName.trim(), mimeType: type, bytes }, currency: defaultCurrency };
}
