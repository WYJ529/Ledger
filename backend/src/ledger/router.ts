import { asyncHandler } from '../asyncHandler';
import { isHistoricalDate } from '../dates';
import { readDocument } from './documentUpload';
import { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES } from './documentEncoding';
import { isSupportedCurrencyCode } from '../currencies';
import { Router, json, type ErrorRequestHandler } from 'express';
import { rateLimit } from '../rateLimit';
import { CURRENCIES, CATEGORIES } from './domain';
import { FrankfurterFxProvider, OpenAiDocumentExtractor, LedgerServiceError, isDocumentRecognitionConfigured,
  type DocumentExtractor, type FxProvider } from './providers';

export { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES } from './documentEncoding';

export function createLedgerRouter(dependencies: { fx?: FxProvider; extractor?: DocumentExtractor } = {}): Router {
  const router = Router();
  const fx = dependencies.fx ?? new FrankfurterFxProvider();
  const extractor = dependencies.extractor ?? new OpenAiDocumentExtractor();
  let activeExtractions = 0;
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.get('/meta', (_req, res) => res.json({ currencies: CURRENCIES, categories: CATEGORIES,
    documentImportAvailable: isDocumentRecognitionConfigured(),
    maxDocumentBytes: MAX_DOCUMENT_BYTES, maxImageBytes: MAX_IMAGE_BYTES }));
  router.get('/exchange', rateLimit(120, 60000), asyncHandler(async (req, res) => {
    const { from, to, date } = req.query;
    if (!isSupportedCurrencyCode(from) || !isSupportedCurrencyCode(to) || !isHistoricalDate(date)) {
      throw new LedgerServiceError(400, 'Choose supported currencies and a valid date from 1999-01-04 through today.');
    }
    res.json(await fx.quote(from, to, date));
  }));
  router.post('/imports/preview', rateLimit(5, 600000), json({ limit: '28mb' }), asyncHandler(async (req, res) => {
    const { file, currency } = readDocument(req.body);
    if (activeExtractions >= 2) throw new LedgerServiceError(503, 'Document recognition is busy. Please retry shortly.');
    activeExtractions++;
    try { res.json(await extractor.extract(file, currency)); }
    finally { activeExtractions--; }
  }));
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    if (error instanceof LedgerServiceError) { res.status(error.status).json({ error: error.message }); return; }
    if (error?.type === 'entity.too.large') { res.status(413).json({ error: 'PDFs and CSVs support up to 20 MB; images up to 5 MiB.' }); return; }
    if (error?.type === 'entity.parse.failed') { res.status(400).json({ error: 'Invalid JSON document request.' }); return; }
    // Never log an upstream response, credential, or document contents.
    res.status(500).json({ error: 'The ledger service could not complete the request. Please retry.' });
  };
  router.use(handleError);
  return router;
}
