import express from 'express';
import request from 'supertest';
import { createApp } from '../../src/app';
import { memoryStores } from '../helpers/memoryStores';
import { registerAccount, requiredString } from '../helpers/testUtils';
import { createLedgerRouter } from '../../src/ledger/router';
import { FrankfurterFxProvider, OpenAiDocumentExtractor, LedgerServiceError, RECOGNITION_TIMEOUT_MS, type DocumentExtractor, type FxProvider } from '../../src/ledger/providers';
// Requests go through the real ledger router; no financial records are persisted by these interfaces.
type Fetch = typeof fetch;
const document = { fileName: 'receipt.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.7\nexample').toString('base64'), defaultCurrency: 'CAD' };
const jpeg = { ...document, fileName: 'receipt.jpg', mimeType: 'image/jpeg', dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString('base64') };
const input = { kind: 'expense' as const, amount: '12.34', currency: 'CAD', date: '2025-01-03', merchant: 'Cafe', category: 'Food', notes: '' };
const extraction = { candidates: [{ rowId: 'row-1', input, warnings: [] }], warnings: [] };
const placeholderKeys = ['', '   ', 'your_openai_api_key', 'YOUR_API_KEY', 'sk-your-api-key', '<OPENAI_API_KEY>'];
const originalKey = process.env.OPENAI_API_KEY;
beforeEach(() => { process.env.OPENAI_API_KEY = 'test-key'; });
afterAll(() => { if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey; });

function service(dependencies: { extractor?: DocumentExtractor; fx?: FxProvider } = {}) {
  return express().use('/api/ledger', createLedgerRouter({
    extractor: { extract: jest.fn().mockResolvedValue(extraction) },
    fx: { quote: jest.fn().mockResolvedValue({ rate: '1.4411', date: '2025-01-03', source: 'test' }) },
    ...dependencies,
  }));
}
function fetchReturning(body: unknown) {
  return jest.fn<ReturnType<Fetch>, Parameters<Fetch>>().mockResolvedValue(new Response(JSON.stringify(body)));
}
function envelope(result: unknown) {
  return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] };
}
// Real OpenAI adapter with a mocked HTTP client behind the real router.
function openAi(http: jest.Mock, timeoutMs?: number) {
  return service({ extractor: new OpenAiDocumentExtractor(http as unknown as Fetch, timeoutMs) });
}
const preview = (app: express.Express, body: object = document): request.Test => request(app).post('/api/ledger/imports/preview').send(body);
const sentBody = (http: jest.Mock) => JSON.parse(String(http.mock.calls[0]?.[1]?.body)) as {
  model: string; instructions: string; store: boolean; text: { format: { strict: boolean } };
  input: [{ content: [unknown, { type: string; file_data?: string }] }];
};

describe('Mocked: GET /api/ledger/meta', () => {
  test.each(placeholderKeys)('Reports placeholder key %p as unavailable', async key => {
    process.env.OPENAI_API_KEY = key;
    const response = await request(service()).get('/api/ledger/meta');
    expect(response.status).toBe(200);
    expect(response.body.documentImportAvailable).toBe(false);
  });

  test('Reports configured recognition as available', async () => {
    const response = await request(service()).get('/api/ledger/meta');
    expect(response.body).toMatchObject({ documentImportAvailable: true });
  });
});

