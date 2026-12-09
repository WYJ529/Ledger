import { recognitionRequest } from './recognitionRequest';
import { LedgerServiceError, RECOGNITION_TIMEOUT_MS, RECOGNITION_TIMED_OUT, type Fetch, type DocumentFile, type Extraction, type DocumentExtractor } from './providers';
import { object, readJson, isTimeout } from './providerUtils';
import { recognitionResult } from './recognitionResult';

function configuredOpenAiKey(): string | undefined {
  const key = process.env.OPENAI_API_KEY?.trim();
  // Recognize setup placeholders without depending on a particular live-key format.
  if (!key || /^(?:your(?:[_ -]|$)|(?:sk-)?(?:your[_ -]|replace[_ -]?me|change[_ -]?me)|<.*>$)/i.test(key)) return undefined;
  return key;
}

export function isDocumentRecognitionConfigured(): boolean {
  return configuredOpenAiKey() !== undefined;
}

export class OpenAiDocumentExtractor implements DocumentExtractor {
  constructor(private readonly http: Fetch = fetch, private readonly timeoutMs = RECOGNITION_TIMEOUT_MS) {}

  async extract(file: DocumentFile, defaultCurrency: string): Promise<Extraction> {
    const key = configuredOpenAiKey();
    if (!key) {
      throw new LedgerServiceError(503, 'Document recognition is not configured on the server. You can still enter transactions manually.');
    }
    try {
      const response = await this.http('https://api.openai.com/v1/responses', {
        method: 'POST', signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(recognitionRequest(file, defaultCurrency)),
      });
      if (response.status === 429) throw new LedgerServiceError(503, 'Document recognition is busy or its API quota is exhausted. Keep the document and retry later.');
      if (!response.ok) throw new LedgerServiceError(502, 'Document recognition failed. Check the server API configuration or try another document.');
      return recognitionResult(object(await readJson(response)));
    } catch (error) {
      if (error instanceof LedgerServiceError) throw error;
      // A slow model response is not a connection failure; tell the user which one happened.
      if (isTimeout(error)) throw new LedgerServiceError(504, RECOGNITION_TIMED_OUT);
      throw new LedgerServiceError(503, 'Cannot reach document recognition. Your local ledger has not changed; please retry.');
    }
  }
}
