import { CURRENCIES, isSupportedCurrencyCode, minorUnitDigits } from '../currencies';
import { MoneyInputError, parseMoney, formatMinorUnits } from '../money';

export class LedgerValidationError extends Error {
  readonly issues: Record<string, string>;

  constructor(issues: Record<string, string>) {
    super(Object.values(issues).join(' '));
    this.name = 'LedgerValidationError';
    this.issues = issues;
  }
}

export function currencyDecimals(currency: string): number {
  if (!isSupportedCurrencyCode(currency)) {
    throw new LedgerValidationError({ currency: `Currency must be one of ${CURRENCIES.join(', ')}.` });
  }
  return minorUnitDigits(currency);
}

export function parseMinor(amount: string, currency: string): number {
  const digits = currencyDecimals(currency);
  try { return parseMoney(amount, false, digits); }
  catch (error) {
    if (!(error instanceof MoneyInputError)) throw error;
    throw new LedgerValidationError({ amount: error.message });
  }
}

export function formatMinor(amountMinor: number, currency: string): string {
  const digits = currencyDecimals(currency);
  try { return formatMinorUnits(amountMinor, digits); }
  catch (error) {
    if (!(error instanceof MoneyInputError)) throw error;
    throw new LedgerValidationError({ amount: error.message });
  }
}

/**
 * Rates are target major units per source major unit, supplied as decimal strings.
 * Integer arithmetic implements round-half-up, including zero-decimal JPY.
 */
export function convertMinor(amountMinor: number, from: string, to: string, rate: string): number {
  const fromDecimals = currencyDecimals(from);
  const toDecimals = currencyDecimals(to);
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new LedgerValidationError({ amount: 'Conversion requires a non-negative safe integer amount.' });
  }
  if (rate.length > 32 || !/^(?:\d+|\d+\.\d{1,12})$/.test(rate)) {
    throw new LedgerValidationError({ rate: 'Exchange rate must be a positive decimal with at most 12 decimal places.' });
  }
  const [whole, fraction = ''] = rate.split('.');
  const rateNumerator = BigInt(whole + fraction);
  if (rateNumerator <= 0n) {
    throw new LedgerValidationError({ rate: 'Exchange rate must be greater than zero.' });
  }
  const numerator = BigInt(amountMinor) * rateNumerator * (10n ** BigInt(toDecimals));
  const denominator = (10n ** BigInt(fraction.length)) * (10n ** BigInt(fromDecimals));
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new LedgerValidationError({ amount: 'The converted amount exceeds the supported integer range.' });
  }
  return Number(rounded);
}
