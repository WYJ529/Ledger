import { isHistoricalDate } from '../dates';
import { isSupportedCurrencyCode } from '../currencies';
import { LedgerServiceError, type ExchangeQuote, type Fetch, type FxProvider } from './providers';
import { object, readJson } from './providerUtils';

function parseFrankfurterQuote(payload: Record<string, unknown>, from: string, to: string, date: string): ExchangeQuote {
  const value = new Map(Object.entries(object(payload.rates))).get(to);
  const rate = typeof value === 'number' && value > 0 ? String(value) : '';
  const rateDate = payload.date;
  if (payload.base !== from || !/^(?:\d+|\d+\.\d{1,12})$/.test(rate) ||
      !isHistoricalDate(rateDate) || rateDate > date || Date.parse(date) - Date.parse(rateDate) > 7 * 86400000) {
    throw new LedgerServiceError(502, 'The exchange-rate service returned an invalid or stale rate. Please retry.');
  }
  return { rate, date: rateDate, source: 'Frankfurter / ECB' };
}

export class FrankfurterFxProvider implements FxProvider {
  private readonly cache = new Map<string, { quote: ExchangeQuote; expires: number }>();

  constructor(private readonly http: Fetch = fetch) {}

  async quote(from: string, to: string, date: string): Promise<ExchangeQuote> {
    if (!isSupportedCurrencyCode(from) || !isSupportedCurrencyCode(to) || !isHistoricalDate(date)) {
      throw new LedgerServiceError(400, 'Choose a supported currency and a valid date from 1999-01-04 through today.');
    }
    if (from === to) return { rate: '1', date, source: 'Original currency' };
    const key = `${from}:${to}:${date}`;
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.quote;
    try {
      const url = `https://api.frankfurter.dev/v1/${date}?base=${from}&symbols=${to}`;
      const response = await this.http(url, { signal: AbortSignal.timeout(12000), redirect: 'error' });
      if (!response.ok) throw new LedgerServiceError(503, 'Historical exchange rates are unavailable for that currency/date. Keep your draft and retry.');
      const payload = object(await readJson(response, 16384));
      const quote = parseFrankfurterQuote(payload, from, to, date);
      const oldest = this.cache.keys().next();
      if (!oldest.done && this.cache.size >= 1000) this.cache.delete(oldest.value);
      this.cache.set(key, { quote, expires: Date.now() + (date === new Date().toISOString().slice(0, 10) ? 300000 : 86400000) });
      return quote;
    } catch (error) {
      if (error instanceof LedgerServiceError) throw error;
      throw new LedgerServiceError(503, 'Cannot reach the exchange-rate service. Keep your draft and retry.');
    }
  }
}
