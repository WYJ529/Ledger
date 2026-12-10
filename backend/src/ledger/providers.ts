import type { TransactionInput } from './domain';

export class LedgerServiceError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export interface ExchangeQuote { rate: string; date: string; source: string }
export interface ImportCandidate { rowId: string; input: TransactionInput; warnings: string[] }
export interface ReceiptItem { name: string; quantity: string; unitPrice: string }
export interface ReceiptDetail { subtotal: string; tax: string; tip: string; items: ReceiptItem[] }
export interface Extraction { candidates: ImportCandidate[]; warnings: string[]; receipt?: ReceiptDetail }
export interface DocumentFile { fileName: string; mimeType: string; bytes: Buffer }
export interface FxProvider { quote(from: string, to: string, date: string): Promise<ExchangeQuote> }
export interface DocumentExtractor { extract(file: DocumentFile, defaultCurrency: string): Promise<Extraction> }
export type Fetch = typeof fetch;

/** Multi-page statements can take well over a minute; the app waits longer than this. */
export const RECOGNITION_TIMEOUT_MS = 150_000;
export const RECOGNITION_TIMED_OUT = 'Document recognition took too long and was stopped. Nothing has been saved; retry, or split the document into fewer pages.';

export { FrankfurterFxProvider } from './frankfurterFxProvider';
export { OpenAiDocumentExtractor, isDocumentRecognitionConfigured } from './openAiDocumentExtractor';