describe('Mocked: GET /api/ledger/exchange', () => {

  test('bounds the provider cache across router instances', async () => {
    const http = jest.fn((url: Parameters<Fetch>[0]) => {
      const date = new URL(String(url)).pathname.split('/').at(-1);
      return Promise.resolve(new Response(JSON.stringify({ base: 'USD', date, rates: { CAD: 1.5 } })));
    });
    const fx = new FrankfurterFxProvider(http);
    const first = '2020-01-01';
    for (let day = 0; day < 1000; day++) {
      const date = new Date(Date.parse(first) + day * 86400000).toISOString().slice(0, 10);
      expect((await fx.quote('USD', 'CAD', date)).date).toBe(date);
    }
    const today = new Date().toISOString().slice(0, 10);
    const app = service({ fx });
    for (const date of [today, today, first]) {
      const response = await request(app).get(`/api/ledger/exchange?from=USD&to=CAD&date=${date}`);
      expect(response.status).toBe(200);
      expect(response.body.date).toBe(date);
    }
    expect(http).toHaveBeenCalledTimes(1002);
    await expect(fx.quote('XXX', 'CAD', today)).rejects.toMatchObject({ status: 400 });
  });

  test.each([
    { http: () => jest.fn().mockRejectedValue('offline'), status: 503, error: 'Cannot reach' },
    { http: () => jest.fn().mockResolvedValue(new Response(null, { status: 404 })), status: 503, error: 'unavailable' },
    { http: () => fetchReturning({ base: 'USD', date: '2025-01-03', rates: {} }), status: 502, error: 'invalid or stale' },
  ])('reports a failed rate lookup %#', async ({ http, status, error }) => {
    const response = await request(service({ fx: new FrankfurterFxProvider(http() as Fetch) }))
      .get('/api/ledger/exchange?from=USD&to=CAD&date=2025-01-03');
    expect(response.status).toBe(status);
    expect(response.body.error).toContain(error);
    expect(response.body).not.toHaveProperty('rate');
  });

  test('Keeps the actual Friday quote date and caches it', async () => {
    const http = fetchReturning({ base: 'USD', date: '2025-01-03', rates: { CAD: 1.4411 } });
    const app = service({ fx: new FrankfurterFxProvider(http as unknown as Fetch) });
    const first = await request(app).get('/api/ledger/exchange?from=USD&to=CAD&date=2025-01-05');
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ rate: '1.4411', date: '2025-01-03', source: 'Frankfurter / ECB' });
    await request(app).get('/api/ledger/exchange?from=USD&to=CAD&date=2025-01-05');
    expect(http).toHaveBeenCalledTimes(1);
  });

  test.each([
    { base: 'USD', date: '2025-01-06', rates: { CAD: 1.4 } },
    { base: 'USD', date: '2024-12-20', rates: { CAD: 1.4 } },
    { base: 'USD', date: '2025-01-03', rates: { CAD: 0 } },
    { base: 'EUR', date: '2025-01-03', rates: { CAD: 1.4 } },
  ])('Rejects invalid, stale or wrong-pair upstream data %#', async upstream => {
    const app = service({ fx: new FrankfurterFxProvider(fetchReturning(upstream) as unknown as Fetch) });
    const response = await request(app).get('/api/ledger/exchange?from=USD&to=CAD&date=2025-01-05');
    expect(response.status).toBe(502);
    expect(response.body.error).toContain('invalid or stale');
  });

  test('Validates the query and preserves provider failure', async () => {
    const quote = jest.fn().mockRejectedValue(new LedgerServiceError(503, 'Unavailable'));
    const app = service({ fx: { quote } });
    expect((await request(app).get('/api/ledger/exchange?from=USD&to=CAD&date=2025-02-30')).status).toBe(400);
    expect(quote).not.toHaveBeenCalled();
    expect((await request(app).get('/api/ledger/exchange?from=USD&to=CAD&date=2025-01-03')).status).toBe(503);
  });

  test('Limits exchange requests per client', async () => {
    const app = service();
    for (let index = 0; index < 120; index++) expect((await request(app).get('/api/ledger/exchange')).status).toBe(400);
    expect((await request(app).get('/api/ledger/exchange')).status).toBe(429);
  });
});

describe('Mocked: POST /api/ledger/imports/preview', () => {
  test('returns the preview from the extractor supplied to the application', async () => {
    const extract = jest.fn().mockResolvedValue(extraction);
    const app = createApp({ ...memoryStores(), documentExtractor: { extract } });
    const account = await registerAccount(app, { username: 'preview_user', password: 'synthetic test passphrase' });
    expect(account.status).toBe(201);
    const response = await preview(app).auth(requiredString(account.body.token), { type: 'bearer' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(extraction);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledWith({
      fileName: document.fileName, mimeType: document.mimeType, bytes: Buffer.from(document.dataBase64, 'base64'),
    }, 'CAD');
  });

  test('applies the documented default recognition deadline to a preview', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    try {
      const http = fetchReturning(envelope({ receipt: null, warnings: [], transactions: [{ ...input, warnings: [] }] }));
      await preview(openAi(http)).expect(200);
      expect(RECOGNITION_TIMEOUT_MS).toBe(150_000);
      expect(timeout).toHaveBeenCalledWith(RECOGNITION_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
  });
  test.each([
    ['Chase', 'Transaction Date,Description,Type,Amount\n06/27/2025,Shop,Sale,-12.34'],
    ['Amex', 'Date,Description,Card Member,Account #,Amount\n06/27/2025,Shop,Example,1234,12.34'],
    ['Other', '記帳日;摘要;支出 (EUR)\n2025-06-27;商店;12,34'],
  ])('sends the complete %s CSV to OpenAI and returns editable transaction entries', async (bank, csv) => {
    const http = fetchReturning(envelope({ receipt: null, warnings: [], transactions: [{ ...input, warnings: [] }] }));
    const response = await preview(openAi(http), { ...document, fileName: bank + '.csv', mimeType: 'text/csv',
      dataBase64: Buffer.from('\uFEFF' + csv).toString('base64') });
    expect(http).toHaveBeenCalledTimes(1);
    expect(sentBody(http).input[0].content[1]).toEqual({ type: 'input_text', text: csv });
    expect(response.status).toBe(200);
    expect(response.body.candidates).toEqual([{ rowId: expect.any(String), input, warnings: [] }]);
  });

  test('handles a non-Error network rejection', async () => {
    const response = await preview(openAi(jest.fn().mockRejectedValue('offline')));
    expect(response.status).toBe(503);
    expect(response.body.error).toContain('Cannot reach');
  });

  test.each([
    { upstream: () => new Response(null, { status: 429 }), status: 503, error: 'quota' },
    { upstream: () => new Response(null, { status: 500 }), status: 502, error: 'configuration' },
    { upstream: () => new Response(null), status: 502, error: 'empty response' },
    { upstream: () => new Response('invalid'), status: 502, error: 'unreadable response' },
    { upstream: () => new Response('x'.repeat(1024 * 1024 + 1)), status: 502, error: 'too much data' },
  ])('reports upstream HTTP failure %#', async ({ upstream, status, error }) => {
    const response = await preview(openAi(jest.fn().mockResolvedValue(upstream())));
    expect(response.status).toBe(status);
    expect(response.body.error).toContain(error);
    expect(response.body).not.toHaveProperty('candidates');
  });

  test.each([
    { upstream: { status: 'completed' }, error: 'unreadable data' },
    { upstream: { status: 'completed', output: [null, { type: 'message', content: [{ type: 'output_text', text: 12 }] }] }, error: 'unreadable data' },
    { upstream: envelope({ transactions: {} }), error: 'invalid transactions' },
    { upstream: envelope({ transactions: [], warnings: 'warning' }), error: 'invalid warnings' },
    { upstream: envelope({ transactions: [], warnings: Array(31).fill('warning') }), error: 'invalid warnings' },
    { upstream: envelope({ transactions: [], warnings: [null] }), error: 'invalid warnings' },
    { upstream: envelope({ transactions: [], warnings: ['x'.repeat(501)] }), error: 'invalid warnings' },
    { upstream: envelope({ transactions: [{ ...input, warnings: [] }], warnings: [],
      receipt: { subtotal: '1', tax: '0', tip: '0', items: [{ name: 'Cafe', quantity: [], unitPrice: '1' }] } }), error: 'invalid receipt' },
  ])('rejects malformed recognition data %#', async ({ upstream, error }) => {
    const response = await preview(openAi(fetchReturning(upstream)));
    expect(response.status).toBe(502);
    expect(response.body.error).toContain(error);
  });

  test.each([
    { payload: { ...jpeg, mimeType: 'image/webp', dataBase64: Buffer.from('RIFF1234WEBP').toString('base64') }, status: 200 },
    { payload: { ...jpeg, mimeType: 'image/webp', dataBase64: Buffer.from('RIFF1234ABCD').toString('base64') }, status: 415 },
    { payload: { ...jpeg, mimeType: 'image/webp' }, status: 415 },
    { payload: { ...jpeg, mimeType: undefined }, status: 415 },
    { payload: [], status: 400 },
    { payload: { ...jpeg, dataBase64: 'A'.repeat(7 * 1024 * 1024) }, status: 413 },
  ])('validates the upload before recognition %#', async ({ payload, status }) => {
    const extract = jest.fn().mockResolvedValue(extraction);
    const response = await preview(service({ extractor: { extract } }), payload);
    expect(response.status).toBe(status);
    expect(extract).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  test('shares and releases the two extraction slots', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let ready!: () => void;
    const bothStarted = new Promise<void>(resolve => { ready = resolve; });
    let started = 0;
    const extract = async () => {
      if (++started === 2) ready();
      await gate;
      return extraction;
    };
    const app = service({ extractor: { extract } });
    const pending = Promise.all([preview(app), preview(app)]);
    try {
      await bothStarted;
      for (const result of await Promise.all([preview(app), preview(app)])) {
        expect(result.status).toBe(503);
        expect(result.body.error).toContain('busy');
      }
    } finally { release(); await pending; }
    expect((await preview(app)).status).toBe(200);
  });

  test('Returns editable previews only', async () => {
    const extract = jest.fn().mockResolvedValue(extraction);
    const response = await preview(service({ extractor: { extract } }));
    expect(response.status).toBe(200);
    expect(response.body).toEqual(extraction);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(extract.mock.calls[0]?.[0].bytes).toEqual(Buffer.from('%PDF-1.7\nexample'));
  });

  test.each([
    { ...document, mimeType: 'text/html' }, { ...document, mimeType: 'image/png' },
    { ...document, fileName: '../receipt.pdf' }, { ...document, defaultCurrency: 'BAD' },
    { ...document, mimeType: 'text/csv', dataBase64: Buffer.from([0xff, 0]).toString('base64') },
    { ...document, dataBase64: 'abc%' }, { ...document, dataBase64: '' },
  ])('Rejects unsupported or malformed input %#', async body => {
    const extract = jest.fn();
    const response = await preview(service({ extractor: { extract } }), body);
    expect([400, 415]).toContain(response.status);
    expect(extract).not.toHaveBeenCalled();
  });

  test.each([['application/pdf', 20 * 1024 * 1024], ['image/jpeg', 5 * 1024 * 1024]] as const)('Enforces the %s size boundary', async (mimeType, maximum) => {
    const extract = jest.fn().mockResolvedValue(extraction);
    const bytes = Buffer.alloc(maximum);
    bytes.write(mimeType === 'application/pdf' ? '%PDF-' : '\xff\xd8\xff', 0, 'latin1');
    const response = await preview(service({ extractor: { extract } }), { ...document, mimeType, dataBase64: bytes.toString('base64') });
    expect(response.status).toBe(200);
    expect(extract).toHaveBeenCalledTimes(1);
    extract.mockClear();
    const oversized = Buffer.concat([bytes, Buffer.from([0])]);
    const rejected = await preview(service({ extractor: { extract } }), { ...document, mimeType, dataBase64: oversized.toString('base64') });
    expect(rejected.status).toBe(413);
    expect(extract).not.toHaveBeenCalled();
  });

  test('Handles malformed and oversized JSON safely', async () => {
    const app = service();
    expect((await request(app).post('/api/ledger/imports/preview').set('Content-Type', 'application/json').send('{')).status).toBe(400);
    expect((await preview(app, { ...document, dataBase64: 'x'.repeat(29 * 1024 * 1024) })).status).toBe(413);
  });

  test('Limits extraction requests and hides unexpected errors', async () => {
    const app = service({ extractor: { extract: jest.fn().mockRejectedValue(new Error('secret-key-or-file-content')) } });
    for (let i = 0; i < 5; i++) {
      const response = await preview(app);
      expect(response.status).toBe(500);
      expect(JSON.stringify(response.body)).not.toContain('secret');
    }
    const blocked = await preview(app);
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await request(app).get('/api/ledger/exchange?from=CAD&to=USD&date=2025-01-03')).status).toBe(200);
  });

  test('Sends a strict private request and keeps incomplete drafts', async () => {
    const http = fetchReturning(envelope({ transactions: [{ ...input, date: '', warnings: ['Date missing'] }], warnings: [] }));
    const env = jest.replaceProperty(process, 'env', { ...process.env, OPENAI_MODEL: ' custom-model ' });
    const response = await Promise.resolve(preview(openAi(http))).finally(() => { env.restore(); });
    expect(response.status).toBe(200);
    expect(response.body.candidates[0]?.input.date).toBe('');
    expect(response.body.candidates[0]?.warnings).toEqual(['Date missing']);
    expect(http.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/responses');
    const body = sentBody(http);
    expect(body.model).toBe('custom-model');
    expect(body.store).toBe(false);
    expect(body.text.format.strict).toBe(true);
    expect(body.input[0].content[1].file_data).toBe(`data:application/pdf;base64,${document.dataBase64}`);
    expect(JSON.stringify(response.body)).not.toContain('test-key');
  });

  test('Returns receipt details only for a single valid receipt', async () => {
    const receipt = { subtotal: '20.00', tax: '1.00', tip: '3.00', items: [{ name: 'Pasta', quantity: '2', unitPrice: '10.00' }] };
    const row = { ...input, warnings: [] };
    const run = (result: unknown): request.Test => preview(openAi(fetchReturning(envelope(result))));
    expect((await run({ transactions: [row], warnings: [], receipt })).body.receipt).toEqual(receipt);
    expect((await run({ transactions: [row], warnings: [], receipt: null })).body.receipt).toBeUndefined();
    expect((await run({ transactions: [row, row], warnings: [], receipt })).body.receipt).toBeUndefined();
    expect((await run({ transactions: [row], warnings: [], receipt: { ...receipt, tax: 1 } })).status).toBe(502);
  });

  test('Declines unreadable documents without fabricating transactions', async () => {
    const warning = 'Unreadable financial document. Please upload a clearer receipt or statement.';
    const http = fetchReturning(envelope({ transactions: [], warnings: [warning] }));
    const response = await preview(openAi(http), jpeg);
    expect(response.status).toBe(200);
    expect(response.body.candidates).toEqual([]);
    expect(response.body.warnings).toEqual([warning]);
    const body = sentBody(http);
    expect(body.input[0].content[1].type).toBe('input_image');
    expect(body.instructions).toContain('blurred, obscured, unreadable or irrelevant');
    expect(body.instructions).toContain('Never guess transactions');
    expect(body.instructions).toContain('extract only those rows');
  });

  test('Excludes card repayments but keeps merchant credits', async () => {
    const http = fetchReturning(envelope({
      transactions: [
        { ...input, kind: 'income', merchant: 'ONLINE PAYMENT - THANK YOU', warnings: [] },
        { ...input, kind: 'income', merchant: 'Shop refund', warnings: ['Refund retained for review'] },
      ], warnings: [],
    }));
    const response = await preview(openAi(http));
    expect(response.body.candidates).toHaveLength(1);
    expect(response.body.candidates[0]?.input.merchant).toBe('Shop refund');
    expect(response.body.warnings.join(' ')).toContain('Skipped 1');
    expect(sentBody(http).instructions).toContain('billing-period');
    expect(sentBody(http).instructions).toContain('rewards/redemption');
  });

  test.each([undefined, ...placeholderKeys])('Never calls OpenAI without a real key (%p)', async key => {
    if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key;
    const http = jest.fn();
    const response = await preview(openAi(http));
    expect(response.status).toBe(503);
    expect(response.body.error).toContain('not configured');
    expect(http).not.toHaveBeenCalled();
  });

  test.each(['response', 'body'])('Reports a slow %s as a timeout', async part => {
    const http = jest.fn<ReturnType<Fetch>, Parameters<Fetch>>((_url, init) => {
      if (part === 'response') return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => {
        const error = new Error('Timed out');
        error.name = 'TimeoutError';
        reject(error);
      }));
      const body: NonNullable<ConstructorParameters<typeof Response>[0]> = new ReadableStream<Uint8Array>({
        start(controller) { init?.signal?.addEventListener('abort', () => { controller.error(init.signal?.reason); }); },
      });
      return Promise.resolve(new Response(body));
    });
    const response = await preview(openAi(http, 20));
    expect(response.status).toBe(504);
    expect(response.body.error).toContain('took too long');
  });

  test('Reports a network failure as unreachable', async () => {
    const http = jest.fn<ReturnType<Fetch>, Parameters<Fetch>>().mockRejectedValue(new TypeError('fetch failed'));
    const response = await preview(openAi(http));
    expect(response.status).toBe(503);
    expect(response.body.error).toContain('Cannot reach');
  });

  test.each([
    [{ status: 'incomplete', output: [] }, 502],
    [{ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] }, 422],
    [envelope({ transactions: [{ amount: 12 }], warnings: [] }), 502],
  ])('Rejects incomplete, refused or malformed output %#', async (upstream, status) => {
    const response = await preview(openAi(fetchReturning(upstream)));
    expect(response.status).toBe(status);
    expect(response.body).not.toHaveProperty('candidates');
  });
});
